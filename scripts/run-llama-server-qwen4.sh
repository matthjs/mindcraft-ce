#!/bin/bash
# Qwen4-35B-A3B abliterated (UD-IQ4_XS) model server for Mindcraft CE on the desktop (WSL2 + RTX 4090)
# Split GGUF: shard 1 = weights (GPU), shard 2 = PLE/Engram table (lazy mmap on host RAM, auto-offloaded by llama.cpp).
export PATH="/usr/local/cuda/bin:$PATH"
LLAMA="$HOME/llama.cpp/build/bin/llama-server"
MODEL_DIR="$HOME/models/qwen4-35b-a3b-abliterated"
MODEL="$MODEL_DIR/Qwen4-35B-A3B-abliterated-UD-IQ4_XS-00001-of-00002.gguf"
TEMPLATE="$HOME/programming/mindcraft-ce/scripts/qwen4-chat-template.jinja"
exec "$LLAMA" \
  -m "$MODEL" \
  --mmproj "$MODEL_DIR/mmproj-BF16.gguf" --image-max-tokens 1024 \
  -c 131072 -np 1 -ngl 99 -fa on -ctk q4_0 -ctv q4_0 \
  --jinja --chat-template-file "$TEMPLATE" --alias qwen4 \
  --lazy-mode off --load-mode none -ot "per_layer_token_embd\.weight=CPU" \
  --cache-ram 0 --ctx-checkpoints 8 -cms 1024 \
  --reasoning-budget 2048 --reasoning-budget-message "Stop thinking. Act now: call the next native tool or give a short answer." \
  --host 127.0.0.1 --port 1234 \
  --temp 1.0 --top-p 0.95 --top-k 20 --repeat-penalty 1.0 --min-p 0
