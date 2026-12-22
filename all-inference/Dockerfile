FROM vllm/vllm-openai:v0.21.0

ENV PYTHONUNBUFFERED=1 \
    HF_HOME=/workspace/huggingface \
    TRANSFORMERS_CACHE=/workspace/huggingface \
    VLLM_CACHE_ROOT=/workspace/vllm-cache

RUN apt-get update && apt-get install -y --no-install-recommends \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY all-inference/requirements-vision.txt /app/requirements-vision.txt
RUN python3 -m pip install --no-cache-dir -r /app/requirements-vision.txt

COPY all-inference/vision_main.py /app/vision_main.py
COPY all-inference/classifier_results.py /app/classifier_results.py
COPY all-inference/url_safety.py /app/url_safety.py
COPY all-inference/serve.py /app/serve.py

RUN python3 -c "import cv2, filetype, imagehash, torch, transformers, vllm; print('Inference image dependencies OK')"

EXPOSE 8000 7860

ENTRYPOINT ["python3", "/app/serve.py"]
