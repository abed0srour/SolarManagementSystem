import { CycleReport, SyncScheduler } from './scheduler';

/**
 * The scheduler decides when a sync cycle runs. These tests use real (short) timers and a cycle
 * the test controls, so they prove the timing rules without any database.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A cycle that records how many run at once and waits until the test lets it finish. */
function controlledCycle(result: () => CycleReport = () => ({ outcome: 'OK' })) {
  const gates: Array<() => void> = [];
  const state = { started: 0, active: 0, maxActive: 0, auths: [] as Array<string | undefined>, auto: false };
  const fn = async (auth: string | undefined): Promise<CycleReport> => {
    state.started++;
    state.active++;
    state.maxActive = Math.max(state.maxActive, state.active);
    state.auths.push(auth);
    if (!state.auto) await new Promise<void>((resolve) => gates.push(resolve));
    state.active--;
    return result();
  };
  return { fn, state, release: () => gates.shift()?.(), pendingGates: () => gates.length };
}

const make = (c: ReturnType<typeof controlledCycle>, debounceMs = 40, maxWaitMs = 200) => new SyncScheduler<string>(c.fn, { debounceMs, maxWaitMs });

describe('sync scheduler', () => {
  it('turns a burst of reconnect triggers into ONE cycle, started after the burst is quiet', async () => {
    const c = controlledCycle();
    c.state.auto = true;
    const s = make(c, 150, 5000);
    for (let i = 0; i < 20; i++) {
      s.trigger('t');
      await sleep(5);
    }
    expect(c.state.started).toBe(0); // still inside the debounce window the whole time
    await sleep(250);
    await s.idle();
    expect(c.state.started).toBe(1);
    expect(s.cycles).toBe(1);
  });

  it('does not wait forever while triggers keep coming (max wait)', async () => {
    const c = controlledCycle();
    c.state.auto = true;
    const s = make(c, 60, 150);
    const t0 = Date.now();
    while (c.state.started === 0 && Date.now() - t0 < 1000) {
      s.trigger('t');
      await sleep(10);
    }
    expect(c.state.started).toBe(1);
    expect(Date.now() - t0).toBeLessThan(500);
    await s.idle();
  });

  it('never runs two cycles at once; triggers during a cycle collapse into exactly one follow-up', async () => {
    const c = controlledCycle();
    const s = make(c, 10, 50);
    s.trigger('t');
    await sleep(40);
    expect(c.state.started).toBe(1);
    expect(s.state().state).toBe('syncing');

    for (let i = 0; i < 25; i++) {
      s.trigger('t');
      void s.now('t'); // the Sync button hammered as well
    }
    await sleep(60);
    expect(c.state.started).toBe(1); // nothing new started while the first is running

    c.release(); // first cycle ends
    await sleep(30);
    expect(c.state.started).toBe(2); // one follow-up, not 50
    c.release();
    await s.idle();
    expect(c.state.started).toBe(2);
    expect(c.state.maxActive).toBe(1);
    expect(s.state().state).toBe('idle');
  });

  it('does not loop when the cloud cannot be reached; the next trigger tries again', async () => {
    let n = 0;
    const c = controlledCycle(() => ({ outcome: n++ === 0 ? 'OFFLINE' : 'OK', error: 'unreachable' }));
    c.state.auto = true;
    const s = make(c, 10, 50);
    const first = s.now('t');
    s.trigger('t'); // arrives during the cycle
    expect((await first).outcome).toBe('OFFLINE');
    await sleep(60);
    expect(c.state.started).toBe(1); // offline ends the run even though a trigger was waiting
    s.trigger('t'); // connectivity returned
    await sleep(40);
    await s.idle();
    expect(c.state.started).toBe(2);
  });

  it('"Sync now" skips the debounce but joins a cycle already in flight (same result, one run)', async () => {
    const c = controlledCycle();
    const s = make(c, 5000, 10_000);
    s.trigger('t'); // would wait 5 s
    const a = s.now('t'); // runs immediately
    await sleep(10);
    expect(c.state.started).toBe(1);
    const b = s.now('t'); // joins
    expect(c.state.started).toBe(1);
    c.release();
    await sleep(20);
    c.release(); // the follow-up that b asked for
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual(rb);
    expect(c.state.maxActive).toBe(1);
    await s.idle();
  });

  it('uses the newest token, because a cycle may start minutes after the trigger', async () => {
    const c = controlledCycle();
    c.state.auto = true;
    const s = make(c, 20, 100);
    s.trigger('old-token');
    s.trigger('fresh-token');
    s.trigger(undefined);
    await sleep(60);
    await s.idle();
    expect(c.state.auths).toEqual(['fresh-token']);
  });

  it('a cycle that throws is reported as an error and does not wedge the scheduler', async () => {
    let calls = 0;
    const s = new SyncScheduler<string>(
      async () => {
        calls++;
        if (calls === 1) throw new Error('disk full');
        return { outcome: 'OK' };
      },
      { debounceMs: 5, maxWaitMs: 20 },
    );
    expect(await s.now('t')).toMatchObject({ outcome: 'ERROR', error: 'disk full' });
    expect(s.state().state).toBe('idle');
    expect(await s.now('t')).toMatchObject({ outcome: 'OK' });
  });

  it('caps back-to-back follow-up cycles', async () => {
    let calls = 0;
    const s = new SyncScheduler<string>(
      async () => {
        calls++;
        s.trigger('t'); // something changes during every single cycle
        return { outcome: 'OK' };
      },
      { debounceMs: 5, maxWaitMs: 20, maxFollowUps: 2 },
    );
    await s.now('t');
    expect(calls).toBe(3); // the first + two follow-ups, then it stops and waits for a fresh trigger
    s.dispose();
  });
});
