FROM python:3.10-slim
WORKDIR /app
COPY requirements.txt .
# x86_64: install the prebuilt llama-cpp-python CPU wheel. Its libllama.so is
# linked against musl (libc.musl-x86_64.so.1) and OpenMP; without those the
# import fails and the service silently falls back to stub mode.
# aarch64 (e.g. Oracle Cloud Ampere): the wheel index has no ARM build, so pip
# compiles llama.cpp from source, which needs a C/C++ toolchain and cmake.
RUN set -eux; arch="$(uname -m)"; \
    if [ "$arch" = "x86_64" ]; then \
      apt-get update && apt-get install -y --no-install-recommends musl libgomp1 \
      && ln -sf /usr/lib/x86_64-linux-musl/libc.so /lib/libc.musl-x86_64.so.1; \
    else \
      apt-get update && apt-get install -y --no-install-recommends build-essential cmake libgomp1; \
    fi; \
    rm -rf /var/lib/apt/lists/*; \
    pip install --no-cache-dir -r requirements.txt
COPY . .
RUN mkdir -p models
EXPOSE 8004
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8004"]
