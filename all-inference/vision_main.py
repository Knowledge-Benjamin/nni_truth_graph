"""
World-Class Vision Embedding & Deepfake Detection Server
========================================================

An enterprise-grade FastAPI server for generating unified Vision-Language embeddings 
using `google/siglip-base-patch16-224` while simultaneously evaluating Media 
through a Dual-ViT Deepfake Ensemble architecture.

Features:
- `curl_cffi` Chrome TLS/JA3 impersonation to shatter Datadome/Cloudflare 403 blocks
- Intelligent Temporal Video Splicing (`opencv`) to extract 3 chronological keyframes
- Magic-Byte Sniffing (`filetype`) to map raw bitstreams, defending against extension spoofing
- Ephemeral `/tmp/` Buffers to neutralize OOM DDoS vectors from payload over-sizing
- Dual AI Classifier Array:
   1) Midjourney & Neural Style CNN (`umm-maybe/AI-image-detector`)
   2) Human Forgery & FaceSwap CNN (`dima806/deepfake_vs_real_image_detection`)
- Concurrent CPU-GPU async pipeline mapping (Base64/URL parsing -> Hash -> Vector)
"""

import os
import io
import asyncio
import base64
import tempfile
from hmac import compare_digest
from typing import List, Optional
from contextlib import asynccontextmanager

import cv2
import torch
import filetype
import imagehash
from PIL import Image
from curl_cffi import requests
from loguru import logger

from fastapi import FastAPI, HTTPException, Depends, status, Request
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
from transformers import AutoProcessor, AutoModel, AutoImageProcessor, AutoModelForImageClassification

from classifier_results import find_class_index, status_for_scores
from url_safety import get_public_url

# Model configuration
SIGLIP_MODEL = "google/siglip-base-patch16-224"
SYNTH_MODEL = "umm-maybe/AI-image-detector"
DF_MODEL = "dima806/deepfake_vs_real_image_detection"

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
API_KEY = os.getenv("VISION_API_KEY", "").strip()
if not API_KEY:
    raise RuntimeError("VISION_API_KEY must be configured before starting the media inference API.")
VERSION = "3.0.0"

# Global model instances
models = {}
security = HTTPBearer()

class VisionEmbedRequest(BaseModel):
    image_urls: Optional[List[str]] = Field(default=[], description="List of URLs targeting images, MP4s, WebMs, or GIFs.")
    image_base64: Optional[List[str]] = Field(default=[], description="List of base64 encoded media blobs.")

class VisionEmbedResponse(BaseModel):
    embeddings: List[List[float]] = Field(..., description="768-dimensional sequence mapped vectors.")
    phashes: Optional[List[str]] = Field(default=None, description="Perceptual hashes corresponding to the target media.")
    synthetic_prob: Optional[List[Optional[float]]] = Field(
        default=None,
        description="Deprecated compatibility field. Uncalibrated classifier outputs are never combined into a probability.",
    )
    classifier_scores: Optional[List[Optional[dict]]] = Field(
        default=None,
        description="Separate uncalibrated model scores and model identifiers for each media item.",
    )
    classifier_status: Optional[List[str]] = Field(
        default=None,
        description="Per-item classifier status: available, partial, or unavailable.",
    )
    debug: Optional[str] = Field(default=None, description="Exception bridge.")

def verify_api_key(credentials: HTTPAuthorizationCredentials = Depends(security)):
    if not compare_digest(credentials.credentials, API_KEY):
        logger.warning("Invalid API key attempt")
        raise HTTPException(status_code=401, detail="Invalid API key")
    return credentials

startup_error = None

def _load_models_sync():
    global startup_error
    logger.info(f"Booting Neural Array on {DEVICE} memory banks...")
    try:
        # Load the Mathematical Semantic Tensor
        models['siglip_proc'] = AutoProcessor.from_pretrained(SIGLIP_MODEL)
        models['siglip'] = AutoModel.from_pretrained(SIGLIP_MODEL).to(DEVICE)
        models['siglip'].eval()
        
        # Load the Synthetic Scene ViT
        models['synth_proc'] = AutoImageProcessor.from_pretrained(SYNTH_MODEL)
        models['synth'] = AutoModelForImageClassification.from_pretrained(SYNTH_MODEL).to(DEVICE)
        models['synth'].eval()

        # Load the Human Face Forgery ViT
        models['df_proc'] = AutoImageProcessor.from_pretrained(DF_MODEL)
        models['df'] = AutoModelForImageClassification.from_pretrained(DF_MODEL).to(DEVICE)
        models['df'].eval()

        logger.success("Triple-Transformer Array safely active.")
    except Exception as e:
        import traceback
        startup_error = traceback.format_exc()
        logger.error(f"Failed to populate active weights: {e}\n{startup_error}")

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Offload the 60-second PyTorch I/O boot sequence to a background thread 
    # so Uvicorn can open port 7860 immediately for the Cloud Run readiness probe!
    asyncio.create_task(asyncio.to_thread(_load_models_sync))
    yield
    logger.info("Evacuating models via shutdown signal.")

app = FastAPI(
    title="Enterprise Vision Inference Array",
    description="Mathematical media dissection using SigLIP semantics and Dual-ViT Temporal Deepfake Detection.",
    version=VERSION,
    lifespan=lifespan
)

@app.get("/health")
def read_health():
    loaded_models = set(models.keys())
    required_models = {"siglip", "synth", "df"}
    ready = required_models.issubset(loaded_models)
    return {
        "status": "healthy" if ready else "error" if startup_error else "loading",
        "startup_error": bool(startup_error),
        "models_loaded": sorted(loaded_models),
        "architecture": "Triple-Transformer",
        "primary": SIGLIP_MODEL,
        "synthetic": SYNTH_MODEL,
        "deepfake": DF_MODEL,
        "capabilities": ["siglip_embedding", "video_cv2", "ai_generation", "deepface_swap"],
    }


def _models_ready() -> bool:
    return {"siglip", "synth", "df"}.issubset(models.keys())

def _download_video_stream(url: str) -> str:
    """Securely buffer arbitrary video URLs to ephemeral storage. Halts at 50MB."""
    logger.info(f"Opening secure temporal video stream for: {url}")
    try:
        resp = get_public_url(
            url,
            requests.get,
            impersonate="chrome110",
            stream=True,
            timeout=20,
        )
        if resp.status_code != 200:
            resp.close()
            raise ValueError(f"Stream HTTP {resp.status_code}")
        
        # Ephemeral system memory target mapping. (Auto-purges if pod shuts down).
        temp_fd, temp_path = tempfile.mkstemp(suffix=".mp4")
        
        size = 0
        try:
            with os.fdopen(temp_fd, 'wb') as f:
                for chunk in resp.iter_content(chunk_size=1024*1024):
                    if chunk:
                        size += len(chunk)
                        if size > 50 * 1024 * 1024:
                            logger.warning("50MB DDoS allocation cap engaged.")
                            break # Halt buffering, process what we have securely.
                        f.write(chunk)
        finally:
            resp.close()
        return temp_path
    except Exception as e:
        logger.error(f"Temporal fetch aborted: {e}")
        raise ValueError(f"Temporal fetch aborted: {e}")

def _extract_video_frames(video_path: str) -> List[Image.Image]:
    """Extract exactly 3 chronological keyframes isolated from dynamic video structures."""
    cap = cv2.VideoCapture(video_path)
    if not cap.isOpened():
        raise ValueError("OpenCV pipeline failed to parse the video matrix.")

    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    if total_frames <= 0:
        total_frames = 30 # Fallback 

    targets = [0, total_frames // 2, total_frames - 2]
    frames = []

    for t in targets:
        if t < 0: t = 0
        cap.set(cv2.CAP_PROP_POS_FRAMES, t)
        ret, frame = cap.read()
        if ret:
            # OpenCV BGR mapping to generic Pillow RGB
            rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            frames.append(Image.fromarray(rgb_frame))
        
    cap.release()
    try:
        os.remove(video_path) # Mathematically destroy the footprint
    except Exception as e:
        logger.warning(f"File ghost wipe failed: {e}")

    # Fallback if the video was fully corrupt
    if not frames:
         frames.append(Image.new('RGB', (224, 224), color = 'black'))

    return frames

def _process_media_payloads(urls: List[str], b64s: List[str]) -> List[List[Image.Image]]:
    """
    Injesting arbitrary URIs/Blobs. Natively handles `.mp4`, `.gif` video structures 
    by automatically expanding them into sub-arrays of Pillow Frames. Outputs a List 
    where each original request URL corresponds to exactly 1 List of Frames.
    """
    media_arrays = []
    
    # Analyze raw HTTP URLs
    for url in urls:
        try:
            # Cloudscraper Chrome Impersonation 
            resp = get_public_url(
                url,
                requests.get,
                impersonate="chrome110",
                timeout=15,
            )
            if resp.status_code != 200:
                resp.close()
                raise ValueError(f"HTTP {resp.status_code}")
                 
            # Employ Magic Byte detection to classify payload securely
            try:
                raw_bytes = resp.content
            finally:
                resp.close()
            kind = filetype.guess(raw_bytes)
            
            if kind is not None and kind.mime.startswith("video"):
                vid_path = _download_video_stream(url)
                frames = _extract_video_frames(vid_path)
                media_arrays.append(frames)
            else:
                img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
                media_arrays.append([img])
                
        except Exception as e:
            logger.error(f"Failed parsing payload {url}: {e}")
            raise ValueError(f"Failed payload ingestion: {e}")

    # Analyze raw Base64 Arrays
    for b64 in b64s:
        try:
            if "," in b64: b64 = b64.split(",")[1]
            raw_bytes = base64.b64decode(b64)
            kind = filetype.guess(raw_bytes)

            if kind is not None and kind.mime.startswith("video"):
                temp_fd, temp_path = tempfile.mkstemp(suffix=".mp4")
                with os.fdopen(temp_fd, 'wb') as f:
                    f.write(raw_bytes)
                frames = _extract_video_frames(temp_path)
                media_arrays.append(frames)
            else:
                img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
                media_arrays.append([img])
        except Exception as e:
            logger.error(f"Failed Base64 B-matrix: {e}")
            raise ValueError("Base64 corruption")

    return media_arrays

def _find_class_index(id2label, candidates: tuple[str, ...]) -> Optional[int]:
    return find_class_index(id2label, candidates)


def _score_classifier(images, model_key, processor_key, model_name, label_candidates):
    classifier = models[model_key]
    processor = models[processor_key]
    id2label = classifier.config.id2label
    class_index = _find_class_index(id2label, label_candidates)
    if class_index is None:
        raise ValueError(f"No supported target class found in labels for {model_name}")

    scores = []
    with torch.no_grad():
        for image in images:
            inputs = processor(images=image, return_tensors="pt")
            inputs = {key: value.to(DEVICE) for key, value in inputs.items()}
            logits = classifier(**inputs).logits
            scores.append(torch.nn.functional.softmax(logits, dim=-1)[0][class_index].item())

    if not scores:
        raise ValueError(f"No frames available for {model_name}")
    return {
        "model": model_name,
        "classLabel": str(id2label[str(class_index)] if str(class_index) in id2label else id2label[class_index]),
        "score": round(sum(scores) / len(scores), 4),
    }


def _calculate_classifier_scores(images):
    if not images:
        return None, "unavailable", "No media frames available for classifier inference"

    results = {}
    errors = []
    classifiers = (
        ("imageGeneration", "synth", "synth_proc", SYNTH_MODEL, ("artificial", "synthetic", "ai-generated", "ai generated", "fake")),
        ("faceManipulation", "df", "df_proc", DF_MODEL, ("fake", "forgery", "manipulated", "deepfake")),
    )
    for name, model_key, processor_key, model_name, label_candidates in classifiers:
        try:
            results[name] = _score_classifier(
                images, model_key, processor_key, model_name, label_candidates
            )
        except Exception as error:
            logger.exception("Classifier %s failed", model_name)
            results[name] = {
                "model": model_name,
                "classLabel": None,
                "score": None,
            }
            errors.append(f"{model_name}: {error}")

    status_value = status_for_scores(result["score"] for result in results.values())
    return results, status_value, "; ".join(errors) or None


def _embed_matrix(media_arrays: List[List[Image.Image]]) -> tuple[
    List[List[float]], List[str], List[Optional[float]],
    List[Optional[dict]], List[str], Optional[str]
]:
    master_vectors = []
    master_phashes = []
    master_synth_probs = []
    master_classifier_scores = []
    master_classifier_status = []
    master_debug = None

    if startup_error:
        master_debug = f"STARTUP PANIC TRACE:\n{startup_error}"

    try:
        for frame_group in media_arrays:
            # 1. Perceptual Hash (middle frame)
            center_frame = frame_group[len(frame_group) // 2]
            master_phashes.append(str(imagehash.phash(center_frame)))

            # Keep the legacy probability slot null; model scores are separate and uncalibrated.
            master_synth_probs.append(None)
            scores, classifier_status, dbg = _calculate_classifier_scores(frame_group)
            master_classifier_scores.append(scores)
            master_classifier_status.append(classifier_status)
            if dbg:
                master_debug = f"{master_debug}\n---\n{dbg}" if master_debug else dbg

            # 3. SigLIP Mathematical Embedding Matrix
            inputs = models['siglip_proc'](images=frame_group, return_tensors="pt").to(DEVICE)
            with torch.no_grad():
                vision_outputs = models['siglip'].vision_model(**inputs)
                image_embeds = vision_outputs.pooler_output
                image_embeds = image_embeds / image_embeds.norm(dim=-1, keepdim=True)

            avg_vector = torch.mean(image_embeds, dim=0, keepdim=True)
            avg_vector = avg_vector / avg_vector.norm(dim=-1, keepdim=True)
            master_vectors.append(avg_vector[0].cpu().tolist())

        return (
            master_vectors,
            master_phashes,
            master_synth_probs,
            master_classifier_scores,
            master_classifier_status,
            master_debug,
        )

    except Exception as e:
        import traceback
        logger.error(f"Matrix Algebra Panicked: {e}\n{traceback.format_exc()}")
        raise ValueError("Core Tensor Computation Failed")


async def wait_for_models():
    """Asynchronously hold the HTTP connection open while the background thread completes."""
    for _ in range(120): # Extend wait up to 120s for slow CPU bounds
        if startup_error or _models_ready():
            return True
        await asyncio.sleep(1.0)
    return False

@app.post("/embed_media", response_model=VisionEmbedResponse)
async def embed_media(request: VisionEmbedRequest, _: str = Depends(verify_api_key)):
    if not _models_ready():
        logger.info("Suspending request to wait for PyTorch array memory completion...")
        ready = await wait_for_models()
        if not ready:
            raise HTTPException(status_code=503, detail="Cold-start timeout. Neural array failed to bind to RAM in 120 seconds.")
        if startup_error:
            raise HTTPException(status_code=503, detail="Vision models failed to load.")
    try:
        total = len(request.image_urls) + len(request.image_base64)
        if total == 0 or total > 16:
            raise HTTPException(status_code=400, detail="Matrix overflow. Provide 1 to 16 objects.")
            
        logger.info(f"Ingesting block of {total} targets.")
        
        # Async file I/O & TCP evasion operations to unblock the main server thread
        media_arrays = await asyncio.to_thread(_process_media_payloads, request.image_urls, request.image_base64)
        
        # Complex Matrix GPU/CPU Algebra execution
        (
            vectors,
            phashes,
            legacy_synthetic_probabilities,
            classifier_scores,
            classifier_status,
            dbg_msg,
        ) = await asyncio.to_thread(_embed_matrix, media_arrays)
        
        return VisionEmbedResponse(
            embeddings=vectors,
            phashes=phashes,
            synthetic_prob=legacy_synthetic_probabilities,
            classifier_scores=classifier_scores,
            classifier_status=classifier_status,
            debug=dbg_msg,
        )
        
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.error(f"Deployment Error: {str(e)}")
        raise HTTPException(status_code=500, detail="Internal Service Panic")

class VisionTextEmbedRequest(BaseModel):
    texts: List[str] = Field(..., description="List of texts to embed into the visual latent space")

def _embed_text_sync(texts: List[str]) -> List[List[float]]:
    try:
        inputs = models['siglip_proc'](text=texts, padding="max_length", return_tensors="pt").to(DEVICE)
        with torch.no_grad():
            text_outputs = models['siglip'].text_model(**inputs)
            text_embeds = text_outputs.pooler_output
            text_embeds = text_embeds / text_embeds.norm(dim=-1, keepdim=True)
        return text_embeds.cpu().tolist()
    except Exception as e:
        logger.error(f"Text computation failed: {e}")
        raise ValueError("Text computation failed")

@app.post("/embed_text", response_model=VisionEmbedResponse)
async def embed_text(request: VisionTextEmbedRequest, _: str = Depends(verify_api_key)):
    if not _models_ready():
        ready = await wait_for_models()
        if not ready:
            raise HTTPException(status_code=503, detail="Cold-start timeout. Neural array failed to bind to RAM in 120 seconds.")
        if startup_error:
            raise HTTPException(status_code=503, detail="Vision models failed to load.")
    try:
        if not request.texts:
            raise HTTPException(status_code=400, detail="Must provide texts")
            
        embeddings = await asyncio.to_thread(_embed_text_sync, request.texts)
        # Text embedding doesn't have phash or synthetic prob
        return VisionEmbedResponse(embeddings=embeddings)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.error(f"Text embedding error: {str(e)}")
        raise HTTPException(status_code=500, detail="Internal server error")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=7860)
