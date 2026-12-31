/**
 * Decides WHEN a sync cycle runs. It never decides what a cycle does.
 *
 * Guarantees (each one is tested):
 *  - single flight: two cycles never run at the same time, however many triggers arrive;
 *  - debounce: a burst of triggers (a flapping connection) becomes one cycle, started once the burst
 *    has been quiet for `debounceMs`, and never later than `maxWaitMs` after the first trigger;
 *  - coalesce: triggers that arrive while a cycle runs cause exactly one follow-up cycle, not one each;
 *  - an offline result ends the run (no tight retry loop); the next trigger starts the next attempt;
 *  - a manual "Sync now" skips the debounce but still joins a cycle that is already running.
 */

export type CycleOutcome = 'OK' | 'OFFLINE' | 'ERROR';

export interface CycleReport {
  outcome: CycleOutcome;
  /** Whatever the cycle wants to show (push and pull results). */
  detail?: unknown;
  error?: string;
}

export type SchedulerState = 'idle' | 'waiting' | 'syncing';

export interface SchedulerOptions {
  debounceMs: number;
  maxWaitMs: number;
  /** Safety valve: follow-up cycles in a row for one burst of triggers. */
  maxFollowUps?: number;
}

export class SyncScheduler<Auth = string | undefined> {
  private timer?: NodeJS.Timeout;
  private firstTriggerAt = 0;
  private running?: Promise<CycleReport>;
  /** Set before the cycle function is first called, so a trigger made from inside it is seen. */
  private busy = false;
  private again = false;
  private leftover = false;
  private auth?: Auth;
  private last?: { at: number; report: CycleReport };
  /** Cycles started since creation; tests use it to prove coalescing. */
  cycles = 0;

  constructor(
    private readonly cycle: (auth: Auth | undefined) => Promise<CycleReport>,
    private readonly opts: SchedulerOptions,
  ) {}

  state(): { state: SchedulerState; lastAt: number | null; last: CycleReport | null } {
    return {
      state: this.busy ? 'syncing' : this.timer ? 'waiting' : 'idle',
      lastAt: this.last?.at ?? null,
      last: this.last?.report ?? null,
    };
  }

  /** Something suggests a sync is worth trying (back online, a timer, a local change). Returns immediately. */
  trigger(auth?: Auth): void {
    if (auth !== undefined) this.auth = auth; // always the freshest token
    if (this.busy) {
      this.again = true;
      return;
    }
    const now = Date.now();
    if (!this.timer) this.firstTriggerAt = now;
    else clearTimeout(this.timer);
    const wait = Math.max(0, Math.min(this.opts.debounceMs, this.firstTriggerAt + this.opts.maxWaitMs - now));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.start();
    }, wait);
    this.timer.unref?.();
  }

  /** The Sync button: run now, or join the cycle that is already running. */
  now(auth?: Auth): Promise<CycleReport> {
    if (auth !== undefined) this.auth = auth;
    if (this.busy) {
      this.again = true; // changes made since that cycle began get their own pass
      return this.running!;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    return this.start();
  }

  /** Runs `job` with no cycle beside it. Anything asked for meanwhile runs afterwards. */
  async exclusive<T>(job: () => Promise<T>): Promise<T> {
    while (this.running) await this.running.catch(() => undefined);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    let done!: (report: CycleReport) => void;
    this.running = new Promise<CycleReport>((resolve) => (done = resolve));
    this.busy = true;
    try {
      return await job();
    } finally {
      this.busy = false;
      this.running = undefined;
      done({ outcome: 'OK' });
      if (this.again) {
        this.again = false;
        this.trigger();
      }
    }
  }

  /** Resolves when nothing is running or waiting. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.running || this.timer) {
      if (this.running) await this.running.catch(() => undefined);
      else await new Promise((r) => setTimeout(r, 5));
    }
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private start(): Promise<CycleReport> {
    if (this.running) return this.running;
    this.busy = true;
    const p = this.loop().finally(() => {
      this.busy = false;
      this.running = undefined;
      // The follow-up cap was hit while changes kept arriving: go again after a normal debounce.
      if (this.leftover) {
        this.leftover = false;
        this.trigger();
      }
    });
    this.running = p;
    return p;
  }

  private async loop(): Promise<CycleReport> {
    let report: CycleReport = { outcome: 'OK' };
    const max = this.opts.maxFollowUps ?? 3;
    for (let i = 0; i <= max; i++) {
      this.again = false;
      this.cycles++;
      try {
        report = await this.cycle(this.auth);
      } catch (e) {
        report = { outcome: 'ERROR', error: (e as Error).message };
      }
      this.last = { at: Date.now(), report };
      // No answer from the cloud: retrying right away cannot help. Wait for the next trigger.
      if (!this.again || report.outcome !== 'OK') break;
      if (i === max) this.leftover = true;
    }
    return report;
  }
}
