import { ChildProcess, execFile } from 'child_process';

export type SupervisorState = 'stopped' | 'starting' | 'running' | 'restarting' | 'failed';
export type SupervisorStatus = { state: SupervisorState; restarts: number; lastExit: string | null };

export type SupervisorOptions = {
  name: string;
  /** Starts the process. Called again after every crash. */
  start: () => ChildProcess;
  /** Resolves when the process is ready to serve. Rejecting counts as a failed start. */
  ready: (child: ChildProcess) => Promise<void>;
  /** Pause before restart n (1, 2, ...). Default: 1 s doubling to 30 s. */
  backoffMs?: (n: number) => number;
  /** A run this long counts as healthy and resets the crash count. Default 60 s. */
  stableMs?: number;
  /** Give up after this many crashes in a row. Default 6. */
  maxCrashes?: number;
  /** How long a polite stop may take before the process is killed. Default 5 s. */
  stopGraceMs?: number;
  onStatus?: (s: SupervisorStatus) => void;
  log?: (line: string) => void;
};

/**
 * Keeps one child process alive. A crash restarts it with a growing pause; too many crashes in a row stops
 * trying and reports `failed` (the app shows that instead of restarting forever). `stop()` asks the process to
 * close (by dropping the IPC channel, which the backend listens for), waits, then kills the whole process tree.
 * Nothing restarts once `stop()` was called.
 */
export class Supervisor {
  private child: ChildProcess | null = null;
  private state: SupervisorState = 'stopped';
  private crashes = 0;
  private restarts = 0;
  private lastExit: string | null = null;
  private wantRunning = false;
  private timer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  /** Bumps on every start so a late callback from an old process cannot change the current one. */
  private generation = 0;

  constructor(private readonly o: SupervisorOptions) {}

  status(): SupervisorStatus {
    return { state: this.state, restarts: this.restarts, lastExit: this.lastExit };
  }

  /** Starts it and resolves once ready. Rejects if the FIRST start fails; later crashes are handled by restarts. */
  async start(): Promise<void> {
    this.wantRunning = true;
    this.crashes = 0;
    await this.launch(true);
  }

  /** Manual retry after `failed`. */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    this.wantRunning = false;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.timer = this.stableTimer = null;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      try {
        if (child.connected) child.disconnect(); // polite: the backend closes itself when this drops
      } catch {
        /* already closed */
      }
      const timedOut = await Promise.race([exited.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), this.o.stopGraceMs ?? 5000))]);
      if (timedOut) {
        await killTree(child);
        await exited;
      }
    }
    this.set('stopped');
  }

  private set(state: SupervisorState) {
    this.state = state;
    this.o.onStatus?.(this.status());
  }

  private async launch(first: boolean): Promise<void> {
    const gen = ++this.generation;
    this.set(first ? 'starting' : 'restarting');
    const child = this.o.start();
    this.child = child;
    child.once('exit', (code, signal) => this.onExit(gen, child, `code ${code ?? 'none'}${signal ? `, signal ${signal}` : ''}`));
    child.once('error', (e) => this.onExit(gen, child, `error: ${e.message}`));
    try {
      await this.o.ready(child);
    } catch (e) {
      if (gen !== this.generation) return; // stopped or replaced meanwhile
      await killTree(child);
      if (first) {
        this.wantRunning = false;
        this.set('failed');
        throw e;
      }
      return; // the exit handler schedules the next try
    }
    if (gen !== this.generation) return;
    this.set('running');
    this.stableTimer = setTimeout(() => (this.crashes = 0), this.o.stableMs ?? 60_000);
    this.stableTimer.unref?.();
  }

  private onExit(gen: number, child: ChildProcess, why: string) {
    if (gen !== this.generation || child !== this.child) return;
    this.child = null;
    this.lastExit = why;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    if (!this.wantRunning) return;
    this.crashes++;
    this.o.log?.(`${this.o.name} stopped unexpectedly (${why}); crash ${this.crashes}`);
    if (this.crashes >= (this.o.maxCrashes ?? 6)) {
      this.wantRunning = false;
      this.set('failed');
      return;
    }
    this.restarts++;
    const wait = (this.o.backoffMs ?? ((n) => Math.min(30_000, 1000 * 2 ** (n - 1))))(this.crashes);
    this.set('restarting');
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.wantRunning) void this.launch(false);
    }, wait);
  }
}

/**
 * Resolves when the child says over its private channel that it is listening. Asking the port instead
 * would accept an answer from any other program that holds it, and that program would then be shown in
 * the app window, or be sent passwords.
 */
export function listening(child: ChildProcess, what: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (error?: Error) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onMessage = (m: unknown) => {
      if ((m as { listening?: boolean } | null)?.listening === true) done();
    };
    const onExit = () => done(new Error(`${what} stopped while starting`));
    const timer = setTimeout(() => done(new Error(`${what} did not start`)), timeoutMs);
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

/** Ends a process and everything it started. Windows has no process groups, so `taskkill /T` does it. */
export function killTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.pid === undefined || child.exitCode !== null) return resolve();
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => resolve());
    } else {
      try {
        child.kill('SIGKILL');
      } catch {
        /* gone */
      }
      resolve();
    }
  });
}
