# Herobrine desktop setup (WSL2 + RTX 4090)

Local model for Mindcraft CE: **Mindcraft-CE/Andy-4.2** (Q8_0, Qwen3.5-9B) served by llama-server (CUDA).
This repo is a clean upstream `mindcraft-ce/mindcraft-ce` develop clone; the only changes are:

- `profiles/andy-local.json` - profile `Herobrine` using the `lmstudio` (OpenAI-compatible) provider at `http://127.0.0.1:1234/v1` with the recommended Andy sampling settings (`embedding: false`).
- `settings.js` - uses that profile, and connects to the server through ViaProxy on `127.0.0.1:25568` (Minecraft 1.21.4, offline auth).
- `scripts/run-llama-server.sh` - starts llama-server with Andy-4.2 (32k ctx, q8_0 KV, GPU offload).

## Model files (`~/models/andy-4.2/`)
From https://huggingface.co/Mindcraft-CE/Andy-4.2-GGUF:
- `andy-4.2.q8_0.gguf` (9.53 GB)
- `mmproj-BF16.gguf` (0.92 GB)

## llama.cpp (`~/llama.cpp/`)
Built from source tag `b13435` with CUDA because the prebuilt binaries need glibc 2.38 and WSL Ubuntu 22.04 has 2.35:

```bash
cmake -S ~/llama.cpp/src -B ~/llama.cpp/build -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CUDA_ARCHITECTURES=89 -DLLAMA_CURL=OFF -DGGML_NATIVE=OFF \
  -DCMAKE_C_COMPILER=/usr/bin/gcc-11 -DCMAKE_CXX_COMPILER=/usr/bin/g++-11 \
  -DCMAKE_CUDA_HOST_COMPILER=/usr/bin/g++-11 -DCMAKE_CUDA_COMPILER=/usr/local/cuda/bin/nvcc \
  -DCMAKE_CUDA_FLAGS="-allow-unsupported-compiler"
cmake --build ~/llama.cpp/build --target llama-server -j 14
```

Binary: `~/llama.cpp/build/bin/llama-server`.

## Run on the desktop
```bash
# 1. model server (127.0.0.1:1234, ~11 GB VRAM)
tmux new -d -s andy "bash scripts/run-llama-server.sh > ~/llama.cpp/server.log 2>&1"

# 2. ViaProxy (127.0.0.1:25568) + Mindcraft
tmux new -d -s bot "bash ~/herobrine-setup/run-bot.sh"
```
