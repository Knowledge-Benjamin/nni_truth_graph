import os


def vision_auth_headers() -> dict[str, str]:
    api_key = os.getenv("VISION_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("VISION_API_KEY must be configured for the vision inference service.")
    return {"Authorization": f"Bearer {api_key}"}
