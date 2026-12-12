"""Embedding service used by Truth Workbench's investigation pipeline."""

import os
import asyncio
from typing import Any, List, Optional
from contextlib import asynccontextmanager
from hmac import compare_digest

import torch
from fastapi import FastAPI, HTTPException, Depends, status, Request
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, Field
from sentence_transformers import SentenceTransformer
from loguru import logger

# Model configuration
MODEL_NAME = "sentence-transformers/all-mpnet-base-v2"
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
MAX_BATCH_SIZE = 32  # Adjust based on memory
API_KEY = os.getenv("INFERENCE_API_KEY", "").strip()
VERSION = "1.0.0"

# Global model instance
model: Optional[SentenceTransformer] = None

# Security
security = HTTPBearer()

class EmbedRequest(BaseModel):
    texts: List[str] = Field(..., min_length=1, max_length=MAX_BATCH_SIZE,
                             description="List of texts to embed")

class EmbedResponse(BaseModel):
    embeddings: List[List[float]] = Field(..., description="List of embedding vectors")

def verify_api_key(credentials: HTTPAuthorizationCredentials = Depends(security)):
    if not API_KEY:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Inference API authentication is not configured",
        )
    if not compare_digest(credentials.credentials, API_KEY):
        logger.warning("Invalid API key attempt")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid API key",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return credentials

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup: Load model
    global model
    if not API_KEY:
        raise RuntimeError("INFERENCE_API_KEY must be configured before startup")
    logger.info(f"Loading model {MODEL_NAME} on {DEVICE}")
    try:
        model = SentenceTransformer(MODEL_NAME, device=DEVICE)
        logger.info("Model loaded successfully")
    except Exception as e:
        logger.error(f"Failed to load model: {e}")
        raise
    yield
    # Shutdown: Cleanup if needed
    logger.info("Shutting down server")

app = FastAPI(
    title="Truth Workbench Embedding Service",
    description="Text embedding service for investigation evidence and search.",
    version=VERSION,
    lifespan=lifespan
)

@app.post("/embed", response_model=EmbedResponse)
async def embed_texts(request: EmbedRequest, _: Any = Depends(verify_api_key)):
    """
    Generate embeddings for a batch of texts.

    - **texts**: List of strings to embed (1 to 32 items)
    - Returns: List of 768-dimensional float vectors
    """
    if model is None:
        raise HTTPException(status_code=503, detail="Embedding model is not loaded")

    try:
        logger.info(f"Processing batch of {len(request.texts)} texts")
        # Run encoding in thread pool to avoid blocking
        embeddings = await asyncio.get_running_loop().run_in_executor(
            None, model.encode, request.texts
        )
        logger.info(f"Successfully generated {len(embeddings)} embeddings")
        return EmbedResponse(embeddings=embeddings.tolist())
    except Exception as e:
        logger.error(f"Embedding error: {str(e)}")
        raise HTTPException(status_code=500, detail="Embedding failed")

@app.get("/health")
async def health_check():
    """Health check endpoint"""
    return {"status": "healthy", "model": MODEL_NAME, "device": DEVICE, "version": VERSION}

@app.get("/version")
async def get_version():
    """Get server version"""
    return {"version": VERSION}

@app.middleware("http")
async def log_requests(request: Request, call_next):
    logger.info(f"Request: {request.method} {request.url}")
    response = await call_next(request)
    logger.info(f"Response: {response.status_code}")
    return response

def run_server():
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8000")))


if __name__ == "__main__":
    run_server()