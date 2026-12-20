import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { logoutAgent, startAgentWatchdog } from '../mindcraft/mindserver.js';

const init_agent_path = fileURLToPath(new URL('./init_agent.js', import.meta.url));
// How long a process asked to stop has to exit before it is killed. A hung one may never handle the SIGINT.
const STOP_GRACE_MS = 5000;

export class AgentProcess {
    constructor(name, port, process_token) {
        this.name = name;
        this.port = port;
        this.process_token = process_token;
        this.stop_grace_ms = STOP_GRACE_MS;
        this.restartRequested = false;
    }

    start(load_memory=false, init_message=null, count_id=0) {
        this.count_id = count_id;
        this.running = true;
        this.stopping = false;
        this.restartRequested = false;
        if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
        this._lastStart = Date.now();

        let args = [init_agent_path, this.name];
        args.push('-n', this.name);
        args.push('-c', count_id);
        if (load_memory)
            args.push('-l', load_memory);
        if (init_message)
            args.push('-m', init_message);
        args.push('-p', this.port);

        const agentEnv = { ...process.env, MINDCRAFT_AGENT_TOKEN: this.process_token };
        delete agentEnv.MINDCRAFT_CONTROL_TOKEN;
        const agentProcess = spawn(process.execPath, args, {
            stdio: 'inherit',
            stderr: 'inherit',
            env: agentEnv,
        });

        agentProcess.on('exit', (code, signal) => {
            console.log(`Agent process exited with code ${code} and signal ${signal}`);
            this.running = false;
            logoutAgent(this.name);

            if (this.restartRequested) {
                this.restartRequested = false;
                console.log(`Stopped agent ${this.name}. Now restarting.`);
                this.start(true, 'Agent process restarted.', count_id);
                return;
            }
            if (code > 1) {
                console.log(`Ending task`);
                process.exit(code);
            }

            if (this.restartsAfter(code, signal)) {
                const uptime = Date.now() - this._lastStart;
                // A process that fails within 10 s (the Minecraft server is down or restarting, the proxy cannot
                // connect) is retried with backoff - 30 s, 60 s, 2 min, ... up to 5 min - instead of giving up.
                // One quick failure after the 03:05 UTC server restart kept the agent offline for 8 hours.
                if (uptime < 10000) this._quickFails = (this._quickFails || 0) + 1;
                else this._quickFails = 0;
                const delay = this._quickFails === 0 ? 0 : Math.min(5 * 60 * 1000, 30000 * 2 ** (this._quickFails - 1));
                const restart = () => {
                    if (this.stopping) return;
                    this._retryTimer = null;
                    console.log('Restarting agent...');
                    this.start(true, 'Agent process restarted.', count_id, this.port);
                };
                if (delay > 0) {
                    console.error(`Agent process exited after ${Math.round(uptime / 1000)} s (attempt ${this._quickFails}); retrying in ${Math.round(delay / 1000)} s.`);
                    this._retryTimer = setTimeout(restart, delay);
                    this._retryTimer.unref?.();
                } else {
                    console.log('Restarting agent...');
                    restart();
                }
            }
        });

        agentProcess.on('error', (err) => {
            console.error('Agent process error:', err);
        });

        this.process = agentProcess;
        // A process that hangs before it connects to the MindServer is killed like one that hangs later.
        startAgentWatchdog(this.name, { agentProcess: this });
    }

    // Whether an agent whose process exited is started again: after a crash or a kill, but not after a
    // clean exit, an interrupt, or a stop that was asked for, however the process ended.
    restartsAfter(code, signal) {
        return code !== 0 && signal !== 'SIGINT' && !this.stopping;
    }

    stop() {
        this.restartRequested = false;
        if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
        this._stopCurrent();
    }

    _stopCurrent() {
        if (!this.running || this.stopping) return;
        // A stop asked for is not undone: the process is neither restarted nor taken for hung (the
        // MindServer's watchdog) while it shuts down.
        this.stopping = true;
        const child = this.process;
        child.kill('SIGINT');
        const killTimer = setTimeout(() => {
            if (child.exitCode !== null || child.signalCode !== null) return;
            console.warn(`Agent ${this.name} did not stop in time. Killing its process.`);
            child.kill('SIGKILL');
        }, this.stop_grace_ms);
        killTimer.unref();
        child.once('exit', () => clearTimeout(killTimer));
    }

    forceRestart() {
        // Not process.killed: it is set once a signal is sent, and a process asked to stop may still be running.
        if (this.running && this.process) {
            console.log(`Agent process for ${this.name} is still running. Attempting to force restart.`);

            this.restartRequested = true;
            this._stopCurrent();
        } else {
             this.start(true, 'Agent process restarted.', this.count_id);
        }
    }
}
