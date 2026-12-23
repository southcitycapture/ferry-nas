/**
 * Transfers and deletions against a real rclone, on this machine only: a private
 * rcd on localhost whose "db" and "qnap" remotes are two temp folders. Skipped
 * when rclone isn't installed.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const skip = spawnSync("rclone", ["version"]).status === 0 ? false : "rclone isn't installed";
const PORT = 45617;
const root = mkdtempSync(join(tmpdir(), "ferry-test-"));
const db = join(root, "db");
const nas = join(root, "nas", "Storage");
process.env.FERRY_RC_TRANSPORT = "http";
process.env.FERRY_RC_URL = `http://127.0.0.1:${PORT}`;
delete process.env.FERRY_PINGS_URL;
process.env.FERRY_ARCHIVE_DEVICE = "qnap-bak";
process.env.FERRY_MAKE_ROOM_RULE = "on"; // the make-room rule is locked without this; one test below takes it away
process.chdir(root); // Ferry keeps its state in ./data

let engine: ChildProcess;
async function startEngine(bw = "off") {
  engine = spawn("rclone", ["--config", join(root, "rclone.conf"), "--bwlimit", bw, "rcd", "--rc-no-auth", "--rc-addr", `127.0.0.1:${PORT}`], {
    stdio: "ignore",
    env: { ...process.env, RCLONE_LOCAL_NO_CLONE: "true" }, // macOS clones files instantly, bandwidth limit or not
  });
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${process.env.FERRY_RC_URL}/rc/noop`, { method: "POST" }).then((r) => r.ok).catch(() => false)) return;
    await sleep(100);
  }
  throw new Error("rclone rcd didn't start");
}
async function killEngine() {
  const gone = new Promise((r) => engine.once("exit", r));
  engine.kill("SIGKILL");
  await gone;
}
function put(path: string, content: string | number) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof content === "number" ? Buffer.alloc(content, 1) : content);
}
const state = <T,>(f: string): T => JSON.parse(readFileSync(join(root, "data", f), "utf8")) as T;
const save = (f: string, v: unknown) => put(join(root, "data", f), JSON.stringify(v));

const jobsLib = skip ? null! : await import("@/lib/jobs");
const runLib = skip ? null! : await import("@/lib/autopilot/run");
type Job = import("@/lib/jobs").JobWithLive;
type Action = import("@/lib/autopilot/store").Action;

async function until(id: string, done: (j: Job) => boolean): Promise<Job> {
  let last: Job | undefined;
  for (let i = 0; i < 100; i++) {
    last = (await jobsLib.listJobsWithLive(0)).find((j) => j.id === id);
    if (last && done(last)) return last;
    await sleep(100);
  }
  throw new Error(`gave up on ${JSON.stringify(last)}`);
}

before(async () => {
  if (skip) return;
  writeFileSync(join(root, "rclone.conf"), `[db]\ntype = alias\nremote = ${db}\n[qnap]\ntype = alias\nremote = ${join(root, "nas")}\n`);
  mkdirSync(nas, { recursive: true });
  save("devices.json", [{ id: "qnap-bak", name: "QNAP", remote: "qnap", host: "", share: "Storage", basePath: "RealEstate-2026", reserveGiB: 1 }]);
  await startEngine();
});
after(async () => {
  if (skip) return;
  await killEngine();
  process.chdir(tmpdir());
  rmSync(root, { recursive: true, force: true });
});

const WF = "Real Estate/2026/Working Files";

test("a copy knows its real size, then verifies; skipped junk isn't a mismatch", { skip }, async () => {
  put(join(db, WF, "WF 1_Jan/a/one.mov"), 5000);
  put(join(db, WF, "WF 1_Jan/two.jpg"), 300);
  put(join(db, WF, "WF 1_Jan/.DS_Store"), 77);
  const { id } = await jobsLib.startJob(`${WF}/WF 1_Jan`, "qnap-bak");
  const j = await until(id, (x) => x.verify?.status === "passed" && !x.sizing);
  assert.deepEqual([j.status, j.sourceBytes, j.sourceFiles, j.progress.total], ["done", 5300, 2, 5300]);
  assert.ok(!existsSync(join(nas, "RealEstate-2026/WF 1_Jan/.DS_Store")));
});

test("a mismatch after the copy fails the verify", { skip }, async () => {
  put(join(db, WF, "WF 2_Feb/a.mov"), 100);
  put(join(nas, "RealEstate-2026/WF 2_Feb/a.mov"), 100);
  const { rc, readCheck } = await import("@/lib/rcd");
  put(join(db, WF, "WF 2_Feb/late.mov"), 100);
  const ref = await rc.checkAsync(`db:${WF}/WF 2_Feb`, "qnap:Storage/RealEstate-2026/WF 2_Feb", {});
  await sleep(500);
  const s = await rc.jobState(ref);
  assert.ok(s.state === "finished" && s.ok, "the engine calls the job itself a success");
  assert.equal(readCheck(s).ok, false);
  assert.match(readCheck(s).detail, /late\.mov/);
  assert.equal((await rc.jobState({ ...ref, group: "ferry/other" })).state, "lost", "a reused number isn't ours");
});

test("an engine restart mid-copy: resumed by itself, once, and finished", { skip }, async () => {
  await killEngine();
  await startEngine("2M");
  for (let i = 0; i < 6; i++) put(join(db, WF, `WF 3_Mar/${i}.mov`), 2_000_000);
  const first = await jobsLib.startJob(`${WF}/WF 3_Mar`, "qnap-bak");
  await assert.rejects(jobsLib.startJob(`${WF}/WF 3_Mar`, "qnap-bak"), /already running/);
  await until(first.id, (x) => (x.bytesDone ?? 0) > 1_000_000);
  await killEngine();
  const blind = (await jobsLib.listJobsWithLive(0)).find((j) => j.id === first.id)!;
  assert.deepEqual([blind.status, !!blind.engineError], ["running", true], "engine down: no conclusions");
  await startEngine();
  const { rc } = await import("@/lib/rcd");
  for (let i = 0; i < 8; i++) await rc.noop(); // the new engine hands out the same numbers again
  const lost = await until(first.id, (x) => x.status === "unknown");
  assert.ok(lost.retryAt! > Date.now());
  save("jobs.json", state<Job[]>("jobs.json").map((j) => (j.id === first.id ? { ...j, retryAt: Date.now() - 1 } : j)));
  await jobsLib.listJobsWithLive(0);
  const next = state<Job[]>("jobs.json").filter((j) => j.resumedFrom === first.id);
  assert.equal(next.length, 1);
  assert.ok((next[0].alreadyThere ?? 0) < 12_000_000, "half-copied files don't count");
  const done = await until(next[0].id, (x) => x.verify?.status === "passed");
  assert.equal(done.progress.total, 12_000_000);
  assert.equal(state<Job[]>("jobs.json").filter((j) => j.resumedFrom === first.id).length, 1);
});

test("a third copy to one device queues; stopping is final", { skip }, async () => {
  await killEngine();
  await startEngine("1M");
  const ids: string[] = [];
  for (const m of ["WF 4_Apr", "WF 5_May", "WF 6_Jun"]) {
    for (let i = 0; i < 4; i++) put(join(db, WF, m, `${i}.mov`), 3_000_000);
    ids.push((await jobsLib.startJob(`${WF}/${m}`, "qnap-bak")).id);
  }
  const by = async () => new Map((await jobsLib.listJobsWithLive(0)).map((j) => [j.id, j.status]));
  let s = await by();
  assert.deepEqual(ids.map((i) => s.get(i)), ["running", "running", "queued"]);
  await jobsLib.stopJob(ids[0]);
  s = await by();
  assert.deepEqual(ids.map((i) => s.get(i)), ["stopped", "running", "running"]);
  await jobsLib.stopJob(ids[1]);
  await jobsLib.stopJob(ids[2]);
  s = await by();
  assert.deepEqual(ids.map((i) => s.get(i)), ["stopped", "stopped", "stopped"]);
  await killEngine();
  await startEngine();
});

const PLACE = { dropbox: "db:", archive: "qnap-bak  qnap:Storage" };
function approved(over: Partial<Action> & Pick<Action, "type" | "monthKey" | "params">): Action {
  return { id: `${over.type}-${over.monthKey}-${Math.random()}`, runId: "t", label: over.monthKey, status: "approved", reason: "", bytes: 100, on: PLACE, createdAt: 1, updatedAt: 1, ...over };
}
async function settle(...actions: Action[]): Promise<Action[]> {
  save("autopilot/actions.json", actions);
  for (let i = 0; i < 40; i++) {
    await runLib.advance();
    const now = state<Action[]>("autopilot/actions.json");
    if (now.every((a) => ["done", "failed"].includes(a.status))) return now;
    await sleep(100);
  }
  throw new Error(JSON.stringify(state("autopilot/actions.json")));
}

test("Dropbox removal: refused when one file is missing from the archive", { skip }, async () => {
  const params = { dropboxPath: `${WF}/WF 2_Feb`, qnapPath: "RealEstate-2026/WF 2_Feb" };
  const [a] = await settle(approved({ type: "dropbox_cleanup", monthKey: "2026-02", params }));
  assert.equal(a.status, "failed");
  assert.match(a.detail!, /Not deleted.*late\.mov/);
  assert.ok(existsSync(join(db, WF, "WF 2_Feb/late.mov")));
});

test("Dropbox removal: refused when the check saw no files", { skip }, async () => {
  mkdirSync(join(db, WF, "WF 7_Jul"), { recursive: true });
  mkdirSync(join(nas, "RealEstate-2026/WF 7_Jul"), { recursive: true });
  const params = { dropboxPath: `${WF}/WF 7_Jul`, qnapPath: "RealEstate-2026/WF 7_Jul" };
  const [a] = await settle(approved({ type: "dropbox_cleanup", monthKey: "2026-07", params }));
  assert.match(a.detail!, /found no files/);
  assert.ok(existsSync(join(db, WF, "WF 7_Jul")));
});

test("Dropbox removal: goes ahead when everything matches; the archive stays", { skip }, async () => {
  const params = { dropboxPath: `${WF}/WF 1_Jan`, qnapPath: "RealEstate-2026/WF 1_Jan" };
  const [a] = await settle(approved({ type: "dropbox_cleanup", monthKey: "2026-01", params }));
  assert.equal(a.status, "done", a.detail);
  assert.ok(!existsSync(join(db, WF, "WF 1_Jan")));
  assert.ok(existsSync(join(nas, "RealEstate-2026/WF 1_Jan/a/one.mov")));
  assert.ok(existsSync(join(db, WF, "WF 2_Feb")), "only that month");
});

test("archive prune empties the month and its recycle-bin copy, nothing else", { skip }, async () => {
  put(join(nas, "RealEstate-2025/WF 3_Mar/x.mov"), 10);
  put(join(nas, "@Recycle/RealEstate-2025/WF 3_Mar/x.mov"), 10);
  put(join(nas, "@Recycle/RealEstate-2025/WF 4_Apr/x.mov"), 10);
  const [ok, bad] = await settle(
    approved({ type: "qnap_prune", monthKey: "2025-03", params: { qnapPath: "RealEstate-2025/WF 3_Mar" } }),
    approved({ type: "qnap_prune", monthKey: "2025-03", params: { qnapPath: "RealEstate-2025" } }),
  );
  assert.equal(ok.status, "done", ok.detail);
  assert.match(bad.detail!, /Refused/);
  assert.ok(!existsSync(join(nas, "RealEstate-2025/WF 3_Mar")) && !existsSync(join(nas, "@Recycle/RealEstate-2025/WF 3_Mar")));
  assert.ok(existsSync(join(nas, "@Recycle/RealEstate-2025/WF 4_Apr/x.mov")));
});

test("a job without a group is only ours if it started when we started it", async () => {
  const { isReusedJob } = await import("@/lib/rcd");
  const startedAt = Date.parse("2026-12-21T22:49:19.721Z");
  const ours = { group: "job/6", startTime: "2026-12-21T17:49:19.719473727-05:00" };
  assert.equal(isReusedJob({ jobid: 6, startedAt }, ours), false);
  // Same number after an engine restart: another unnamed job, started later.
  assert.equal(isReusedJob({ jobid: 6, startedAt }, { group: "job/6", startTime: "2026-12-22T03:10:00-05:00" }), true);
  // Same number, now a job Ferry named.
  assert.equal(isReusedJob({ jobid: 6, startedAt }, { group: "ferry/abc", startTime: ours.startTime }), true);
  // Nothing to compare with: leave it alone, as before.
  assert.equal(isReusedJob({ jobid: 6 }, ours), false);
  // A named job is judged by its name only, whenever it started.
  assert.equal(isReusedJob({ jobid: 9, group: "ferry/abc", startedAt: 1 }, { group: "ferry/abc", startTime: ours.startTime }), false);
  assert.equal(isReusedJob({ jobid: 9, group: "ferry/abc" }, { group: "job/9" }), true);
});

test("Dropbox's catch-all error is worth another try", async () => {
  const { isTransient } = await import("@/lib/retry");
  assert.equal(isTransient("unexpected error occurred"), true);
  assert.equal(isTransient("permission denied: unexpected error"), false);
});

// ---- Standing rules: what may be deleted without a person's OK ----------------

const OLD = "Real Estate/2025/Working Files/WF 3_Mar";
const OLD_COPY = "RealEstate-2025/WF 3_Mar";
/** A file last changed long ago: a month with a fresh file counts as still being edited. */
function putOld(path: string, size: number) {
  put(path, size);
  const then = new Date("2025-06-01T12:00:00Z");
  utimesSync(path, then, then);
}
/** One old month, identical on Dropbox and on the archive, and nothing else anywhere. */
function oneArchivedMonth() {
  rmSync(join(db, "Real Estate"), { recursive: true, force: true });
  for (const y of ["2025", "2026"]) rmSync(join(nas, `RealEstate-${y}`), { recursive: true, force: true });
  rmSync(join(nas, "@Recycle"), { recursive: true, force: true });
  putOld(join(db, OLD, "a/one.mov"), 5000);
  putOld(join(nas, OLD_COPY, "a/one.mov"), 5000);
  save("autopilot/actions.json", []);
  rmSync(join(root, "data", "autopilot", "scan-cache.json"), { force: true });
}
/** Run the planner once with this policy and return the actions it left. */
async function planWith(policy: Record<string, unknown>): Promise<Action[]> {
  save("autopilot/policy.json", policy);
  assert.equal(runLib.startRun("manual").started, true);
  for (let i = 0; i < 300 && runLib.currentRun().running; i++) await sleep(100);
  assert.equal(runLib.currentRun().running, false, "the run finished");
  return state<Action[]>("autopilot/actions.json");
}
async function tick(times: number): Promise<Action[]> {
  for (let i = 0; i < times; i++) {
    await runLib.advance();
    await sleep(100);
  }
  return state<Action[]>("autopilot/actions.json");
}
const removal = (l: Action[]) => l.filter((a) => a.type === "dropbox_cleanup" && a.status !== "superseded");
// The test "Dropbox" is this machine's disk, so 1000 TB kept free always counts as short.
const SHORT = 1000;

test("standing rule, dry run: its deletion is only planned, and nothing happens", { skip }, async () => {
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN; // plan by the built-in rules
  oneArchivedMonth();
  const [a, ...more] = removal(await planWith({ mode: "dry-run", dropboxKeepFreeTB: SHORT, autoPruneArchive: true }));
  assert.ok(a, JSON.stringify(state<unknown[]>("autopilot/runs.json")[0]));
  assert.equal(more.length, 0);
  assert.deepEqual([a.status, a.decidedBy, a.monthKey], ["planned", undefined, "2025-03"]);
  assert.equal(removal(await tick(5))[0].status, "planned");
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("live with the rules off: every deletion still waits for a person", { skip }, async () => {
  oneArchivedMonth();
  const [a] = removal(await planWith({ mode: "live" }));
  assert.deepEqual([a.status, a.decidedBy], ["awaiting_approval", undefined]);
  assert.equal(removal(await tick(5))[0].status, "awaiting_approval");
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("live with plenty free: the keep-free rule removes nothing and asks nothing", { skip }, async () => {
  oneArchivedMonth();
  assert.deepEqual(removal(await planWith({ mode: "live", dropboxKeepFreeTB: 1e-9 })), []);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("live and short on Dropbox: the rule approves, the archive is checked, the month leaves Dropbox only", { skip }, async () => {
  oneArchivedMonth();
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  const [a] = removal(await planWith({ mode: "live", dropboxKeepFreeTB: SHORT }));
  assert.deepEqual([a.status, a.decidedBy], ["approved", STANDING_RULE]);
  let now = a;
  for (let i = 0; i < 60 && !["done", "failed"].includes(now.status); i++) now = removal(await tick(1))[0];
  assert.equal(now.status, "done", now.detail);
  assert.ok(!existsSync(join(db, OLD)));
  assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")), "the archive copy stays");
});

test("live and short on Dropbox, but the month was edited this week: left alone, with the reason", { skip }, async () => {
  oneArchivedMonth();
  put(join(db, OLD, "a/one.mov"), 5000); // same size, changed just now
  assert.deepEqual(removal(await planWith({ mode: "live", dropboxKeepFreeTB: SHORT })), []);
  assert.match(JSON.stringify(state<{ anomalies: unknown }[]>("autopilot/runs.json")[0].anomalies), /edited recently/);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("the rule's OK is checked against the archive like anyone's: a file missing there stops it", { skip }, async () => {
  oneArchivedMonth();
  const acts = await planWith({ mode: "live", dropboxKeepFreeTB: SHORT });
  assert.equal(removal(acts)[0].status, "approved");
  put(join(db, OLD, "late.mov"), 10); // arrives after the plan, before the removal
  let now = removal(acts)[0];
  for (let i = 0; i < 60 && !["done", "failed"].includes(now.status); i++) now = removal(await tick(1))[0];
  assert.equal(now.status, "failed");
  assert.match(now.detail!, /Not deleted/);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("a rule switched off, or dry run switched on, takes back what the rule approved but hadn't started", { skip }, async () => {
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  const params = { dropboxPath: OLD, qnapPath: OLD_COPY };
  for (const policy of [
    { mode: "live", dropboxKeepFreeTB: 0, autoPruneArchive: true },
    { mode: "dry-run", dropboxKeepFreeTB: SHORT, autoPruneArchive: true },
  ]) {
    oneArchivedMonth();
    save("autopilot/policy.json", policy);
    save("autopilot/actions.json", [approved({ type: "dropbox_cleanup", monthKey: "2025-03", params, decidedBy: STANDING_RULE })]);
    const [a] = await tick(4);
    assert.deepEqual([a.status, a.decidedBy], ["awaiting_approval", undefined], JSON.stringify(policy));
    assert.ok(existsSync(join(db, OLD, "a/one.mov")), "nothing was deleted");
  }
  // The same for an archive deletion.
  oneArchivedMonth();
  save("autopilot/policy.json", { mode: "live", dropboxKeepFreeTB: SHORT, autoPruneArchive: false });
  save("autopilot/actions.json", [approved({ type: "qnap_prune", monthKey: "2025-03", params: { qnapPath: OLD_COPY }, decidedBy: STANDING_RULE })]);
  assert.equal((await tick(4))[0].status, "awaiting_approval");
  assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")));
  // A person's own OK is not taken back by any of this.
  oneArchivedMonth();
  save("autopilot/policy.json", { mode: "dry-run" });
  const [done] = await settle(approved({ type: "dropbox_cleanup", monthKey: "2025-03", params, decidedBy: "Sam" }));
  assert.equal(done.status, "done", done.detail);
});

test("an archive that finishes asks about Dropbox only when no rule decides it", { skip }, async () => {
  const NEW = "Real Estate/2025/Working Files/WF 5_May";
  // The third case: the rule was on when the copy started, and Autopilot is back in dry run when it ends.
  for (const [policy, asks, later] of [
    [{ mode: "live" }, 1, null],
    [{ mode: "live", dropboxKeepFreeTB: 1e-9 }, 0, null],
    [{ mode: "live", dropboxKeepFreeTB: 1e-9 }, 1, { mode: "dry-run", dropboxKeepFreeTB: 1e-9 }],
  ] as const) {
    oneArchivedMonth();
    rmSync(join(db, OLD), { recursive: true, force: true });
    rmSync(join(nas, OLD_COPY), { recursive: true, force: true });
    putOld(join(db, NEW, "b.mov"), 4000);
    let acts = await planWith(policy);
    const archive = () => acts.find((a) => a.type === "archive" && a.monthKey === "2025-05")!;
    assert.ok(archive(), "May is to be archived");
    acts = await tick(1);
    assert.equal(archive().status, "running");
    if (later) save("autopilot/policy.json", later);
    for (let i = 0; i < 150 && !["done", "failed"].includes(archive().status); i++) {
      await jobsLib.listJobsWithLive(0); // what the app's job tracker does every few seconds
      acts = await tick(1);
    }
    assert.equal(archive().status, "done", JSON.stringify([archive(), state<unknown[]>("jobs.json")]).slice(0, 1500));
    assert.equal(removal(acts).filter((a) => a.status === "awaiting_approval").length, asks, JSON.stringify(policy));
    assert.ok(existsSync(join(db, NEW, "b.mov")));
  }
});

test("a rule switched on takes over requests that were waiting for an OK; switched off, they keep waiting", { skip }, async () => {
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  const params = { dropboxPath: OLD, qnapPath: OLD_COPY };
  const asked = (): Action => ({ ...approved({ type: "dropbox_cleanup", monthKey: "2025-03", params }), id: "old-ask", status: "awaiting_approval", decidedBy: undefined });
  // Rule on and Dropbox short: the old request closes and the rule decides the month itself.
  oneArchivedMonth();
  save("autopilot/actions.json", [asked()]);
  let acts = await planWith({ mode: "live", dropboxKeepFreeTB: SHORT });
  assert.equal(acts.find((a) => a.id === "old-ask")!.status, "superseded");
  assert.deepEqual(removal(acts).map((a) => [a.status, a.decidedBy]), [["approved", STANDING_RULE]]);
  // Rule on with plenty free: the request closes, and nothing takes its place.
  oneArchivedMonth();
  save("autopilot/actions.json", [asked()]);
  acts = await planWith({ mode: "live", dropboxKeepFreeTB: 1e-9 });
  assert.equal(acts.find((a) => a.id === "old-ask")!.status, "superseded");
  assert.deepEqual(removal(acts), []);
  // Only the archive rule on: a Dropbox request is not that rule's to close.
  for (const policy of [{ mode: "live", autoPruneArchive: true }, { mode: "dry-run", dropboxKeepFreeTB: SHORT }]) {
    oneArchivedMonth();
    save("autopilot/actions.json", [asked()]);
    acts = await planWith(policy);
    assert.equal(acts.find((a) => a.id === "old-ask")!.status, "awaiting_approval", JSON.stringify(policy));
  }
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("a rule switched off while its deletion is still being checked: the check's result is not acted on", { skip }, async () => {
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  oneArchivedMonth();
  const acts = await planWith({ mode: "live", dropboxKeepFreeTB: SHORT });
  assert.equal(removal(acts)[0].status, "approved");
  let now = removal(await tick(1))[0]; // the check against the archive starts
  assert.deepEqual([now.status, now.phase, now.decidedBy], ["verifying", "verify", STANDING_RULE]);
  save("autopilot/policy.json", { mode: "live", dropboxKeepFreeTB: 0 });
  for (let i = 0; i < 8; i++) now = removal(await tick(1))[0];
  assert.deepEqual([now.status, now.decidedBy, now.phase], ["awaiting_approval", undefined, undefined]);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")), "nothing was deleted");
});

test("the early look at Dropbox's space asks for a run only when the rule is on, live, and short", async () => {
  const { belowKeepFree } = await import("@/lib/autopilot/scheduler");
  const T = 1024 ** 4;
  const live = { mode: "live" as const, dropboxKeepFreeTB: 1.5 };
  assert.equal(belowKeepFree(live, 1.4 * T, 24 * T), true);
  assert.equal(belowKeepFree(live, 1.5 * T, 24 * T), false);
  assert.equal(belowKeepFree(live, 3 * T, 24 * T), false);
  assert.equal(belowKeepFree(live, undefined, 24 * T), false);
  // Readings no Dropbox can have: worth a run, which then says it couldn't read the space.
  for (const free of [-1, NaN, Infinity, 25 * T]) assert.equal(belowKeepFree(live, free, 24 * T), true, String(free));
  assert.equal(belowKeepFree({ mode: "dry-run", dropboxKeepFreeTB: 1.5 }, 0.1 * T, 24 * T), false);
  assert.equal(belowKeepFree({ mode: "live", dropboxKeepFreeTB: 0 }, 0.1 * T, 24 * T), false);
});

test("with the keep-free rule on, Dropbox is read again: an edit since the last run is seen", { skip }, async () => {
  oneArchivedMonth();
  // A first run reads the month and remembers what it saw.
  assert.equal(removal(await planWith({ mode: "dry-run" })).length, 1);
  put(join(db, OLD, "a/one.mov"), 5000); // same size, changed just now
  // Rules off: the remembered reading is good enough to ask a person with.
  assert.equal(removal(await planWith({ mode: "live" }))[0].status, "awaiting_approval");
  // Rule on: it would delete without asking, so it looks again and sees the edit.
  assert.deepEqual(removal(await planWith({ mode: "live", dropboxKeepFreeTB: SHORT })), []);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("a run that couldn't read everything: the rule removes nothing and says why", { skip }, async () => {
  oneArchivedMonth();
  // The archive's recycle bin can't be listed this run (a file sits where the folder should be).
  put(join(nas, "@Recycle"), 1);
  const acts = await planWith({ mode: "live", dropboxKeepFreeTB: SHORT });
  const run = state<{ errors?: string[] }[]>("autopilot/runs.json")[0];
  assert.deepEqual(removal(acts), [], JSON.stringify(run).slice(0, 900));
  assert.match(JSON.stringify(run), /reading failed/);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
  // Readable again: the rule does its job.
  rmSync(join(nas, "@Recycle"), { force: true });
  assert.equal(removal(await planWith({ mode: "live", dropboxKeepFreeTB: SHORT }))[0].status, "approved");
});

/** A transfer to the archive that Ferry believes is still running. */
const openCopy = (destName: string, dstFs: string) => ({
  id: `open-${destName}`, jobid: 99999, source: "x", deviceId: "qnap-bak", deviceName: "QNAP", destName, srcFs: "db:x", dstFs, startedAt: Date.now(), status: "running",
});

// ---- Which waiting archive starts --------------------------------------------------
const MAY = "Real Estate/2025/Working Files/WF 5_May";
const waitingArchive = (key: string, path: string, name: string, needBytes: number): Action => ({
  ...approved({ type: "archive", monthKey: key, params: { dropboxPath: path, destBase: "RealEstate-2025", destName: name, needBytes } }),
  id: `w-${key}`, status: "waiting_space", bytes: 4000,
});
/** March and May on Dropbox, neither on the archive, both waiting to be archived. */
function twoWaiting(marchNeeds: number): Action[] {
  oneArchivedMonth();
  rmSync(join(nas, OLD_COPY), { recursive: true, force: true });
  putOld(join(db, MAY, "b.mov"), 4000);
  // May first in the list, as the planner leaves it: the order must come from the months, not the list.
  return [waitingArchive("2025-05", MAY, "WF 5_May", 4000), waitingArchive("2025-03", OLD, "WF 3_Mar", marchNeeds)];
}
async function untilArchivesSettle(acts: Action[]): Promise<Action[]> {
  for (let i = 0; i < 200 && acts.some((a) => a.type === "archive" && a.status === "running"); i++) {
    await jobsLib.listJobsWithLive(0);
    acts = await tick(1);
  }
  return acts;
}
const byId = (acts: Action[], id: string) => acts.find((a) => a.id === id)!;

test("waiting archives: the oldest month that fits starts; one too big doesn't hold up the rest", { skip }, async () => {
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  save("autopilot/policy.json", { mode: "live" });
  // Both fit: March goes first.
  save("autopilot/actions.json", twoWaiting(5000));
  let acts = await tick(1);
  assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-05").status], ["running", "waiting_space"]);
  acts = await untilArchivesSettle(acts);
  assert.equal(byId(acts, "w-2025-03").status, "done", byId(acts, "w-2025-03").detail);
  save("autopilot/actions.json", []);

  // March needs more than there is: May starts anyway.
  save("autopilot/actions.json", twoWaiting(1e18));
  acts = await tick(1);
  assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-05").status], ["waiting_space", "running"]);
  assert.match(byId(acts, "w-2025-03").detail!, /Waiting for space/);
  await untilArchivesSettle(acts);

  // March needs more than there is, and the make-room rule has deleted a month for it: that room is
  // March's, so May waits behind it, and May's card says so.
  save("autopilot/policy.json", { mode: "live", autoPruneArchive: true });
  for (const status of ["done", "running"] as const) {
    const madeRoom: Action = { ...approved({ type: "qnap_prune", monthKey: "2024-01", params: { qnapPath: "RealEstate-2024/WF 1_Jan", forMonth: "2025-03" }, decidedBy: STANDING_RULE }), status, updatedAt: Date.now() };
    // "running" without an engine job is left alone by the executor, which is all this needs.
    save("autopilot/actions.json", [...twoWaiting(1e18), madeRoom]);
    acts = await tick(3);
    assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-05").status], ["waiting_space", "waiting_space"], status);
    assert.match(byId(acts, "w-2025-05").detail!, /Waiting behind/);
  }
  // Room made more than a month ago is no longer held.
  const longAgo: Action = { ...approved({ type: "qnap_prune", monthKey: "2024-01", params: { qnapPath: "RealEstate-2024/WF 1_Jan", forMonth: "2025-03" }, decidedBy: STANDING_RULE }), status: "done", updatedAt: Date.now() - 31 * 86400_000 };
  save("autopilot/actions.json", [...twoWaiting(1e18), longAgo]);
  acts = await tick(1);
  assert.equal(byId(acts, "w-2025-05").status, "running");
  await untilArchivesSettle(acts);
  save("autopilot/actions.json", [...twoWaiting(1e18), { ...longAgo, updatedAt: Date.now() }]);
  acts = await tick(2);
  assert.equal(byId(acts, "w-2025-05").status, "waiting_space");
  // The rule switched off: nothing is held any more, and May starts.
  save("autopilot/policy.json", { mode: "live" });
  acts = await tick(1);
  assert.equal(byId(acts, "w-2025-05").status, "running");
  await untilArchivesSettle(acts);
  save("autopilot/policy.json", { mode: "live", autoPruneArchive: true });
  // A deletion a person approved, or one made for some other month, reserves nothing.
  const other: Action = { ...approved({ type: "qnap_prune", monthKey: "2024-01", params: { qnapPath: "RealEstate-2024/WF 1_Jan", forMonth: "2025-04" }, decidedBy: STANDING_RULE }), status: "done", updatedAt: Date.now() };
  save("autopilot/actions.json", [...twoWaiting(1e18), other]);
  acts = await tick(1);
  assert.equal(byId(acts, "w-2025-05").status, "running");
  await untilArchivesSettle(acts);
  // A month someone is already copying by hand is left to them.
  const mine = state<unknown[]>("jobs.json");
  save("autopilot/actions.json", [twoWaiting(5000)[0]]);
  save("jobs.json", [...mine, openCopy("WF 5_May", "qnap:Storage/RealEstate-2025/WF 5_May")]);
  acts = await tick(2);
  assert.equal(byId(acts, "w-2025-05").status, "waiting_space");
  assert.match(byId(acts, "w-2025-05").detail!, /already open/);
  save("jobs.json", mine);
  // Dry run: nothing starts by itself.
  save("autopilot/policy.json", { mode: "dry-run" });
  save("autopilot/actions.json", twoWaiting(5000));
  acts = await tick(2);
  assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-05").status], ["waiting_space", "waiting_space"]);
});

test("a run tells the rules what was decided before: a month the owner said no to stays, and the summary says so", { skip }, async () => {
  oneArchivedMonth();
  const params = { dropboxPath: OLD, qnapPath: OLD_COPY };
  save("autopilot/actions.json", [{ ...approved({ type: "dropbox_cleanup", monthKey: "2025-03", params }), id: "no", status: "denied", decidedBy: "Sam", updatedAt: Date.now() }]);
  const acts = await planWith({ mode: "live", dropboxKeepFreeTB: SHORT });
  assert.deepEqual(removal(acts).filter((a) => a.id !== "no"), []);
  const run = state<{ summary: string }[]>("autopilot/runs.json")[0];
  assert.match(run.summary, /Needs a look: .*you said no to removing it/);
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

/** Start a run under one policy and change the policy while the run is reading. */
async function planSwitching(first: Record<string, unknown>, then: Record<string, unknown>): Promise<Action[]> {
  save("autopilot/policy.json", first);
  assert.equal(runLib.startRun("manual").started, true);
  for (let i = 0; i < 5000 && !runLib.currentRun().progress; i++) await sleep(1);
  save("autopilot/policy.json", then);
  for (let i = 0; i < 300 && runLib.currentRun().running; i++) await sleep(100);
  const run = state<{ mode: string; status: string }[]>("autopilot/runs.json")[0];
  assert.deepEqual([run.status, run.mode], ["done", first.mode], "the switch came after the run had read its settings");
  return state<Action[]>("autopilot/actions.json");
}

test("settings changed while a run is reading: a rule's OK needs the rule both when the plan was made and when it is recorded", { skip }, async () => {
  const on = { mode: "live", dropboxKeepFreeTB: SHORT };
  for (const [first, then, want] of [
    [on, on, "approved"],
    [on, { mode: "live", dropboxKeepFreeTB: 0 }, "awaiting_approval"], // rule switched off meanwhile
    [on, { mode: "dry-run", dropboxKeepFreeTB: SHORT }, "planned"], // back to dry run meanwhile
    [{ mode: "live", dropboxKeepFreeTB: 0 }, on, "awaiting_approval"], // rule switched on meanwhile: from the next run
    [{ mode: "dry-run", dropboxKeepFreeTB: SHORT }, on, "awaiting_approval"], // gone live meanwhile: from the next run
  ] as const) {
    oneArchivedMonth();
    const [a, ...more] = removal(await planSwitching(first, then));
    assert.ok(a && !more.length, JSON.stringify([first, then]));
    assert.equal(a.status, want, JSON.stringify([first, then]));
    assert.equal(a.decidedBy, want === "approved" ? "your standing rule" : undefined);
  }
  assert.ok(existsSync(join(db, OLD, "a/one.mov")));
});

test("a deletion waits while another one, or a transfer, is working on the same month", async () => {
  const { waitsFor } = await import("@/lib/autopilot/run");
  const a = approved({ type: "dropbox_cleanup", monthKey: "2025-03", params: { dropboxPath: OLD, qnapPath: OLD_COPY } });
  const prune = { ...approved({ type: "qnap_prune", monthKey: "2025-03", params: { qnapPath: OLD_COPY } }), status: "running" as const };
  const job = (dstFs: string, srcFs = "db:Other") => ({ srcFs, dstFs, destName: "WF 3_Mar" }) as unknown as import("@/lib/jobs").Job;
  assert.equal(waitsFor(a, [], [], "qnap:Storage"), null);
  assert.match(waitsFor(a, [prune], [], "qnap:Storage")!, /to finish first/);
  assert.equal(waitsFor(a, [{ ...prune, monthKey: "2025-04" }], [], "qnap:Storage"), null);
  assert.match(waitsFor(a, [], [job(`qnap:Storage/${OLD_COPY}`)], "qnap:Storage")!, /transfer of WF 3_Mar/);
  assert.equal(waitsFor(a, [], [job("qnap:Storage/RealEstate-2025/WF 4_Apr")], "qnap:Storage"), null);
});

test("the settings page can't set a rule to something that isn't a number or a yes/no", async () => {
  const { readPolicyInput } = await import("@/lib/autopilot/policy-input");
  for (const bad of [null, "", "1.5", true, -1, 1001, NaN, Infinity]) assert.equal(readPolicyInput({ dropboxKeepFreeTB: bad }).ok, false, String(bad));
  for (const bad of [null, "", "true", 1, 0]) assert.equal(readPolicyInput({ autoPruneArchive: bad }).ok, false, String(bad));
  assert.equal(readPolicyInput({ mode: "on" }).ok, false);
  assert.equal(readPolicyInput({ minKeepMonths: 5 }).ok, false, "the six-month promise is the floor");
  assert.deepEqual(readPolicyInput({ dropboxKeepFreeTB: 1.5, autoPruneArchive: true, mode: "live" }), { ok: true, next: { dropboxKeepFreeTB: 1.5, autoPruneArchive: true, mode: "live" } });
  // Not mentioned means not changed.
  assert.deepEqual(readPolicyInput({ weeklyHour: 3 }), { ok: true, next: { weeklyHour: 3 } });
  assert.deepEqual(readPolicyInput({ dropboxKeepFreeTB: 0, autoPruneArchive: false }), { ok: true, next: { dropboxKeepFreeTB: 0, autoPruneArchive: false } });
});

// ---- The make-room rule, end to end ------------------------------------------------
const DEVICE = { id: "qnap-bak", name: "QNAP", remote: "qnap", host: "", share: "Storage", basePath: "RealEstate-2026", reserveGiB: 1 };
/** March 2025 only on the archive, May 2025 only on Dropbox, and an archive with no room above its reserve. */
function fullArchive() {
  oneArchivedMonth();
  rmSync(join(db, OLD), { recursive: true, force: true });
  putOld(join(db, MAY, "b.mov"), 4000);
  save("devices.json", [{ ...DEVICE, reserveGiB: 1e9 }]);
}
const prunes = (l: Action[]) => l.filter((a) => a.type === "qnap_prune" && a.status !== "superseded");
const lastRun = () => state<{ summary: string; anomalies: unknown }[]>("autopilot/runs.json")[0];

test("make-room, end to end: the oldest month is deleted for the new one, and when that brings no room the rule stops and says so", { skip }, async () => {
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  try {
    fullArchive();
    // Rule off: the deletion is only asked for.
    assert.deepEqual(prunes(await planWith({ mode: "live" })).map((a) => a.status), ["awaiting_approval"]);
    assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")));
    // Rule on: March is deleted for May, and the record says for whom.
    fullArchive();
    let acts = await planWith({ mode: "live", autoPruneArchive: true });
    assert.equal(prunes(acts).length, 1);
    let p = prunes(acts)[0];
    assert.deepEqual([p.status, p.decidedBy, p.monthKey, p.params.forMonth], ["approved", STANDING_RULE, "2025-03", "2025-05"]);
    assert.deepEqual([p.params.roomBefore, p.params.thereBefore], [0, 0], "what May had when this was decided is on record");
    for (let i = 0; i < 60 && !["done", "failed"].includes(p.status); i++) p = prunes(await tick(1))[0];
    assert.equal(p.status, "done", p.detail);
    assert.ok(!existsSync(join(nas, OLD_COPY)), "March is gone from the archive");
    assert.ok(existsSync(join(db, MAY, "b.mov")), "May is untouched on Dropbox");
    // This archive never has room (its reserve is larger than the disk), so the deletion freed nothing
    // that May can use. A second old month must not follow it.
    putOld(join(nas, "RealEstate-2025/WF 2_Feb", "c.mov"), 6000);
    // Minutes after a deletion its space may still be on its way, so nothing follows yet, and nothing is wrong.
    acts = await planWith({ mode: "live", autoPruneArchive: true });
    assert.deepEqual(prunes(acts).map((a) => [a.monthKey, a.status]), [["2025-03", "done"]]);
    assert.doesNotMatch(lastRun().summary, /Needs a look/);
    // An hour later it should have shown up. It hasn't, so the rule stops deleting on its own:
    // February is proposed, and waits for a person.
    save("autopilot/actions.json", acts.map((a) => (a.type === "qnap_prune" ? { ...a, updatedAt: Date.now() - 3600_000 } : a)));
    for (let again = 0; again < 2; again++) {
      acts = await planWith({ mode: "live", autoPruneArchive: true });
      assert.deepEqual(prunes(acts).map((a) => [a.monthKey, a.status, a.decidedBy]), [["2025-02", "awaiting_approval", undefined], ["2025-03", "done", STANDING_RULE]]);
      assert.match(lastRun().summary, /Needs a look: .*deleted from the archive to make room for May 2025.*deletes no more for it on its own/);
      await tick(3);
      assert.ok(existsSync(join(nas, "RealEstate-2025/WF 2_Feb", "c.mov")));
    }
  } finally {
    save("devices.json", [DEVICE]);
  }
});

test("the make-room rule is locked: without the server's own switch it can't be saved, isn't read, and deletes nothing", { skip }, async () => {
  const { getPolicy, savePolicy, makeRoomRuleAvailable } = await import("@/lib/autopilot/store");
  const { readPolicyInput } = await import("@/lib/autopilot/policy-input");
  const was = process.env.FERRY_MAKE_ROOM_RULE;
  try {
    for (const v of [undefined, "", "1", "true", "ON", "off"]) {
      if (v === undefined) delete process.env.FERRY_MAKE_ROOM_RULE;
      else process.env.FERRY_MAKE_ROOM_RULE = v;
      assert.equal(makeRoomRuleAvailable(), false, String(v));
    }
    delete process.env.FERRY_MAKE_ROOM_RULE;
    // The settings page: a clear refusal, and everything else still saves.
    const no = readPolicyInput({ autoPruneArchive: true });
    assert.equal(no.ok, false);
    assert.match(no.ok ? "" : no.error, /isn't available yet/);
    assert.deepEqual(readPolicyInput({ dropboxKeepFreeTB: 1.5, autoPruneArchive: false }), { ok: true, next: { dropboxKeepFreeTB: 1.5, autoPruneArchive: false } });
    // The store: it can't be written, and a file that already says yes is read as no.
    assert.equal((await savePolicy({ autoPruneArchive: true })).autoPruneArchive, false);
    assert.equal(state<{ autoPruneArchive: boolean }>("autopilot/policy.json").autoPruneArchive, false);
    save("autopilot/policy.json", { mode: "live", autoPruneArchive: true, dropboxKeepFreeTB: 1.5 });
    const read = await getPolicy();
    assert.deepEqual([read.autoPruneArchive, read.dropboxKeepFreeTB, read.mode], [false, 1.5, "live"]);
    // A run: with yes in the file and Autopilot live, the deletion is still only asked for.
    fullArchive();
    const acts = await planWith({ mode: "live", autoPruneArchive: true });
    assert.deepEqual(prunes(acts).map((a) => [a.monthKey, a.status, a.decidedBy]), [["2025-03", "awaiting_approval", undefined]]);
    await tick(3);
    assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")), "March is still on the archive");
    // With the switch, the same file means yes again.
    process.env.FERRY_MAKE_ROOM_RULE = "on";
    assert.equal((await getPolicy()).autoPruneArchive, true);
  } finally {
    if (was === undefined) delete process.env.FERRY_MAKE_ROOM_RULE;
    else process.env.FERRY_MAKE_ROOM_RULE = was;
    save("devices.json", [DEVICE]);
  }
});

test("with the make-room rule on, the archive is read again: a copy changed since the last run is not deleted", { skip }, async () => {
  try {
    fullArchive();
    // A first run reads March's archive copy and remembers it.
    assert.equal(prunes(await planWith({ mode: "dry-run" })).length, 1);
    put(join(nas, OLD_COPY, "a/one.mov"), 5000); // same size, changed just now
    const acts = await planWith({ mode: "live", autoPruneArchive: true });
    assert.deepEqual(prunes(acts), [], JSON.stringify(lastRun()).slice(0, 800));
    assert.match(JSON.stringify(lastRun()), /archive copy was changed recently/);
    assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")));
  } finally {
    save("devices.json", [DEVICE]);
  }
});

test("what running copies still have to write is counted per device", async () => {
  const { spokenFor } = await import("@/lib/jobs");
  const job = (over: Record<string, unknown>) => ({ status: "running", deviceId: "qnap-bak", bytesTotal: 10, bytesDone: 4, ...over }) as unknown as import("@/lib/jobs").Job;
  assert.equal(spokenFor([], "qnap-bak"), 0);
  assert.equal(spokenFor([job({}), job({ bytesTotal: 100, bytesDone: 0 })], "qnap-bak"), 106);
  assert.equal(spokenFor([job({ status: "done" }), job({ deviceId: "other" })], "qnap-bak"), 0);
});

test("the make-room rule deletes nothing while a copy to the archive is still running", { skip }, async () => {
  const mine = state<unknown[]>("jobs.json");
  try {
    let acts: Action[] = [];
    // Running, waiting for a free slot, or waiting to try again after an error: all still to come.
    for (const state of [{ status: "running" }, { status: "queued" }, { status: "error", retryAt: Date.now() + 3600_000 }]) {
      fullArchive();
      save("jobs.json", [...mine, { ...openCopy("WF 9_Sept", "qnap:Storage/RealEstate-2026/WF 9_Sept"), ...state }]);
      acts = await planWith({ mode: "live", autoPruneArchive: true });
      assert.deepEqual(prunes(acts), [], JSON.stringify([state, lastRun()]).slice(0, 600));
      assert.match(lastRun().summary, /Needs a look: .*copies to it are still running \(WF 9_Sept\)/);
      assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")));
    }
    // A copy that ended (stopped, or failed for good) is not.
    fullArchive();
    save("jobs.json", [...mine, { ...openCopy("WF 9_Sept", "qnap:Storage/RealEstate-2026/WF 9_Sept"), status: "stopped" }]);
    assert.equal(prunes(await planWith({ mode: "live", autoPruneArchive: true })).length, 1);
    fullArchive();
    // The copy has finished: now the rule makes the room.
    save("jobs.json", mine);
    acts = await planWith({ mode: "live", autoPruneArchive: true });
    assert.deepEqual(prunes(acts).map((a) => [a.monthKey, a.status]), [["2025-03", "approved"]]);
    save("autopilot/actions.json", []);
  } finally {
    save("jobs.json", mine);
    save("devices.json", [DEVICE]);
  }
});

test("a waiting copy with nothing left to do is closed by the next run, and stops holding up the months behind it", { skip }, async () => {
  const { STANDING_RULE } = await import("@/lib/autopilot/store");
  for (const policy of [{ mode: "live", autoPruneArchive: true }, { mode: "live" }]) {
    // March is complete on both sides (someone finished it by hand), but its old record still waits for
    // an impossible amount, and the rule once deleted a month for it. May waits behind it.
    oneArchivedMonth();
    putOld(join(db, MAY, "b.mov"), 4000);
    const madeRoom: Action = { ...approved({ type: "qnap_prune", monthKey: "2024-01", params: { qnapPath: "RealEstate-2024/WF 1_Jan", forMonth: "2025-03", roomBefore: 0, thereBefore: 0 }, decidedBy: STANDING_RULE }), status: "done", updatedAt: Date.now() - 86400_000 };
    save("autopilot/actions.json", [waitingArchive("2025-05", MAY, "WF 5_May", 4000), waitingArchive("2025-03", OLD, "WF 3_Mar", 1e18), madeRoom]);
    let acts = await planWith(policy);
    assert.equal(byId(acts, "w-2025-03").status, "superseded", JSON.stringify(policy));
    assert.match(byId(acts, "w-2025-03").detail!, /complete on the archive already/);
    acts = await tick(1);
    assert.equal(byId(acts, "w-2025-05").status, "running", JSON.stringify(policy));
    await untilArchivesSettle(acts);
  }
  // A month that has left Dropbox altogether: the same.
  oneArchivedMonth();
  rmSync(join(db, OLD), { recursive: true, force: true });
  putOld(join(db, MAY, "b.mov"), 4000);
  save("autopilot/actions.json", [waitingArchive("2025-03", OLD, "WF 3_Mar", 1e18)]);
  let acts = await planWith({ mode: "live" });
  assert.match(byId(acts, "w-2025-03").detail!, /no longer on Dropbox/);
  // One that is partly there is brought down to what is still missing, and then it fits.
  oneArchivedMonth();
  putOld(join(db, OLD, "a/two.mov"), 3000); // March now has a second file that the archive lacks
  save("autopilot/actions.json", [waitingArchive("2025-03", OLD, "WF 3_Mar", 1e18)]);
  acts = await planWith({ mode: "live" });
  assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-03").params.needBytes], ["waiting_space", 3000]);
  // And one that remembers too little (it stopped at the space limit, then files arrived) is brought up.
  save("autopilot/actions.json", [waitingArchive("2025-03", OLD, "WF 3_Mar", 0)]);
  acts = await planWith({ mode: "dry-run" });
  assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-03").params.needBytes], ["waiting_space", 3000]);
  save("autopilot/policy.json", { mode: "live" });
  acts = await tick(1);
  assert.equal(byId(acts, "w-2025-03").status, "running");
  acts = await untilArchivesSettle(acts);
  assert.equal(byId(acts, "w-2025-03").status, "done", byId(acts, "w-2025-03").detail);
  // Nearly all there is not all there: 200 files match and one small one is missing. The month counts
  // as archived for other purposes, but its waiting copy still has work and stays.
  oneArchivedMonth();
  for (let i = 0; i < 200; i++) {
    putOld(join(db, OLD, `many/${i}.jpg`), 100);
    putOld(join(nas, OLD_COPY, `many/${i}.jpg`), 100);
  }
  putOld(join(db, OLD, "late.jpg"), 50);
  save("autopilot/actions.json", [waitingArchive("2025-03", OLD, "WF 3_Mar", 1e18)]);
  acts = await planWith({ mode: "dry-run" });
  assert.deepEqual([byId(acts, "w-2025-03").status, byId(acts, "w-2025-03").params.needBytes], ["waiting_space", 50]);
  // Two folders for one month on Dropbox: people sort that out; nothing is closed meanwhile.
  oneArchivedMonth();
  putOld(join(db, `${OLD} old`, "a/one.mov"), 5000);
  save("autopilot/actions.json", [waitingArchive("2025-03", OLD, "WF 3_Mar", 1e18)]);
  acts = await planWith({ mode: "dry-run" });
  assert.equal(byId(acts, "w-2025-03").status, "waiting_space", JSON.stringify(lastRun().anomalies).slice(0, 300));
  // On a run that couldn't read everything, nothing is closed.
  oneArchivedMonth();
  put(join(nas, "@Recycle"), 1);
  save("autopilot/actions.json", [waitingArchive("2025-03", OLD, "WF 3_Mar", 1e18)]);
  acts = await planWith({ mode: "live" });
  assert.equal(byId(acts, "w-2025-03").status, "waiting_space");
  rmSync(join(nas, "@Recycle"), { force: true });
  save("autopilot/actions.json", []);
});

test("with the make-room rule on, a new month's archive copy is read again too: one finished by hand costs no old month", { skip }, async () => {
  const SEP = "Real Estate/2026/Working Files/WF 9_Sept";
  try {
    // September 2026 is half on the archive; March 2025 is an old month only on the archive; no room.
    oneArchivedMonth();
    rmSync(join(db, OLD), { recursive: true, force: true });
    putOld(join(db, SEP, "b.mov"), 4000);
    putOld(join(db, SEP, "c.mov"), 3000);
    putOld(join(nas, "RealEstate-2026/WF 9_Sept", "b.mov"), 4000);
    save("devices.json", [{ ...DEVICE, reserveGiB: 1e9 }]);
    // A first run reads September's archive copy (4000 of 7000) and remembers it.
    assert.equal(prunes(await planWith({ mode: "dry-run" })).length, 1);
    // Someone finishes the copy by hand.
    putOld(join(nas, "RealEstate-2026/WF 9_Sept", "c.mov"), 3000);
    const acts = await planWith({ mode: "live", autoPruneArchive: true });
    assert.deepEqual(prunes(acts), [], JSON.stringify(lastRun()).slice(0, 600));
    assert.ok(existsSync(join(nas, OLD_COPY, "a/one.mov")));
  } finally {
    save("devices.json", [DEVICE]);
    rmSync(join(db, SEP), { recursive: true, force: true });
    rmSync(join(nas, "RealEstate-2026/WF 9_Sept"), { recursive: true, force: true });
    save("autopilot/actions.json", []);
  }
});

test("a custom layout is found, archived to, and deleted from its own recycle bin", { skip }, async () => {
  const { takeSnapshot, recycleMonthsNow } = await import("@/lib/autopilot/inventory");
  const custom = { FERRY_DROPBOX_MONTHS: "Shoots/{year}", FERRY_ARCHIVE_YEAR: "Old/Y{year}", FERRY_MONTH_FOLDER: "{n} - ", FERRY_RECYCLE_BIN: "#recycle" };
  Object.assign(process.env, custom);
  try {
    put(join(db, "Shoots/2024/3 - Mar/a.mov"), 10);
    put(join(db, "Shoots/2024/Notes/b.txt"), 10);
    const early = await takeSnapshot("qnap-bak");
    assert.deepEqual(early.dropbox.months.map((m) => [m.key, m.path]), [["2024-03", "Shoots/2024/3 - Mar"]]);
    assert.match(early.errors.join(), /no "Old" folder yet/);

    put(join(nas, "Old/Y2024/3 - Mar/a.mov"), 10);
    put(join(nas, "#recycle/Old/Y2024/3 - Mar/a.mov"), 10);
    const snap = await takeSnapshot("qnap-bak");
    assert.deepEqual([snap.errors, snap.archive.months.map((m) => m.path)], [[], ["Old/Y2024/3 - Mar"]]);
    assert.deepEqual((await recycleMonthsNow("qnap:Storage")).map((m) => m.path), ["#recycle/Old/Y2024/3 - Mar"]);

    const [done] = await settle(approved({ type: "qnap_prune", monthKey: "2024-03", params: { qnapPath: "Old/Y2024/3 - Mar" } }));
    assert.equal(done.status, "done", done.detail);
    assert.ok(!existsSync(join(nas, "Old/Y2024/3 - Mar")) && !existsSync(join(nas, "#recycle/Old/Y2024/3 - Mar")));
    assert.ok(existsSync(join(db, "Shoots/2024/3 - Mar/a.mov")));
  } finally {
    for (const k of Object.keys(custom)) delete process.env[k];
  }
});

test("the archive device can't change while an action is open", { skip }, async () => {
  const { changePolicy } = runLib;
  save("devices.json", [DEVICE, { ...DEVICE, id: "other", name: "Other" }]);
  save("autopilot/actions.json", [{ ...approved({ type: "qnap_prune", monthKey: "2024-03", params: { qnapPath: "x" } }), status: "awaiting_approval" }]);
  await assert.rejects(changePolicy({ archiveDeviceId: "other" }), /still open/);
  await assert.rejects(changePolicy({ archiveDeviceId: "nope" }), /no such device/);
  save("autopilot/actions.json", []);
  assert.equal((await changePolicy({ archiveDeviceId: "other" })).archiveDeviceId, "other");
  assert.equal((await changePolicy({ archiveDeviceId: "qnap-bak" })).archiveDeviceId, "qnap-bak");
});

test("a device in use can't be removed: not the archive device, nor one with open transfers", { skip }, async () => {
  const { DeviceInUse, listDevices, removeDevice } = await import("@/lib/devices");
  const refused = (why: RegExp) => (e: unknown) => e instanceof DeviceInUse && why.test(e.message);
  const ids = async () => (await listDevices()).map((d) => d.id);
  const jobsBefore = state<Job[]>("jobs.json");
  const other = { ...DEVICE, id: "other", name: "Other" };
  put(join(nas, "RealEstate-2026/keep/a.mov"), 10);
  try {
    save("devices.json", [DEVICE, other]);
    save("jobs.json", []);

    await assert.rejects(removeDevice("qnap-bak"), refused(/QNAP is Autopilot's archive device/));

    const job = { id: "j", jobid: 0, source: "x", deviceId: "other", deviceName: "Other", destName: "WF 9_Sep", srcFs: "db:x", dstFs: "qnap:Storage/x", startedAt: 1 };
    for (const open of [{ status: "running" }, { status: "queued" }, { status: "unknown", retryAt: Date.now() + 3600_000 }]) {
      save("jobs.json", [{ ...job, ...open }]);
      await assert.rejects(removeDevice("other"), refused(/WF 9_Sep to Other is still running or waiting/), open.status);
    }
    assert.deepEqual(await ids(), ["qnap-bak", "other"], "a refusal changes nothing");

    // A transfer asked for at the same moment: whichever comes first, none is left without its device.
    save("jobs.json", []);
    put(join(db, WF, "WF 9_Sep/a.mov"), 10);
    const [started, removed] = await Promise.all([jobsLib.startJob(`${WF}/WF 9_Sep`, "other").catch(() => null), removeDevice("other").catch(() => false)]);
    assert.equal(removed, !started);
    if (started) await until(started.id, (j) => j.status === "done" && j.verify?.status === "passed");
    save("devices.json", [DEVICE, other]);

    // An ended transfer is history, not a reason to refuse.
    save("jobs.json", [{ ...job, status: "done" }]);
    assert.equal(await removeDevice("other"), true);
    assert.deepEqual(await ids(), ["qnap-bak"]);
    assert.equal(await removeDevice("other"), false);
    assert.ok(existsSync(join(nas, "RealEstate-2026/keep/a.mov")), "no files are deleted");
  } finally {
    save("devices.json", [DEVICE]);
    save("jobs.json", jobsBefore);
  }
});

test("an approved action never runs on another Dropbox or archive than it was planned for", { skip }, async () => {
  const path = "RealEstate-2024/WF 3_Mar";
  put(join(nas, path, "a.mov"), 10);
  put(join(nas, "@Recycle", path, "a.mov"), 10);
  const elsewhere = [
    { ...PLACE, archive: "other  other:Storage" }, // another device chosen
    { ...PLACE, archive: "qnap-bak 10.0.0.9 qnap:Storage" }, // same name, another NAS
    { ...PLACE, dropbox: "db2:" },
    undefined, // from before this was recorded
  ];
  for (const on of elsewhere) {
    for (const extra of [{}, { status: "running", phase: "purge", rcJobId: 1, rcGroup: "x" }] as Partial<Action>[]) {
      const done = await settle(
        approved({ type: "qnap_prune", monthKey: "2024-03", params: { qnapPath: path }, on, ...extra }),
        approved({ type: "recycle_clear", monthKey: "2024-03", params: { qnapPath: `@Recycle/${path}` }, on, ...extra }),
      );
      for (const a of done) assert.match(a.detail!, /isn't the one this was planned for/);
    }
  }
  assert.ok(existsSync(join(nas, path, "a.mov")) && existsSync(join(nas, "@Recycle", path, "a.mov")));

  // A request records the device it looked at, and still works there.
  save("autopilot/actions.json", []);
  const asked = await runLib.requestRecycleClear(`@Recycle/${path}`, "asked");
  assert.deepEqual(asked.on, PLACE);
  const [ok] = await settle({ ...asked, status: "approved" });
  assert.equal(ok.status, "done", ok.detail);
  assert.ok(!existsSync(join(nas, "@Recycle", path)) && existsSync(join(nas, path, "a.mov")));
});

test("a new day or hour, chosen at any time of the week, holds from the next one on; no runs on days nobody chose", async () => {
  const { isDue } = await import("@/lib/autopilot/scheduler");
  const { DEFAULT_POLICY } = await import("@/lib/autopilot/store");
  const HOUR = 3600_000;
  const sunday = Date.UTC(2026, 0, 4, 22); // the last run under the old schedule
  for (let weeklyDay = 0; weeklyDay < 7; weeklyDay++) {
    for (const weeklyHour of [0, 9, 23]) {
      for (let after = 0; after < 7 * 24; after += 7) {
        const scheduleSetAt = sunday + after * HOUR + HOUR / 4;
        const policy = { ...DEFAULT_POLICY, timeZone: "UTC", weeklyDay, weeklyHour, scheduleSetAt };
        const runs: Date[] = [];
        let last = sunday;
        // Three weeks, looking once an hour as a stand-in for every 20 seconds.
        for (let t = sunday + after * HOUR + HOUR / 2; t < scheduleSetAt + 21 * 24 * HOUR; t += HOUR) {
          if (isDue(policy, last, new Date(t))) runs.push(new Date((last = t)));
        }
        const at = `day ${weeklyDay}, ${weeklyHour}:00, chosen ${after} hours after a run`;
        assert.ok(runs.length >= 2, `${at}: ran ${runs.length} times`);
        for (const r of runs) assert.deepEqual([r.getUTCDay(), r.getUTCHours()], [weeklyDay, weeklyHour], `${at}: ran ${r.toISOString()}`);
      }
    }
  }
  // A run that was really missed is still caught up, on whatever day it is noticed.
  const missed = { ...DEFAULT_POLICY, timeZone: "UTC", weeklyDay: 0, weeklyHour: 22, scheduleSetAt: sunday - HOUR };
  assert.equal(isDue(missed, sunday, new Date(sunday + 9 * 24 * HOUR)), true);
});

test("clock changes: one run a week, in the next hour when the chosen one is skipped", async () => {
  const { isDue } = await import("@/lib/autopilot/scheduler");
  const { DEFAULT_POLICY } = await import("@/lib/autopilot/store");
  const MINUTE = 60_000;
  const WEEK = 7 * 24 * 60 * MINUTE;
  const cases: [string, string, number, number, string][] = [
    // zone, the day before the change, day, hour, when that week's run starts
    ["America/New_York", "2026-03-07T12:00Z", 0, 1, "2026-03-08T06:00Z"], // the hour before the jump
    ["America/New_York", "2026-03-07T12:00Z", 0, 2, "2026-03-08T07:00Z"], // skipped: 3:00 instead
    ["America/New_York", "2026-03-07T12:00Z", 0, 3, "2026-03-08T07:00Z"],
    ["America/New_York", "2026-10-31T12:00Z", 0, 1, "2026-11-01T05:00Z"], // happens twice: the first
    ["America/New_York", "2026-10-31T12:00Z", 0, 2, "2026-11-01T07:00Z"],
    ["America/Havana", "2026-03-07T12:00Z", 0, 0, "2026-03-08T05:00Z"], // midnight skipped
    ["Antarctica/Troll", "2026-10-24T12:00Z", 3, 22, "2026-10-28T22:00Z"], // back two hours on the Sunday before
    ["UTC", "2026-03-07T12:00Z", 0, 2, "2026-03-08T02:00Z"],
  ];
  for (const [timeZone, from, weeklyDay, weeklyHour, expected] of cases) {
    const policy = { ...DEFAULT_POLICY, timeZone, weeklyDay, weeklyHour, scheduleSetAt: 0 };
    const start = Date.parse(from);
    const runs: number[] = [];
    let last = Date.parse(expected) - WEEK;
    for (let t = start; t < start + 3 * WEEK; t += 5 * MINUTE) {
      if (isDue(policy, last, new Date(t))) runs.push((last = t));
    }
    const at = `${timeZone}, ${weeklyHour}:00: ${runs.map((r) => new Date(r).toISOString())}`;
    assert.equal(runs[0], Date.parse(expected), at);
    assert.equal(runs.length, 3, at);
    // Back at the chosen hour the week after.
    const hour = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" });
    for (const r of runs.slice(1)) assert.equal(Number(hour.format(r)), weeklyHour, at);
  }
});

test("only a real change of day or hour counts as a new schedule", { skip }, async () => {
  const { DEFAULT_POLICY } = await import("@/lib/autopilot/store");
  save("autopilot/policy.json", { ...DEFAULT_POLICY, scheduleSetAt: 5 });
  // The page sends both with every save, changed or not.
  assert.equal((await runLib.changePolicy({ weeklyDay: 0, weeklyHour: 22, targetKeepMonths: 13 })).scheduleSetAt, 5);
  assert.ok((await runLib.changePolicy({ weeklyDay: 3 })).scheduleSetAt > 5);
});

/** Runs `fn` with the engine's remotes kept in a map; `check` answers the write check. */
async function withFakeRemotes(remotes: Map<string, string>, check: (fs: string) => Promise<void>, fn: () => Promise<void>) {
  const { rc } = await import("@/lib/rcd");
  const real = { ...rc };
  Object.assign(rc, {
    listRemotes: async () => ({ remotes: [...remotes.keys()] }),
    configCreate: async (name: string, _type: string, p: Record<string, string>) => void remotes.set(name, p.pass),
    configDelete: async (name: string) => void remotes.delete(name),
    mkdir: check,
    rmdir: async () => {},
  });
  const before = state("devices.json");
  try {
    await fn();
  } finally {
    Object.assign(rc, real);
    save("devices.json", before);
  }
}
const NEW = { name: "Office NAS", host: "192.0.2.20", share: "Storage", username: "u", password: "new" };

test("adding a device never overwrites or deletes a connection it didn't make", { skip }, async () => {
  const { addDevice } = await import("@/lib/devices");
  const remotes = new Map([["office-nas", "old"]]); // left by a device that was removed
  let works = false;
  const check = async () => {
    if (!works) throw new Error("access denied");
  };
  await withFakeRemotes(remotes, check, async () => {
    save("devices.json", [DEVICE]);
    await assert.rejects(addDevice(NEW), /Could not write to/);
    assert.deepEqual([...remotes], [["office-nas", "old"]], "a wrong password cleans up only what it made");
    works = true;
    assert.equal((await addDevice(NEW)).remote, "office-nas-2");
    assert.equal(remotes.get("office-nas"), "old");
  });
});

test("devices added and removed at the same time: none comes back, none is lost", { skip }, async () => {
  const { addDevice, listDevices, removeDevice } = await import("@/lib/devices");
  const remotes = new Map<string, string>();
  let open = () => {};
  const gate = new Promise<void>((r) => (open = r));
  let checking = 0;
  const check = async () => {
    checking++;
    await gate;
  };
  await withFakeRemotes(remotes, check, async () => {
    save("devices.json", [DEVICE, { ...DEVICE, id: "spare", name: "Spare" }]);
    const adding = [addDevice(NEW), addDevice(NEW)];
    while (checking < 2) await sleep(5);
    assert.equal(await removeDevice("spare"), true, "removing doesn't wait for a slow check");
    open();
    const added = await Promise.all(adding);
    assert.equal(new Set(added.map((d) => d.remote)).size, 2, "each has its own connection");
    assert.deepEqual((await listDevices()).map((d) => d.id).sort(), ["office-nas", "office-nas-2", "qnap-bak"]);
  });
});
