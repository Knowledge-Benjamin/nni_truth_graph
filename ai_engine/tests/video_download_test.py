import importlib


video_scraper = importlib.import_module("ai_engine.pipeline.2a_video_scrape")


def test_video_download_uses_single_file_format_and_limits_playlist_to_one(monkeypatch):
    options = {}
    selected_entries = []
    selected_video = {"id": "video-1", "title": "First video"}

    class FakeYoutubeDL:
        def __init__(self, ydl_options):
            options.update(ydl_options)

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return None

        def extract_info(self, _url, *, download):
            assert download
            return {"_type": "playlist", "entries": [None, selected_video]}

        @staticmethod
        def prepare_filename(info):
            selected_entries.append(info)
            return "video.mp4"

    monkeypatch.setattr(
        video_scraper.yt_dlp,
        "YoutubeDL",
        FakeYoutubeDL,
    )

    info, filename = video_scraper._download_video(
        "https://www.youtube.com/channel/example",
        "video.mp4",
    )

    assert info is selected_video
    assert filename == "video.mp4"
    assert options["format"] == "worst[ext=mp4]/worst"
    assert "+" not in options["format"]
    assert options["playlist_items"] == "1"
    assert selected_entries == [selected_video]
