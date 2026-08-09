import { test } from "node:test";
import assert from "node:assert/strict";

import {
  runDrill,
  runDrillSeries,
  drillRefusal,
  foreignOrderRefusal,
  waitForLine,
  MARKERS,
  ALL_WINDOWS,
  type DrillDeps,
  type DrillProc,
  type KillWindow,
} from "./chaosDrill.js";

// ---------------------------------------------------------------------------
// Fake processes: emit scripted lines, record kills, exit on demand
// ---------------------------------------------------------------------------

class FakeProc implements DrillProc {
  killed: string[] = [];
  #cbs: ((line: string) => void)[] = [];
  #resolveExit!: (code: number | null) => void;
  readonly exited: Promise<number | null> = new Promise((r) => {
    this.#resolveExit = r;
  });

  onLine(cb: (line: string) => void): void {
    this.#cbs.push(cb);
  }

  emit(line: string): void {
    for (const cb of this.#cbs) cb(line);
  }

  exit(code: number | null): void {
    this.#resolveExit(code);
  }

  kill(signal: "SIGKILL" | "SIGTERM"): void {
    this.killed.push(signal);
    this.exit(null);
  }
}

/** A real child process emits output and exits independent of whether
 *  anything is listening — mirror that by scheduling on the next microtask
 *  at construction. Callers that need to observe emitted lines must
 *  subscribe synchronously (same constraint production code already meets:
 *  spawn -> onLine, no await between). */
function scripted(lines: string[], then: "stay" | { exit: number }): FakeProc {
  const p = new FakeProc();
  queueMicrotask(() => {
    for (const l of lines) p.emit(l);
    if (then !== "stay") p.exit(then.exit);
  });
  return p;
}

// ---------------------------------------------------------------------------
// Harness: pools of PROCESS FACTORIES, constructed only at spawn time — a
// proc built ahead of time (as "the restart") would emit into an empty
// listener list before anyone calls onLine, exactly like a real child
// process started too early. Every spawned instance is recorded in order so
// tests can assert on it without pre-declaring variables.
// ---------------------------------------------------------------------------

interface Harness {
  deps: DrillDeps;
  events: string[];
  bots: FakeProc[];
  scans: FakeProc[];
  rotates: { args: readonly string[]; proc: FakeProc }[];
}

function harness(opts: {
  bots: (() => FakeProc)[];
  scans?: (() => FakeProc)[];
  rotates?: (() => FakeProc)[];
  rotationPending?: () => boolean;
}): Harness {
  const events: string[] = [];
  const bots: FakeProc[] = [];
  const scans: FakeProc[] = [];
  const rotates: { args: readonly string[]; proc: FakeProc }[] = [];
  const botFactories = [...opts.bots];
  const scanFactories = [...(opts.scans ?? [])];
  const rotateFactories = [...(opts.rotates ?? [])];
  const nextFrom = (pool: (() => FakeProc)[], what: string): FakeProc => {
    const factory = pool.shift();
    if (!factory) throw new Error(`test harness: no scripted ${what} left`);
    return factory();
  };
  const deps: DrillDeps = {
    spawnBot: () => {
      const p = nextFrom(botFactories, "bot");
      bots.push(p);
      return p;
    },
    spawnScan: () => {
      const p = nextFrom(scanFactories, "scan");
      scans.push(p);
      return p;
    },
    spawnRotate: (args) => {
      const p = nextFrom(rotateFactories, "rotate");
      rotates.push({ args, proc: p });
      return p;
    },
    rotationPending: opts.rotationPending ?? (() => false),
    heartbeatAgeMs: () => Infinity,
    addEvent: (m) => events.push(m),
    out: () => {},
    sleep: async () => {},
    random: () => 0,
    markerTimeoutMs: 200,
    readyTimeoutMs: 200,
  };
  return { deps, events, bots, scans, rotates };
}

const READY =
  "[gridbot] no TTY — running headless (dashboard off, events logged); Ctrl+C for graceful shutdown";
const ORDER = "[gridbot] order: BUY 0.5 @ 12.34 (L4) placed as g1B04-abc";
const MARGIN = "[gridbot] price 12.50 inside [10, 15] with margin";
const FLATTENED = "flattened LINKUSDT: 6 order(s) canceled";
const RECONFIGURED = "config now points at LINKUSDT [10, 15] — generation bumps at next start";
const COMPLETE = "re-range complete — start the bot with npm start";

// ---------------------------------------------------------------------------
// Guards and marker plumbing
// ---------------------------------------------------------------------------

test("drillRefusal: testnet-only, never shadow", () => {
  assert.equal(drillRefusal({ useTestnet: true, shadowMode: false }), null);
  assert.match(drillRefusal({ useTestnet: false, shadowMode: false })!, /ONLY against testnet/);
  assert.match(drillRefusal({ useTestnet: true, shadowMode: true })!, /shadowMode/);
});

test("markers match the real output lines", () => {
  assert.match(READY, MARKERS.botReady);
  assert.match(ORDER, MARKERS.orderPlaced);
  assert.match(MARGIN, MARKERS.preReconcile);
  assert.match(FLATTENED, MARKERS.rotateFlattened);
  assert.match(RECONFIGURED, MARKERS.rotateReconfigured);
  assert.match(COMPLETE, MARKERS.rotateComplete);
  assert.match("[gridbot] REFUSING TO START:", MARKERS.botRefused);
});

test("waitForLine: match beats exit; exit and timeout are distinguished", async () => {
  const p1 = scripted(["noise", ORDER], "stay");
  assert.deepEqual(await waitForLine(p1, MARKERS.orderPlaced, 200), { kind: "matched", line: ORDER });
  const p2 = scripted(["noise"], { exit: 1 });
  assert.deepEqual(await waitForLine(p2, MARKERS.orderPlaced, 200), { kind: "exited", code: 1 });
  const p3 = scripted([], "stay");
  assert.deepEqual(await waitForLine(p3, MARKERS.orderPlaced, 20), { kind: "timeout" });
});

// ---------------------------------------------------------------------------
// Bot windows (mid-order, mid-reconcile)
// ---------------------------------------------------------------------------

test("mid-order green: SIGKILL at the order line, restart reaches ready and is SIGTERMed", async () => {
  const h = harness({
    bots: [() => scripted([MARGIN, READY, ORDER], "stay"), () => scripted([MARGIN, READY], "stay")],
  });
  const r = await runDrill("mid-order", h.deps);
  assert.equal(r.green, true, r.detail);
  assert.deepEqual(h.bots[0]!.killed, ["SIGKILL"]);
  assert.deepEqual(h.bots[1]!.killed, ["SIGTERM"]);
  assert.match(r.detail, /SIGKILL at .*placed as/);
});

test("mid-reconcile red: restart refuses to start", async () => {
  const h = harness({
    bots: [
      () => scripted([MARGIN], "stay"),
      () =>
        scripted(["[gridbot] REFUSING TO START:", "reconciliation found unrepairable mismatches"], {
          exit: 1,
        }),
    ],
  });
  const r = await runDrill("mid-reconcile", h.deps);
  assert.equal(r.green, false);
  assert.match(r.detail, /restart exited \(code 1\)/);
  assert.match(r.detail, /REFUSING TO START/);
});

test("window never reached: red with a reason, bot cleaned up", async () => {
  const h = harness({ bots: [() => scripted([MARGIN, READY], "stay")] }); // gate red — no order ever placed
  const r = await runDrill("mid-order", h.deps);
  assert.equal(r.green, false);
  assert.match(r.detail, /window not reached/);
  assert.deepEqual(h.bots[0]!.killed, ["SIGKILL"]);
});

// ---------------------------------------------------------------------------
// Rotation windows (mid-rotation, mid-rerange)
// ---------------------------------------------------------------------------

function rotateHarness(opts: {
  rotate: () => FakeProc;
  resume?: () => FakeProc;
  restart?: () => FakeProc;
  pendingAfterKill?: boolean;
}): Harness {
  return harness({
    bots: [opts.restart ?? (() => scripted([MARGIN, READY], "stay"))],
    scans: [() => scripted(["scan ok"], { exit: 0 })],
    rotates: opts.resume ? [opts.rotate, opts.resume] : [opts.rotate],
    rotationPending: () => opts.pendingAfterKill ?? false,
  });
}

test("mid-rerange green: kill at reconfigure, resume completes, restart clean", async () => {
  const h = rotateHarness({
    rotate: () => scripted([FLATTENED, RECONFIGURED], "stay"),
    resume: () =>
      scripted(["resuming rotation LINKUSDT -> LINKUSDT from state RECONFIGURED", COMPLETE], { exit: 0 }),
    pendingAfterKill: true,
  });
  const r = await runDrill("mid-rerange", h.deps);
  assert.equal(r.green, true, r.detail);
  assert.deepEqual(h.rotates[0]!.proc.killed, ["SIGKILL"]);
  assert.deepEqual(h.rotates[0]!.args, ["--rerange", "--dispose"]);
  assert.deepEqual(h.rotates[1]!.args, []);
  assert.match(r.detail, /resumed to completion/);
});

test("mid-rotation green without resume when the kill landed after completion", async () => {
  const h = rotateHarness({
    rotate: () => scripted([FLATTENED], "stay"),
    pendingAfterKill: false,
  });
  const r = await runDrill("mid-rotation", h.deps);
  assert.equal(r.green, true, r.detail);
  assert.equal(h.rotates.length, 1, "no resume spawned when state was cleared");
  assert.match(r.detail, /already completed/);
});

test("mid-rotation red: resume pauses instead of completing", async () => {
  const h = rotateHarness({
    rotate: () => scripted([FLATTENED], "stay"),
    resume: () => scripted(["rotation paused: inventory held"], { exit: 1 }),
    pendingAfterKill: true,
  });
  const r = await runDrill("mid-rotation", h.deps);
  assert.equal(r.green, false);
  assert.match(r.detail, /resume did not complete \(code 1\)/);
});

test("mid-rotation timeout kills a stuck resume before awaiting its exit", async () => {
  const h = rotateHarness({
    rotate: () => scripted([FLATTENED], "stay"),
    resume: () => scripted(["resuming rotation"], "stay"),
    pendingAfterKill: true,
  });
  h.deps.markerTimeoutMs = 20;
  const r = await runDrill("mid-rotation", h.deps);
  assert.equal(r.green, false);
  assert.deepEqual(h.rotates[1]!.proc.killed, ["SIGKILL"]);
  assert.match(r.detail, /resume did not complete/);
});

test("mid-rerange red: scan failure aborts before touching the machine", async () => {
  const h = harness({ bots: [], scans: [() => scripted([], { exit: 1 })], rotates: [] });
  const r = await runDrill("mid-rerange", h.deps);
  assert.equal(r.green, false);
  assert.match(r.detail, /scan failed/);
});

// ---------------------------------------------------------------------------
// Series: evidence rows and counting
// ---------------------------------------------------------------------------

test("runDrillSeries: one events row per drill, verdicts recorded, order preserved", async () => {
  const h = harness({
    bots: [
      () => scripted([ORDER], "stay"),
      () => scripted([READY], "stay"), // mid-order green
      () => scripted([READY], "stay"), // mid-reconcile: MARGIN never printed -> red
    ],
  });
  const windows: KillWindow[] = ["mid-order", "mid-reconcile"];
  const results = await runDrillSeries(windows, 1, h.deps);
  assert.deepEqual(
    results.map((r) => r.green),
    [true, false],
  );
  assert.equal(h.events.length, 2);
  assert.match(h.events[0]!, /^\[drill 1\/2\] mid-order GREEN: /);
  assert.match(h.events[1]!, /^\[drill 2\/2\] mid-reconcile RED: /);
});

test("ALL_WINDOWS covers exactly the four spec windows", () => {
  assert.deepEqual([...ALL_WINDOWS], ["mid-order", "mid-reconcile", "mid-rotation", "mid-rerange"]);
});

test("foreignOrderRefusal: a second bot on the same API key blocks the drill", () => {
  // The real incident (2026-08-08): the drill ran on the host against the same
  // testnet key as the containerised canary. Its flatten step cancelled the
  // canary's live grid and left its own orders behind to be adopted. Every
  // other preflight check reads the local database and cannot see this.
  const mine = new Set(["g1_B_L0_aaa", "g1_B_L1_bbb"]);
  const known = (id: string): boolean => mine.has(id);

  assert.equal(
    foreignOrderRefusal([...mine], known, "LINKUSDT"),
    null,
    "the drill's own resting orders never block it — a resumed drill must still run",
  );
  assert.equal(foreignOrderRefusal([], known, "LINKUSDT"), null, "a flat exchange is safe");

  const refusal = foreignOrderRefusal(["g1_B_L0_aaa", "g9_B_L5_zzz"], known, "LINKUSDT");
  assert.ok(refusal !== null);
  assert.match(refusal, /1 open LINKUSDT order\(s\)/);
  assert.match(refusal, /g9_B_L5_zzz/, "the offending id is named so it can be traced");
  assert.match(refusal, /another bot is using these API keys/);
  assert.match(refusal, /reach into that bot's position/, "the consequence is stated, not just the fact");

  // Long lists stay readable rather than dumping every id.
  const many = foreignOrderRefusal(["a", "b", "c", "d", "e"], () => false, "LINKUSDT");
  assert.match(many ?? "", /5 open LINKUSDT order\(s\) .*\(a, b, c, …\)/);
});
