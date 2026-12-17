// Send a message to the running Mindcraft agent through the MindServer dashboard socket.
// Usage (from the repo root, desktop): node scripts/send-message.mjs "your instruction"
// Or from the Mac:  hbmsg "your instruction"   (wrapper: ~/Documents/Codex/2026-12-16/new-chat/hbmsg)
import { io } from 'socket.io-client';
const text = process.argv.slice(2).join(' ') || '!stop';
const s = io('http://127.0.0.1:8080', { reconnection: false, timeout: 3000 });
s.once('connect', () => {
  s.emit('listen-to-agents');
  setTimeout(() => {
    s.emit('send-message', 'Herobrine', { from: 'ADMIN', message: text });
    setTimeout(() => { s.close(); process.exit(0); }, 500);
  }, 300);
});
s.once('connect_error', (e) => { console.error('MindServer not reachable on 127.0.0.1:8080:', e.message); process.exit(1); });
setTimeout(() => process.exit(1), 5000);
