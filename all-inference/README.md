# Combined Runpod inference image

This image runs the OpenAI-compatible Gemma 4 API and the existing vision/media API in one GPU container. It keeps the existing `/embed_media` and `/embed_text` response shapes, including SigLIP vectors, perceptual hashes, and synthetic-probability scores. MPNet text embeddings remain on the existing HF service.

The current video pipeline extracts keyframes before sending them to the VLM. The vLLM endpoint therefore accepts up to four images per chat request; native video and audio inputs are disabled. Sunbird STT/translation and Groq Whisper remain external, as selected.

## Build and publish

The root GitHub Actions workflow builds this image from the repository root when relevant files change on `main`, validates pull requests without publishing, and supports manual runs. Published images use `ghcr.io/<owner>/<repository>:sha-<commit>`; the `latest` tag is updated on the default branch. The first GHCR package is private by default; verify its visibility in GitHub Packages before using it.

To build locally, use the repository root because the Dockerfile copies `VisionInferenceServer/main.py`:

```powershell
docker build -f .\all-inference\Dockerfile -t ghcr.io/OWNER/REPOSITORY:gemma4-26b .
docker push ghcr.io/OWNER/REPOSITORY:gemma4-26b
```

Authenticate to the image registry before pushing. Keep registry credentials, Hugging Face tokens, and API keys out of the image and source control.

## Create the Runpod Pod

Use the pushed image as the Pod's container image. Expose HTTP ports `8000` and `7860`:

- `8000`: Gemma 4 OpenAI-compatible API (`/v1/chat/completions`)
- `7860`: Existing media API (`/embed_media`, `/embed_text`, `/health`)

Attach persistent storage mounted at `/workspace` to retain model and vLLM caches across Pod stops. Set these Pod environment variables through Runpod's configuration:

| Variable | Required | Purpose |
| --- | --- | --- |
| `INFERENCE_API_KEY` | Yes | vLLM bearer token; use the same value as `RUNPOD_LLM_API_KEY` in the AI engine |
| `VISION_API_KEY` | Yes | Bearer token for the media API; use the same value in the AI engine |
| `HF_TOKEN` | If required by the model repository | Hugging Face access |
| `MODEL_ID` | No | Defaults to `google/gemma-4-26B-A4B-it` |
| `SERVED_MODEL_NAME` | No | Defaults to `gemma-4-26B-A4B-it`; must match the AI-engine model setting |
| `GPU_MEMORY_UTILIZATION` | No | Defaults to `0.80`; vLLM shares the GPU with the vision models |
| `MAX_MODEL_LEN` | No | Defaults to `16384` |
| `STARTUP_TIMEOUT_SECONDS` | No | Defaults to `1800` |

Wait for both APIs to finish loading before sending work. The container exits if CUDA is unavailable, either API key is missing, or either inference service fails readiness checks.

## AI-engine environment

Set these in the AI engine's environment (not in this image):

```text
RUNPOD_LLM_ENABLED=true
RUNPOD_LLM_URL=https://<pod-id>-8000.proxy.runpod.net/v1
RUNPOD_LLM_API_KEY=<same value as the Pod's INFERENCE_API_KEY>
RUNPOD_MODEL_NAME=gemma-4-26B-A4B-it
VISION_INFERENCE_URL=https://<pod-id>-7860.proxy.runpod.net
VISION_API_KEY=<same value as the Pod's VISION_API_KEY>
```

Runpod's HTTP proxy is public and imposes a 100-second request limit. Both APIs require bearer authentication. Drain inference work before stopping the Pod; the MPNet embedding URL and key remain unchanged.

## Local image build limitation

The source workspace does not have Docker installed. The Dockerfile and application wiring can be checked locally, but the image must be built on a machine with Docker/BuildKit or in a CI image-build workflow.
