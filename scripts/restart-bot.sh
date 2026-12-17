#!/bin/bash
# Restart ViaProxy + Mindcraft (tmux session "bot") on the desktop.
for p in $(ps -eo pid,args | grep -E 'run-bot[.]sh|ViaProxy-3[.]5|main[.]js --profiles|init_agent[.]js' | grep -v grep | awk '{print $1}'); do
  kill "$p" 2>/dev/null
done
tmux kill-session -t bot 2>/dev/null
sleep 2
tmux new-session -d -s bot "bash $HOME/herobrine-setup/run-bot.sh > $HOME/herobrine-setup/bot.log 2>&1"
sleep "${1:-20}"
grep -E 'chat-signing|logged in|spawned|DISCONNECT|Error|viewer|listening|3000' "$HOME/herobrine-setup/bot.log" | cut -c1-200 | tail -20
