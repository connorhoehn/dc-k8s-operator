import { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'events';
import { warnOnceDeprecated } from '../../utils/warnOnceDeprecated';

/**
 * @deprecated Use K8s Pod lifecycle (postStart/preStop hooks + init containers)
 * instead. Will be removed with SidecarAgent (hub#1641).
 */
export interface ManagedProcess {
  pid: number;
  child: ChildProcess;
  startedAt: number;
}

/**
 * @deprecated Use K8s Pod lifecycle (postStart/preStop hooks + init containers)
 * instead. Will be removed with SidecarAgent (hub#1641).
 */
export class ProcessManager extends EventEmitter {
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd: string;
  private readonly processes: ManagedProcess[] = [];

  constructor(startScript: string, cwd: string) {
    super();
    warnOnceDeprecated(
      'ProcessManager',
      'Use K8s Pod lifecycle (postStart/preStop hooks + init containers, hub#1641).',
    );
    const parts = startScript.split(/\s+/);
    this.command = parts[0];
    this.args = parts.slice(1);
    this.cwd = cwd;
  }

  get count(): number {
    return this.processes.length;
  }

  get pids(): number[] {
    return this.processes.map((p) => p.pid);
  }

  spawn(): ManagedProcess | null {
    try {
      const child = spawn(this.command, this.args, {
        cwd: this.cwd,
        stdio: 'pipe',
        detached: false,
        env: { ...process.env, DCORE_MANAGED: '1' },
      });

      if (!child.pid) return null;

      const managed: ManagedProcess = {
        pid: child.pid,
        child,
        startedAt: Date.now(),
      };

      child.on('exit', (code, signal) => {
        const idx = this.processes.indexOf(managed);
        if (idx >= 0) this.processes.splice(idx, 1);
        this.emit('exit', { pid: managed.pid, code, signal });
      });

      child.on('error', (err) => {
        this.emit('error', { pid: managed.pid, error: err.message });
      });

      this.processes.push(managed);
      this.emit('spawned', { pid: managed.pid });
      return managed;
    } catch (err) {
      this.emit('error', { error: (err as Error).message });
      return null;
    }
  }

  async stop(pid: number, signal: NodeJS.Signals = 'SIGTERM', timeout = 5000): Promise<boolean> {
    const idx = this.processes.findIndex((p) => p.pid === pid);
    if (idx < 0) return false;

    const managed = this.processes[idx];
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        managed.child.kill('SIGKILL');
      }, timeout);

      managed.child.on('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });

      managed.child.kill(signal);
    });
  }

  async stopAll(signal: NodeJS.Signals = 'SIGTERM', timeout = 5000): Promise<number> {
    const current = [...this.processes];
    const results = await Promise.all(current.map((p) => this.stop(p.pid, signal, timeout)));
    return results.filter(Boolean).length;
  }

  async scaleTo(target: number, signal: NodeJS.Signals = 'SIGTERM'): Promise<{ added: number[]; removed: number[] }> {
    const current = this.count;
    const added: number[] = [];
    const removed: number[] = [];

    if (target > current) {
      for (let i = 0; i < target - current; i++) {
        const proc = this.spawn();
        if (proc) added.push(proc.pid);
      }
    } else if (target < current) {
      const toRemove = this.processes.slice(0, current - target);
      for (const proc of toRemove) {
        await this.stop(proc.pid, signal);
        removed.push(proc.pid);
      }
    }

    return { added, removed };
  }
}
