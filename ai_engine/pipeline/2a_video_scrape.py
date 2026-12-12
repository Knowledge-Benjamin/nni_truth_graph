import os
import sys
import time
import json
import base64
import hashlib
import requests
import psycopg2
import shutil
from psycopg2.extras import Json
from datetime import datetime
from dotenv import load_dotenv

import cv2
import yt_dlp

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '../../')))
from ai_engine.core.logger import get_printer
from ai_engine.core.vision_client import vision_auth_headers

print = get_printer(1)  # Bright Cyan
load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))
DATABASE_URL = os.getenv("DATABASE_URL")
GROQ_API_KEY = os.getenv("GROQ_API_KEY")

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
SNAPSHOT_DIR = os.path.join(PROJECT_ROOT, 'snapshots')


def _transcribe_audio_with_groq(audio_path: str) -> str | None:
    if not GROQ_API_KEY:
        print("      -> [Audio] Groq Whisper fallback disabled: GROQ_API_KEY is not configured.")
        return None

    from groq import Groq

    client = Groq(api_key=GROQ_API_KEY)
    with open(audio_path, "rb") as audio_file:
        transcription = client.audio.transcriptions.create(
            file=(os.path.basename(audio_path), audio_file.read()),
            model="whisper-large-v3-turbo",
        )
    return transcription.text


def _archive_video(video_path: str, url: str) -> tuple[str, str]:
    digest = hashlib.sha256()
    with open(video_path, 'rb') as video_file:
        for block in iter(lambda: video_file.read(1024 * 1024), b''):
            digest.update(block)
    sha256 = digest.hexdigest()
    url_hash = hashlib.sha256(url.encode('utf-8')).hexdigest()[:8]
    extension = os.path.splitext(video_path)[1].lower() or '.video'
    os.makedirs(SNAPSHOT_DIR, exist_ok=True)
    filename = f"{sha256[:16]}_{url_hash}{extension}"
    snapshot_path = os.path.join(SNAPSHOT_DIR, filename)
    if not os.path.exists(snapshot_path):
        shutil.copy2(video_path, snapshot_path)
    return sha256, os.path.relpath(snapshot_path, PROJECT_ROOT)


def _download_video(url: str, output_path: str) -> tuple[dict, str]:
    ydl_opts = {
        "format": "worst[ext=mp4]/worst",
        "outtmpl": output_path,
        "playlist_items": "1",
        "quiet": True,
        "no_warnings": True,
        "simulate": False,
    }

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=True)
        if info.get("_type") in {"playlist", "multi_video"}:
            entries = info.get("entries") or []
            info = next((entry for entry in entries if entry), None)
            if info is None:
                raise RuntimeError("No downloadable videos found at URL")
        actual_filename = ydl.prepare_filename(info)

    return info, actual_filename


def extract_keyframes(video_path: str, max_frames: int = 5) -> list[str]:
    """Returns base64 encoded jpeg frames."""
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        return []
        
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    fps = int(cap.get(cv2.CAP_PROP_FPS) or 30)
    
    if total_frames <= 0:
        return []
        
    # Sample linearly across the video
    step = max(1, total_frames // max_frames)
    frame_blobs = []
    
    count = 0
    for idx in range(0, total_frames, step):
        if count >= max_frames: break
        
        cap.set(cv2.CAP_PROP_POS_FRAMES, idx)
        ret, frame = cap.read()
        if ret:
            # Resize slightly to save bandwidth for media inference and Groq
            frame = cv2.resize(frame, (512, 512))
            _, buffer = cv2.imencode('.jpg', frame)
            b64 = base64.b64encode(buffer).decode('utf-8')
            frame_blobs.append(b64)
            count += 1
            
    cap.release()
    return frame_blobs

def process_video():
    """Fetches a video URL, downloads, transcribes, and extracts keyframes."""
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Starting Stage 2A: Multimedia Scrape")
    
    conn = psycopg2.connect(DATABASE_URL)
    conn.autocommit = True
    
    worker_id = os.getpid()
    items_processed = 0
    cursor = conn.cursor()
    
    # ── Two-phase queue: investigation items first, background second ──
    phases = [
        (100, "AND investigation_id IN (SELECT id FROM investigations WHERE status = 'ACTIVE')"),
    ]
    for __phase, (__limit, __filter_clause) in enumerate(phases):
        items_processed = 0
        while items_processed < __limit:
            try:
                # 1. Fetch exactly 1 Video URL, locking it
                cursor.execute(f"""
                    SELECT id, url, metadata, COALESCE((metadata->>'retry_count')::int, 0)
                    FROM raw_urls
                    WHERE status IN ('PENDING_VIDEO')
                      {__filter_clause}
                    ORDER BY id ASC
                    LIMIT 1
                    FOR UPDATE SKIP LOCKED;
                """)
                row = cursor.fetchone()
                if not row:
                    break
                    
                url_id, url, initial_metadata, retry_count = row
                print(f"  [W-{worker_id} VIDEO] Processing: {url}")
                
                # 2. Download via yt-dlp into /tmp/
                tmp_dir = "/tmp/truth_graph_video"
                os.makedirs(tmp_dir, exist_ok=True)
                tmp_path = os.path.join(tmp_dir, f"{url_id}_vid.mp4")
                
                actual_filename = None
                try:
                    info, actual_filename = _download_video(url, tmp_path)
                    
                    if not os.path.exists(actual_filename):
                        raise Exception("Video file not written")
                        
                    print(f"      -> [SUCCESS] Downloaded to {actual_filename}")
                    
                    # 3. Audio Transcription (Sunbird STT -> Translation -> Whisper Fallback)
                    print(f"      -> Transcribing audio with Sunbird AI STT...")
                    from ai_engine.core.sunbird_api import SunbirdClient
                    transcription_provider = None
                    transcript_language = None
                    source_transcript = None
                    translation_text = None
                    try:
                        # Try Sunbird API first for African language context
                        raw_text = SunbirdClient.transcribe_audio(actual_filename)
                        
                        if raw_text:
                            transcription_provider = "SunbirdClient.transcribe_audio"
                            source_transcript = raw_text
                            # Sunbird transcribes, now we check if we need to translate the transcription
                            from langdetect import detect
                            try:
                                detected_lang = detect(raw_text)
                                transcript_language = detected_lang
                                if detected_lang != 'en':
                                    print(f"      -> [TRANSLATION] Detected non-English audio ({detected_lang}). Translating...")
                                    translated = SunbirdClient.translate_to_english(raw_text)
                                    if translated and translated != raw_text:
                                        translation_text = translated
                                        raw_text = translation_text
                            except Exception as lang_e:
                                print(f"      -> [LANGDETECT ERROR] {lang_e}")
                        else:
                            raise Exception("Sunbird STT returned empty text.")
                            
                    except Exception as stt_e:
                        print(f"      -> [Sunbird STT Failed or Skipped] {stt_e}.")
                        try:
                            raw_text = _transcribe_audio_with_groq(actual_filename)
                            if raw_text:
                                source_transcript = raw_text
                                transcription_provider = "whisper-large-v3-turbo"
                            else:
                                raw_text = "[No audio or transcription failed]"
                        except Exception as e:
                            print(f"      -> [Audio Warning] Groq Whisper fallback failed: {e}")
                            raw_text = "[No audio or transcription failed]"
                    
                    # 4. Keyframe Extraction
                    frames_b64 = extract_keyframes(actual_filename, max_frames=5)
                    
                    # Cleanup immediately
                    if len(raw_text) < 10 and not frames_b64:
                        if os.path.exists(actual_filename):
                            os.remove(actual_filename)
                        cursor.execute("UPDATE raw_urls SET status = 'FAILED_NO_ACCESS' WHERE id = %s", (url_id,))
                        print(f"      -> [DEAD-END] Extracted neither audio nor frames.")
                        continue

                    video_sha256, snapshot_path = _archive_video(actual_filename, url)
                        
                    # 5. Insert into raw_articles
                    title = info.get('title', 'Unknown Video')
                    author = info.get('uploader', 'Unknown Author')
                    pub_date = None
                    if info.get('upload_date'):
                         try:
                             pub_date = datetime.strptime(info.get('upload_date'), '%Y%m%d')
                         except: pass

                    cursor.execute("""
                        INSERT INTO raw_articles (
                            url_id, title, author, publish_date, raw_text, status,
                            content_sha256, snapshot_path, metadata
                        )
                        VALUES (%s, %s, %s, %s, %s, 'PENDING_CLASSIFICATION', %s, %s, %s)
                        RETURNING id;
                    """, (
                        url_id, title, author, pub_date, raw_text,
                        video_sha256, snapshot_path,
                        Json({
                            "source_media_type": "VIDEO",
                            "transcription_origin": "SPEECH_TO_TEXT",
                            "transcription_provider": transcription_provider,
                            "transcription_language": transcript_language,
                            "source_transcript": source_transcript,
                            "translation_text": translation_text,
                        }),
                    ))
                    
                    article_id = cursor.fetchone()[0]
                    try:
                        os.remove(actual_filename)
                    except OSError as cleanup_error:
                        print(f"      -> [TEMP FILE WARNING] Could not remove {actual_filename}: {cleanup_error}")
                    
                    # 6. Deepfake Backend Detection
                    if frames_b64:
                        print(f"      -> Sending {len(frames_b64)} frames to combined media inference...")
                        try:
                            VISION_URL = os.getenv("ALL_INFERENCE_VISION_URL", "http://localhost:7860")
                            resp = requests.post(
                                f"{VISION_URL}/embed_media",
                                json={"image_base64": frames_b64},
                                headers=vision_auth_headers(),
                                timeout=25,
                            )
                            
                            if resp.status_code == 200:
                                data = resp.json()
                                # Take the middle frame's properties for the graph representation
                                mid = len(frames_b64) // 2
                                embed = data["embeddings"][mid] if data.get("embeddings") else None
                                phash = data.get("phashes", [None])[mid]
                                
                                # Convert the frame back to a data URI for database storage since it's a video (no central URL to embed)
                                data_uri = f"data:image/jpeg;base64,{frames_b64[mid]}"
                                
                                if embed:
                                    cursor.execute("""
                                        INSERT INTO media_provenance (raw_article_id, media_url, phash, clip_embedding, synthetic_probability)
                                        VALUES (%s, %s, %s, %s::vector, %s)
                                    """, (
                                        article_id, data_uri, phash, embed, None,
                                    ))
                                
                                print("      -> [VISION SUCCESS] Mapped video keyframes. No calibrated classifier probability was recorded.")
                                
                                # Save keyframes into raw_articles metadata so stage 4 can VLM them
                                cursor.execute("""
                                    UPDATE raw_articles
                                    SET metadata = COALESCE(metadata, '{}'::jsonb) || %s::jsonb
                                    WHERE id = %s
                                """, (Json({"video_keyframes": frames_b64}), article_id))
                                
                        except Exception as e:
                            print(f"      -> [VISION SERVER WARNING] {e}")

                    # Mark Success
                    cursor.execute("UPDATE raw_urls SET status = 'SCRAPED' WHERE id = %s", (url_id,))
                    print(f"      -> [SUCCESS] Processed Video: {title}")
                    items_processed += 1
                    
                except Exception as vid_err:
                    print(f"      -> [ERROR] Failed to process {url}: {vid_err}")
                    for video_path in {tmp_path, actual_filename}:
                        if video_path and os.path.exists(video_path):
                            try:
                                os.remove(video_path)
                            except OSError as cleanup_error:
                                print(f"      -> [TEMP FILE WARNING] Could not remove {video_path}: {cleanup_error}")
                    
                    new_retry = retry_count + 1
                    if new_retry >= 3:
                         cursor.execute("UPDATE raw_urls SET status = 'FAILED_NETWORK' WHERE id = %s", (url_id,))
                    else:
                         cursor.execute("UPDATE raw_urls SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{retry_count}', %s), status = 'PENDING_VIDEO' WHERE id = %s", (Json(new_retry), url_id))
                         
            except psycopg2.Error as db_e:
                print(f"[W-{worker_id}] DB Error: {db_e}")
                conn.close()
                raise

    conn.close()
    if items_processed == 0:
        print(f"  [W-{worker_id}] No video URLs in queue.")

MAX_WORKERS = 6
if __name__ == "__main__":
    import time
    from concurrent.futures import ThreadPoolExecutor
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Starting Stage 2A: Multimedia Scrape (Concurrent)")
    
    # We will spin up MAX_WORKERS threads. Each thread calls process_video() which loops until queue is empty.
    # process_video is already written to exit when it finds no row.
    with ThreadPoolExecutor(max_workers=MAX_WORKERS) as executor:
        futures = [executor.submit(process_video) for i in range(MAX_WORKERS)]
        for f in futures:
            f.result()
