#!/bin/bash
# Andy-4.2 (Q8_0) model server for Mindcraft CE on the desktop (WSL2 + RTX 4090)
export PATH="/usr/local/cuda/bin:$PATH"
LLAMA="$HOME/llama.cpp/build/bin/llama-server"
MODEL_DIR="$HOME/models/andy-4.2"
TEMPLATE="$HOME/programming/mindcraft-ce/scripts/qwen35-chat-template.jinja"
exec "$LLAMA" \
  -m "$MODEL_DIR/andy-4.2.q8_0.gguf" \
  --mmproj "$MODEL_DIR/mmproj-BF16.gguf" \
  -c 32768 -np 1 -ngl 99 -fa on -ctk q8_0 -ctv q8_0 \
  --jinja --chat-template-file "$TEMPLATE" --alias andy-4.2 \
  --reasoning-budget 1024 --reasoning-budget-message "Stop thinking. Act now: call the next native tool or give a short answer." \
  --host 127.0.0.1 --port 1234 \
  --temp 0.6 --top-p 0.95 --top-k 20 --repeat-penalty 1.0 --min-p 0
