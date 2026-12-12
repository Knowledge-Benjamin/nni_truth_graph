---
title: Truth Workbench Embedding Service
colorFrom: blue
colorTo: indigo
sdk: docker
app_port: 8000
pinned: false
---

# Truth Workbench Embedding Service

This service generates MPNet text embeddings for investigation search and entity matching. It is the dedicated embedding service; the `all-inference` image serves the LLM and media APIs, and search runs separately.

The service preserves the `POST /embed` contract and listens on port `8000`. Configure `INFERENCE_API_KEY` as a deployment secret before startup. The service refuses to start without it; there is no built-in API key.

## Endpoints

### `POST /embed`

Request:

```json
{
  "texts": ["First text to embed", "Second text"]
}
```

Response:

```json
{
  "embeddings": [[0.1, 0.2], [0.3, 0.4]]
}
```

Send `Authorization: Bearer <INFERENCE_API_KEY>`. Requests accept 1-32 texts; vectors use `sentence-transformers/all-mpnet-base-v2` (768 dimensions).

### `GET /health` and `GET /version`

Return service readiness/model information and the service version. Health checks do not require the bearer token.

## Deployment

Deploy this directory as a Docker-based Hugging Face Space or equivalent container service. The Space port is configured as `8000`. Set `INFERENCE_API_KEY` in the hosting platform's secret settings; do not put it in the image or source control.

Configure the AI engine with:

```text
INFERENCE_SERVER_URL=https://<embedding-service-host>
INFERENCE_API_KEY=<same secret configured on the embedding service>
```

This key is separate from the keys used by `all-inference`.

## Local development

Install `requirements.txt`, set a non-production key, and run:

```powershell
$env:INFERENCE_API_KEY = "local-development-key"
python -m uvicorn main:app --host 127.0.0.1 --port 8000
```

Example request:

```powershell
$headers = @{ Authorization = "Bearer $env:INFERENCE_API_KEY" }
$body = @{ texts = @("Investigation evidence") } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/embed -Headers $headers -ContentType "application/json" -Body $body
```
