#!/bin/bash
# Run ViaProxy (1.21.4 client -> 26.3 server) + Mindcraft CE with the local Andy-4.2 profile, on the desktop (WSL2).
set -u
BOT_HOME="$HOME/herobrine-proxy"
MIND="$HOME/programming/mindcraft-ce"
export PATH="$HOME/.nvm/versions/node/v24.14.1/bin:/usr/local/cuda/bin:$PATH"
cd "$BOT_HOME" || exit 1
java -jar ViaProxy-3.5.0.jar cli --bind-address "127.0.0.1:25568" \
  --backend-address "minecraft.svcover.nl:25565" --backend-version '"26.3"' \
  --auth-method ACCOUNT --minecraft-account-index 1 &
PROXY_PID=$!
trap 'kill "$PROXY_PID" 2>/dev/null || true' EXIT
for attempt in $(seq 1 60); do
  kill -0 "$PROXY_PID" 2>/dev/null || { echo "ViaProxy stopped during startup."; exit 1; }
  (exec 3<>/dev/tcp/127.0.0.1/25568) 2>/dev/null && { exec 3>&-; break; }
  sleep 0.5
done
(exec 3<>/dev/tcp/127.0.0.1/25568) 2>/dev/null || { echo "ViaProxy did not start listening."; exit 1; }
exec 3>&-
echo "Mindcraft CE dashboard: http://127.0.0.1:8080"
cd "$MIND" || exit 1
node main.js --profiles "$MIND/profiles/andy-qwen4.json"
