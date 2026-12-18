import { appendFileSync, mkdirSync, renameSync, statSync } from 'fs';
import settings from '../agent/settings.js';

// Structured trace for later analysis: one JSON object per line in bots/<name>/trace.jsonl (gitignored).
// Events: model (one model step), tool (one tool call with result and duration), message, death.
// Rotates to trace.1.jsonl past 50 MB. Only written when settings.trace_logging is true.
let dir = null;
export function setTraceBot(name) { dir = `./bots/${name}`; }
export function trace(type, data) {
    if (!dir || !settings.trace_logging) return;
    try {
        mkdirSync(dir, { recursive: true });
        const path = `${dir}/trace.jsonl`;
        appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), type, ...data }) + '\n');
        if (statSync(path).size > 50_000_000) renameSync(path, `${dir}/trace.1.jsonl`);
    } catch {}
}
