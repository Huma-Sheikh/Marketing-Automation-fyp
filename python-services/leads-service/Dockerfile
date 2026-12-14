# syntax=docker/dockerfile:1
FROM python:3.10-slim
WORKDIR /app
RUN apt-get update && apt-get install -y gcc && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
# CPU-only torch by default: the CUDA wheels add ~2.5GB of nvidia-* packages that
# are useless without a GPU runtime. Build with
#   --build-arg TORCH_INDEX_URL=https://download.pytorch.org/whl/cu121
# on a GPU host. torch is installed first so requirements.txt finds it satisfied.
ARG TORCH_INDEX_URL=https://download.pytorch.org/whl/cpu
ENV PIP_DEFAULT_TIMEOUT=120 PIP_RETRIES=10
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --index-url "$TORCH_INDEX_URL" --extra-index-url https://pypi.org/simple "$(grep -E '^torch==' requirements.txt)" \
 && pip install -r requirements.txt
COPY . .
RUN mkdir -p models
EXPOSE 8002
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8002"]
