import json
import os
import signal
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


MODEL_ID = os.getenv("MODEL_ID", "google/gemma-4-26B-A4B-it")
SERVED_MODEL_NAME = os.getenv("SERVED_MODEL_NAME", "gemma-4-26B-A4B-it")
LLM_PORT = int(os.getenv("LLM_PORT", "8000"))
VISION_PORT = int(os.getenv("VISION_PORT", "7860"))
GPU_MEMORY_UTILIZATION = os.getenv("GPU_MEMORY_UTILIZATION", "0.80")
MAX_MODEL_LEN = os.getenv("MAX_MODEL_LEN", "16384")
STARTUP_TIMEOUT_SECONDS = int(os.getenv("STARTUP_TIMEOUT_SECONDS", "1800"))
LLM_API_KEY = os.getenv("INFERENCE_API_KEY", "").strip()
VISION_API_KEY = os.getenv("VISION_API_KEY", "").strip()

children = []
stopping = False


def _validate_environment():
    if not LLM_API_KEY or not VISION_API_KEY:
        raise RuntimeError("INFERENCE_API_KEY and VISION_API_KEY must both be set.")

    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable; this inference container requires a GPU.")

    utilization = float(GPU_MEMORY_UTILIZATION)
    if not 0.5 <= utilization <= 0.95:
        raise ValueError("GPU_MEMORY_UTILIZATION must be between 0.5 and 0.95.")


def _request_json(url, api_key, timeout=5):
    request = Request(
        url,
        headers={"Authorization": "Bearer " + api_key},
    )
    with urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _wait_for_llm(process):
    deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
    url = "http://127.0.0.1:{}/v1/models".format(LLM_PORT)
    last_error = None

    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("vLLM exited during startup with status {}.".format(process.returncode))

        try:
            payload = _request_json(url, LLM_API_KEY)
            models = [item.get("id") for item in payload.get("data", [])]
            if SERVED_MODEL_NAME in models:
                print("vLLM is ready: {}".format(SERVED_MODEL_NAME), flush=True)
                return
            last_error = "served model not listed: {!r}".format(models)
        except (HTTPError, URLError, TimeoutError, ValueError) as exc:
            last_error = str(exc)

        time.sleep(2)

    raise TimeoutError("Timed out waiting for vLLM readiness: {}".format(last_error))


def _wait_for_vision(process):
    deadline = time.monotonic() + STARTUP_TIMEOUT_SECONDS
    url = "http://127.0.0.1:{}/health".format(VISION_PORT)
    required = {"siglip", "synth", "df"}
    last_error = None

    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError("Vision API exited during startup with status {}.".format(process.returncode))

        try:
            payload = _request_json(url, VISION_API_KEY)
            if payload.get("startup_error"):
                raise RuntimeError("Vision model startup failed: {}".format(payload["startup_error"]))
            loaded = set(payload.get("models_loaded", []))
            if required.issubset(loaded):
                print("Vision models are ready.", flush=True)
                return
            last_error = "models still loading: {}".format(sorted(loaded))
        except HTTPError as exc:
            last_error = str(exc)
        except URLError as exc:
            last_error = str(exc)

        time.sleep(2)

    raise TimeoutError("Timed out waiting for vision readiness: {}".format(last_error))


def _terminate_children():
    for process in reversed(children):
        if process.poll() is None:
            process.terminate()

    for process in reversed(children):
        if process.poll() is None:
            try:
                process.wait(timeout=20)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def _handle_signal(signum, _frame):
    global stopping
    stopping = True


def main():
    _validate_environment()
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    limit_mm = json.dumps({"image": 4, "video": 0, "audio": 0})
    llm_command = [
        "vllm", "serve", MODEL_ID,
        "--served-model-name", SERVED_MODEL_NAME,
        "--host", "0.0.0.0",
        "--port", str(LLM_PORT),
        "--api-key", LLM_API_KEY,
        "--gpu-memory-utilization", GPU_MEMORY_UTILIZATION,
        "--max-model-len", MAX_MODEL_LEN,
        "--limit-mm-per-prompt", limit_mm,
    ]

    try:
        print("Starting vLLM for {}.".format(MODEL_ID), flush=True)
        llm_process = subprocess.Popen(llm_command)
        children.append(llm_process)
        _wait_for_llm(llm_process)

        print("Starting the SigLIP / media-classifier API.", flush=True)
        vision_process = subprocess.Popen([
            sys.executable, "-m", "uvicorn", "vision_main:app",
            "--host", "0.0.0.0",
            "--port", str(VISION_PORT),
            "--log-level", "info",
        ])
        children.append(vision_process)
        _wait_for_vision(vision_process)

        while not stopping:
            for process in children:
                if process.poll() is not None:
                    raise RuntimeError(
                        "Inference service exited unexpectedly with status {}.".format(process.returncode)
                    )
            time.sleep(1)
    finally:
        _terminate_children()


if __name__ == "__main__":
    main()
