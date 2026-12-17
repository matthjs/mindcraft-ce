# Herobrine desktop setup (WSL2 + RTX 4090)

Local model for Mindcraft CE: **Mindcraft-CE/Andy-4.2** (Q8_0, Qwen3.5-9B) served by llama-server (CUDA).
Clean upstream `mindcraft-ce/mindcraft-ce` develop clone + small additions:

- `profiles/andy-local.json` - profile `Herobrine` using the `lmstudio` (OpenAI-compatible) provider at `http://127.0.0.1:1234/v1`, Andy sampling settings, `embedding: false`.
- `settings.js` - uses that profile, connects through ViaProxy on `127.0.0.1:25568` (1.21.4, offline), `render_bot_view: true`, `only_chat_with: [":local-dashboard:"]`, empty `init_message`.
- `scripts/run-llama-server.sh` - llama-server with Andy-4.2 (32k ctx, q8_0 KV, GPU offload, patched Qwen3.5 chat template).
- `scripts/qwen35-chat-template.jinja` - Qwen3.5 template allowing mid-history `system` messages (Mindcraft sends fresh-state notes as system turns; the stock template raises).
- `scripts/run-bot.sh` - ViaProxy (25568) + Mindcraft (`profiles/andy-local.json`) in one command.
- `scripts/restart-bot.sh` - restarts the bot tmux session.
- `scripts/send-message.mjs` - send a message to the running agent through the MindServer dashboard socket.
- `src/utils/viaproxy_chat_signing.js` + hook in `src/utils/mcdata.js` - bot signs its own chat/commands with the key pair ViaProxy stored (needed for `/msg` on 26.3; ViaProxy `chat-signing` stays `false`).
- `src/agent/agent.js` + `src/agent/mindserver_proxy.js` - chat routing: private `/msg` from Banzai1943/John_Cover = instructions the model acts on; other whispers = polite chat only; public chat = Herobrine roleplay only (the model can answer `SKIP`); every player reply goes private via `/msg`.
- 26.3 compat: `patches/mineflayer+4.39.0.patch` (physics ticks send `tick_end`), position-throttle skip on tick_end clients (`mcdata.js`).

## Model files (`~/models/andy-4.2/`)
From https://huggingface.co/Mindcraft-CE/Andy-4.2-GGUF:
- `andy-4.2.q8_0.gguf` (9.53 GB)
- `mmproj-BF16.gguf` (0.92 GB)

## llama.cpp (`~/llama.cpp/`)
Built from source tag `b13435` with CUDA (prebuilt binaries need glibc 2.38; WSL Ubuntu 22.04 has 2.35):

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
tmux new -d -s andy "bash ~/herobrine-setup/run-llama-server.sh > ~/llama.cpp/server.log 2>&1"
tmux new -d -s bot  "bash ~/herobrine-setup/run-bot.sh > ~/herobrine-setup/bot.log 2>&1"
```

## Instruct the bot
- In Minecraft (as Banzai1943 or John_Cover): `/msg Herobrine424318 <instruction>` - it acts and replies privately.
- From the desktop: `cd ~/programming/mindcraft-ce && node scripts/send-message.mjs "<instruction>"` (dashboard ADMIN message).
- Dashboard: http://127.0.0.1:8080 on the desktop; from the Mac `ssh -N -L 8080:127.0.0.1:8080 -L 3000:127.0.0.1:3000 desktop`.
