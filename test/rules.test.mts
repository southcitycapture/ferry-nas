import { test } from "node:test";
import assert from "node:assert/strict";
import { progressOf } from "@/lib/progress";
import { isClaudeBlip, isTransient, nextRetry, throughBlips, MAX_AUTO_TRIES } from "@/lib/retry";
import { assertSafeRemote, readCheck } from "@/lib/rcd";
import { overlaps, refuseDelete } from "@/lib/autopilot/guards";
import { buildCandidates, enforce, fallbackPlan, standingRules, MAX_RULE_PRUNES_PER_RUN, type Plan } from "@/lib/autopilot/rules";
import { canReuseDropboxScan, type MonthFolder, type Snapshot } from "@/lib/autopilot/inventory";
import { DEFAULT_POLICY, STANDING_RULE, standingRuleOn, type Action } from "@/lib/autopilot/store";
import { monthKey, monthLabel } from "@/lib/autopilot/months";
import { plainAnswer } from "@/lib/approval";

const TB = 1e12;
const NOW = new Date(2026, 11, 21);
process.env.FERRY_MAKE_ROOM_RULE = "on"; // the make-room rule is locked without this

test("a partial listing is never shown as the total", () => {
  const p = progressOf({ status: "running", bytesDone: 100, bytesTotal: 848 }, { speed: 10 });
  assert.deepEqual([p.total, p.percent, p.etaSeconds, p.listedSoFar], [null, null, null, 848]);
});

test("progress counts earlier attempts against the real size", () => {
  const p = progressOf({ status: "running", bytesDone: 100, sourceBytes: 1000, alreadyThere: 400 }, { speed: 10 });
  assert.deepEqual([p.copied, p.total, p.percent, p.etaSeconds], [500, 1000, 50, 50]);
  assert.equal(progressOf({ status: "done", sourceBytes: 1000 }).percent, 100);
});

test("retries: back off, stop, and start over after real progress", () => {
  let tries = 0;
  const delays: number[] = [];
  for (let r = nextRetry({ status: "unknown" }); r; r = nextRetry({ status: "unknown", autoTries: tries })) {
    tries = r.tries;
    delays.push(r.delayMs);
  }
  assert.equal(delays.length, MAX_AUTO_TRIES);
  assert.deepEqual(delays, [...delays].sort((a, b) => a - b));
  assert.equal(nextRetry({ status: "unknown", autoTries: MAX_AUTO_TRIES, bytesDone: 5e9 })?.tries, 1);
  const err = "read tcp: i/o timeout";
  assert.equal(nextRetry({ status: "error", error: err, autoTries: MAX_AUTO_TRIES, bytesDone: 5e9 }), null);
  for (const status of ["stopped", "paused_space", "done"]) assert.equal(nextRetry({ status, error: err }), null);
});

test("which errors are worth retrying", () => {
  for (const e of ["couldn't connect SMB: dial tcp: i/o timeout", "unexpected EOF", "HTTP 503", "connection reset by peer", "path/not_found/.."])
    assert.equal(isTransient(e), true, e);
  for (const e of ["context canceled", "max transfer limit reached", "no space left on device", "directory not found", "access denied", "invalid_grant", "", "odd"])
    assert.equal(isTransient(e), false, e);
});

test("Claude is asked again after a network blip, never after a usage limit", async () => {
  const blip = "Claude Code: API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)";
  for (const e of [blip, "API Error: 529 overloaded_error", "connect ECONNREFUSED 1.2.3.4:443", "API Error: 503"]) assert.equal(isClaudeBlip(e), true, e);
  for (const e of ["Claude usage limit reached", "API Error: 401 authentication_error", "Invalid bearer token", "Claude Code returned no plan", "Claude Code didn't answer within 600s", "429 rate limit"])
    assert.equal(isClaudeBlip(e), false, e);

  const attempt = async (errors: string[]) => {
    let asked = 0;
    const waited: string[] = [];
    const ask = async () => {
      const e = errors[asked++];
      if (e) throw new Error(e);
      return "plan";
    };
    const got = await throughBlips(ask, (w) => waited.push(w), [1, 1]).catch((e: Error) => e.message);
    return [got, asked, waited.length];
  };
  assert.deepEqual(await attempt([]), ["plan", 1, 0]);
  assert.deepEqual(await attempt([blip, blip]), ["plan", 3, 2]);
  assert.deepEqual(await attempt([blip, blip, blip, blip]), [blip, 3, 2], "then the built-in rules plan");
  assert.deepEqual(await attempt(["usage limit reached"]), ["usage limit reached", 1, 0]);
});

test("a check passes only on an explicit clean result", () => {
  const job = (output: Record<string, unknown>, ok = true) => readCheck({ state: "finished", ok, error: "", output });
  assert.equal(job({ success: true, missingOnDst: [], differ: [], error: [] }).ok, true);
  const bad = job({ success: false, status: "2 differences found", missingOnDst: ["a"], differ: ["b"] });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /1 missing from the copy \(a\); 1 different size \(b\)/);
  assert.equal(job({}).ok, false);
  assert.equal(job({ success: true, missingOnDst: ["a"] }).ok, false);
  assert.equal(job({ success: true }, false).ok, false);
});

test("deletes refuse empty, climbing and misplaced paths", () => {
  for (const p of ["", " ", "a//b", "../x", "a/..", "/a"]) assert.throws(() => assertSafeRemote(p), p);
  const no = (type: Action["type"], key: string, params: Action["params"]) => refuseDelete({ type, monthKey: key, params }, NOW);
  const db = "Real Estate/2026/Working Files/WF 7_Jul";
  const ar = "RealEstate-2026/WF 7_Jul";
  assert.equal(no("dropbox_cleanup", "2026-07", { dropboxPath: db, qnapPath: ar }), null);
  assert.ok(no("dropbox_cleanup", "2026-07", { dropboxPath: db, qnapPath: "RealEstate-2026/WF 6_Jun" }), "other month's archive");
  assert.ok(no("dropbox_cleanup", "2026-06", { dropboxPath: db, qnapPath: ar }), "other month");
  assert.ok(no("dropbox_cleanup", "2026-07", { dropboxPath: "Real Estate/2026/Working Files", qnapPath: ar }));
  assert.ok(no("dropbox_cleanup", "2026-12", { dropboxPath: "Real Estate/2026/Working Files/WF 12_Dec", qnapPath: "RealEstate-2026/WF 12_Dec" }));
  assert.equal(no("qnap_prune", "2026-05", { qnapPath: "RealEstate-2026/WF 5_May" }), null);
  assert.ok(no("qnap_prune", "2026-07", { qnapPath: ar }), "inside the 6-month promise");
  assert.equal(no("qnap_prune", "2025-06", { qnapPath: "RealEstate-2025/2025/Working FIles/WF 6_June" }), null);
  assert.ok(no("qnap_prune", "2025-06", { qnapPath: "RealEstate-2025" }));
  assert.ok(no("recycle_clear", "2025-06", { qnapPath: "RealEstate-2025/WF 6_June" }), "not in the bin");
  assert.equal(no("recycle_clear", "2025-06", { qnapPath: "@Recycle/RealEstate-2025/WF 6_June" }), null);
  assert.ok(overlaps("qnap:S/A/WF 7_Jul", "qnap:s/a"));
  assert.ok(!overlaps("qnap:S/A/WF 1_Jan", "qnap:S/A/WF 1_Jan old"));
});

function month(year: number, m: number, path: string, bytes: number, count = 100): MonthFolder {
  const ref = { year, month: m };
  const stats = { bytes, count, cacheBytes: 0, cacheCount: 0, byKind: {}, newestModTime: "2026-01-01T00:00:00Z" };
  return { ...ref, key: monthKey(ref), label: monthLabel(ref), name: path.split("/").pop()!, path, stats };
}
function snap(dropbox: MonthFolder[], archive: MonthFolder[], free: number | undefined = 10 * TB): Snapshot {
  const device = { id: "q", name: "QNAP", remote: "qnap", host: "", share: "Storage", basePath: "", reserveGiB: 500 };
  return {
    takenAt: 0, device, archiveFs: "qnap:Storage", errors: [], recycle: { months: [] },
    dropbox: { space: {}, months: dropbox, otherYears: [] }, archive: { space: { free }, months: archive },
  };
}
const build = (s: Snapshot, actions: Action[] = []) => buildCandidates(s, DEFAULT_POLICY, actions, NOW);
const acted = (over: Partial<Action>): Action => ({
  id: "1", runId: "r", type: "dropbox_cleanup", monthKey: "2026-07", label: "", status: "failed", reason: "", bytes: 1, params: {}, createdAt: 0, updatedAt: 1, ...over,
});

test("a month whose check failed is copied again, not offered for removal", () => {
  const s = snap([month(2026, 7, "d/WF 7_Jul", TB)], [month(2026, 7, "RealEstate-2026/x/WF 7_July", TB)]);
  assert.equal(build(s).dropboxCleanup.length, 1);
  const c = build(s, [acted({ phase: "verify" })]);
  assert.deepEqual([c.dropboxCleanup.length, c.archive.length], [0, 1]);
  assert.deepEqual([c.archive[0].destBase, c.archive[0].name], ["RealEstate-2026/x", "WF 7_July"], "finished in place");
  assert.equal(build(s, [acted({ phase: "purge" })]).dropboxCleanup.length, 1);
  assert.equal(build(s, [acted({ phase: "verify" }), acted({ type: "archive", status: "done", updatedAt: 2 })]).dropboxCleanup.length, 1);
});

test("no removals for a month with two folders, or when free space is unknown", () => {
  const two = build(snap([month(2026, 3, "d/WF 3_Mar", TB), month(2026, 3, "d/WF 3_Mar old", 1)], [month(2026, 3, "RealEstate-2026/WF 3_Mar", TB)]));
  assert.deepEqual([two.dropboxCleanup.length, two.archivePrune.length], [0, 0]);
  assert.ok(two.notes.some((n) => n.includes("2 folders")));
  const s = snap([month(2026, 7, "d/WF 7_Jul", TB)], [month(2025, 1, "RealEstate-2025/WF 1_Jan", TB)]);
  s.archive.space = {};
  assert.deepEqual(fallbackPlan(build(s), "").archivePrune, []);
});

test("the plan can't remove a month from both places", () => {
  const c = build(snap([month(2026, 3, "d/WF 3_Mar", TB)], [month(2026, 3, "RealEstate-2026/WF 3_Mar", TB)]));
  const none: Plan = { archive: [], hold: [], dropboxCleanup: [], archivePrune: [], cacheClear: [], recycleClear: [], anomalies: [], forecast: "", summary: "" };
  const both = { ...none, dropboxCleanup: [{ candidateId: "dropbox_cleanup:2026-03", reason: "" }], archivePrune: [{ candidateId: "qnap_prune:2026-03", reason: "" }] };
  const { plan, rejected } = enforce(both, c);
  assert.deepEqual([plan.dropboxCleanup.length, plan.archivePrune.length, rejected.length], [1, 0, 1]);
});

test("a Dropbox scan is reused only where it can't change a decision", () => {
  const now = NOW.getTime();
  const DAY = 86400_000;
  const db = month(2026, 5, "d/WF 5_May", TB);
  const ar = month(2026, 5, "RealEstate-2026/WF 5_May", TB);
  const hit = { stats: db.stats!, at: now - 7 * DAY };
  assert.equal(canReuseDropboxScan(db, hit, ar, false, NOW), true);
  assert.equal(canReuseDropboxScan(db, hit, undefined, false, NOW), false, "not archived");
  assert.equal(canReuseDropboxScan(db, hit, ar, true, NOW), false, "failed its check");
  assert.equal(canReuseDropboxScan(db, { ...hit, at: now - 40 * DAY }, ar, false, NOW), false, "too old");
  const nov = month(2026, 11, "d/WF 11_Nov", TB);
  assert.equal(canReuseDropboxScan(nov, hit, ar, false, NOW), false, "recent month");
});

test("approval by chat needs a plain yes, and a no wins", () => {
  for (const t of ["yes", "Yep go ahead", "approve", "ok do it"]) assert.equal(plainAnswer(t), "approve", t);
  for (const t of ["no", "don't delete it", "not now", "hold off, ok?", "yes to June but not July"]) assert.equal(plainAnswer(t), "deny", t);
  for (const t of ["what is that?", "how big"]) assert.equal(plainAnswer(t), null, t);
});

const EMPTY: Plan = { archive: [], hold: [], dropboxCleanup: [], archivePrune: [], cacheClear: [], recycleClear: [], anomalies: [], forecast: "", summary: "" };
const ids = (l: { candidateId: string }[]) => l.map((x) => x.candidateId);
const TiB = 1024 ** 4; // the rule's TB, as Ferry and Dropbox display it
const KEEP = { dropboxKeepFreeTB: 1.5, autoPruneArchive: false };
const ROOM = { dropboxKeepFreeTB: 0, autoPruneArchive: true };
const dbx = (free: number | undefined, total: number | undefined = 24 * TiB) => ({ dropboxSpace: { free, total }, now: NOW.getTime() });

test("keep-free rule: Dropbox loses its oldest archived months only when it is short, and only as many as it takes", () => {
  // Deliberately not in age order. Three months are on both sides, October is not archived.
  const db = [month(2026, 8, "d/WF 8_Aug", TB), month(2026, 10, "d/WF 10_Oct", TB), month(2026, 6, "d/WF 6_Jun", TB), month(2026, 7, "d/WF 7_Jul", TB)];
  const ar = [month(2026, 7, "RealEstate-2026/WF 7_Jul", TB), month(2026, 6, "RealEstate-2026/WF 6_Jun", TB), month(2026, 8, "RealEstate-2026/WF 8_Aug", TB)];
  const c = build(snap(db, ar));
  assert.equal(c.dropboxCleanup.length, 3);
  const asked: Plan = { ...EMPTY, dropboxCleanup: c.dropboxCleanup.map((d) => ({ candidateId: d.id, reason: "" })) };

  // Rule off: the plan is left exactly as the planner made it, and nothing is automatic.
  const off = standingRules(asked, c, { dropboxKeepFreeTB: 0, autoPruneArchive: false }, dbx(0.1 * TiB));
  assert.equal(off.plan, asked);
  assert.equal(off.auto.size, 0);

  // Plenty free: nothing leaves, and nothing is offered either.
  const roomy = standingRules(asked, c, KEEP, dbx(3.3 * TiB));
  assert.deepEqual([roomy.plan.dropboxCleanup.length, roomy.auto.size, roomy.notes.length], [0, 0, 0]);

  // The setting is in the TB Ferry shows (1024-based): 1.5 TB is 1.649e12 bytes.
  assert.equal(standingRules(asked, c, KEEP, dbx(1.66e12)).auto.size, 0, "1.66e12 bytes is above 1.5 TB");
  assert.deepEqual([...standingRules(asked, c, KEEP, dbx(1.6e12)).auto], ["dropbox_cleanup:2026-06"], "1.6e12 bytes is below 1.5 TB");

  // A little short: one month covers it, and it is the oldest, whatever order they were listed in.
  const one = standingRules(asked, c, KEEP, dbx(1.3 * TiB));
  assert.deepEqual(ids(one.plan.dropboxCleanup), ["dropbox_cleanup:2026-06"]);

  // 1.4e12 bytes short: two months of 1e12, oldest first. The planner's own list is not consulted.
  const two = standingRules(EMPTY, c, KEEP, dbx(1.5 * TiB - 1.4 * TB));
  assert.deepEqual(ids(two.plan.dropboxCleanup), ["dropbox_cleanup:2026-06", "dropbox_cleanup:2026-07"]);
  assert.equal(two.auto.size, 2);
  assert.equal(enforce(two.plan, c).rejected.length, 0, "what the rule chose passes the guardrails");

  // No reading, or an impossible one (rclone shows an over-full Dropbox as more free than it has): remove nothing, say so.
  for (const ctx of [dbx(undefined), dbx(30 * TiB, 24 * TiB), dbx(-1), dbx(Number.NaN)]) {
    const blind = standingRules(asked, c, KEEP, ctx);
    assert.deepEqual([blind.plan.dropboxCleanup.length, blind.auto.size, blind.notes.length], [0, 0, 1]);
  }

  // Short, but nothing archived to remove: say so rather than touch an unarchived month.
  const none = standingRules(EMPTY, build(snap([month(2026, 10, "d/WF 10_Oct", TB)], [])), KEEP, dbx(0.1 * TiB));
  assert.deepEqual([none.plan.dropboxCleanup.length, none.auto.size, none.notes.length], [0, 0, 1]);
});

test("keep-free rule: a removal under way counts, so a second run doesn't remove a second month", () => {
  const db = [month(2026, 6, "d/WF 6_Jun", TB), month(2026, 7, "d/WF 7_Jul", TB)];
  const ar = [month(2026, 6, "RealEstate-2026/WF 6_Jun", TB), month(2026, 7, "RealEstate-2026/WF 7_Jul", TB)];
  const short = dbx(1.5 * TiB - 0.2 * TB); // 0.2e12 short: June alone covers it
  const run = (acts: Action[], ctx = short) => {
    const c = buildCandidates(snap(db, ar), DEFAULT_POLICY, acts, NOW);
    return ids(standingRules(EMPTY, c, KEEP, { ...ctx, actions: acts }).plan.dropboxCleanup);
  };
  const june = (over: Partial<Action>) => acted({ type: "dropbox_cleanup", monthKey: "2026-06", bytes: TB, updatedAt: NOW.getTime() - 60_000, ...over });
  assert.deepEqual(run([]), ["dropbox_cleanup:2026-06"]);
  for (const status of ["approved", "verifying", "running"] as const) {
    assert.deepEqual(run([june({ status })]), [], `June is ${status}: July must stay`);
  }
  // Just finished, and Dropbox's figure may not show it yet.
  assert.deepEqual(run([june({ status: "done", updatedAt: NOW.getTime() - 3600_000 })]), []);
});

test("keep-free rule: leaves a month someone is editing, and one the owner said no to", () => {
  const db = [month(2026, 6, "d/WF 6_Jun", TB), month(2026, 7, "d/WF 7_Jul", TB), month(2026, 8, "d/WF 8_Aug", TB)];
  const ar = [month(2026, 6, "RealEstate-2026/WF 6_Jun", TB), month(2026, 7, "RealEstate-2026/WF 7_Jul", TB), month(2026, 8, "RealEstate-2026/WF 8_Aug", TB)];
  db[0].stats!.newestModTime = new Date(NOW.getTime() - 86400_000).toISOString(); // June edited yesterday
  const no = [acted({ type: "dropbox_cleanup", monthKey: "2026-07", status: "denied", updatedAt: 5 })];
  const c = buildCandidates(snap(db, ar), DEFAULT_POLICY, no, NOW);
  const r = standingRules(EMPTY, c, KEEP, { ...dbx(1.5 * TiB - 0.2 * TB), actions: no });
  assert.deepEqual(ids(r.plan.dropboxCleanup), ["dropbox_cleanup:2026-08"]);
  // With only those two left to take, it removes nothing and explains.
  const c2 = buildCandidates(snap(db.slice(0, 2), ar.slice(0, 2)), DEFAULT_POLICY, no, NOW);
  const r2 = standingRules(EMPTY, c2, KEEP, { ...dbx(1.5 * TiB - 0.2 * TB), actions: no });
  assert.deepEqual([r2.plan.dropboxCleanup.length, r2.auto.size], [0, 0]);
  assert.match(r2.notes.join(" "), /edited recently/);
  assert.match(r2.notes.join(" "), /said no/);
});

test("make-room rule: the archive loses its oldest months only when a new one doesn't fit, and only if that makes it fit", () => {
  // Archive, not in age order: two months past the 6-month promise, one inside it. October needs archiving.
  const ar = [month(2026, 9, "RealEstate-2026/WF 9_Sep", 2 * TB), month(2025, 9, "RealEstate-2025/WF 9_Sep", 2 * TB), month(2025, 3, "RealEstate-2025/WF 3_Mar", 2 * TB)];
  const db = [month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const want = (c: ReturnType<typeof build>): Plan => ({ ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) });
  const GiB = 1024 ** 3;
  const free = (above: number) => above + 500 * GiB; // snap()'s device keeps 500 GiB in reserve

  // It fits: nothing is deleted.
  const fits = build(snap(db, ar, free(3 * TB)));
  assert.deepEqual(ids(standingRules(want(fits), fits, ROOM, dbx(TiB)).plan.archivePrune), []);

  // 1 TB short: only the oldest goes. 2.5 TB short: the two oldest. Never the month inside the promise.
  const a1 = build(snap(db, ar, free(2 * TB)));
  assert.deepEqual(ids(standingRules(want(a1), a1, ROOM, dbx(TiB)).plan.archivePrune), ["qnap_prune:2025-03"]);
  const a2 = build(snap(db, ar, free(0.5 * TB)));
  const r2 = standingRules(want(a2), a2, ROOM, dbx(TiB));
  assert.deepEqual(ids(r2.plan.archivePrune), ["qnap_prune:2025-03", "qnap_prune:2025-09"]);
  assert.equal(r2.auto.size, 2);
  assert.equal(enforce(r2.plan, a2).rejected.length, 0);

  // The same month listed twice needs its room once.
  const twice: Plan = { ...want(a1), archive: [...want(a1).archive, ...want(a1).archive] };
  assert.deepEqual(ids(standingRules(twice, a1, ROOM, dbx(TiB)).plan.archivePrune), ["qnap_prune:2025-03"]);
  // A month the plan holds back needs none.
  const heldBack: Plan = { ...want(a1), hold: want(a1).archive };
  assert.deepEqual(ids(standingRules(heldBack, a1, ROOM, dbx(TiB)).plan.archivePrune), []);

  // It would not fit even with every eligible month gone: delete nothing, and say so.
  const huge = build(snap([month(2026, 10, "d/WF 10_Oct", 20 * TB)], ar, free(0.5 * TB)));
  const rh = standingRules(want(huge), huge, ROOM, dbx(TiB));
  assert.deepEqual([rh.plan.archivePrune.length, rh.auto.size, rh.notes.length], [0, 0, 1]);

  // Rule off: the planner's (empty) prune list stays, nothing is automatic.
  const off = standingRules(want(a2), a2, { dropboxKeepFreeTB: 0, autoPruneArchive: false }, dbx(TiB));
  assert.deepEqual([off.plan.archivePrune.length, off.auto.size], [0, 0]);

  // Archive free space unknown: delete nothing.
  const blind = snap(db, ar, free(0.5 * TB));
  blind.archive.space = {};
  const cb = build(blind);
  assert.deepEqual(standingRules(want(cb), cb, ROOM, dbx(TiB)).plan.archivePrune, []);

  // Even if candidates were ever built without a space reading, the rule itself refuses.
  assert.deepEqual(standingRules(want(a2), { ...a2, spaceKnown: false }, ROOM, dbx(TiB)).plan.archivePrune, []);

  // An archive already waiting for space counts too, even with nothing new chosen.
  const waitingOct = [acted({ type: "archive", monthKey: "2026-10", status: "waiting_space", bytes: 3 * TB, params: { needBytes: 3 * TB } })];
  const cw = buildCandidates(snap(db, ar, free(2 * TB)), DEFAULT_POLICY, waitingOct, NOW);
  assert.deepEqual(ids(standingRules(EMPTY, cw, ROOM, { ...dbx(TiB), actions: waitingOct }).plan.archivePrune), ["qnap_prune:2025-03"]);
});

test("make-room rule: never the recycle bin, a copy being finished, or a month Dropbox would copy straight back", () => {
  const GiB = 1024 ** 3;
  const free = (above: number) => above + 500 * GiB;
  // March 2025: a partial archive copy that this plan is finishing. January 2025: its files are still on Dropbox
  // but differ from the archive copy, so it is also being archived. February 2025: only on the archive.
  // April 2025: only an emptied folder is left on Dropbox, which is no copy and no reason to keep it.
  const empty = month(2025, 4, "d/WF 4_Apr", 0, 0);
  const db = [month(2025, 1, "d/WF 1_Jan", 2 * TB, 5), month(2025, 3, "d/WF 3_Mar", 3 * TB), empty, month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const ar = [month(2025, 1, "RealEstate-2025/WF 1_Jan", 1 * TB), month(2025, 2, "RealEstate-2025/WF 2_Feb", 2 * TB), month(2025, 3, "RealEstate-2025/WF 3_Mar", 1 * TB), month(2025, 4, "RealEstate-2025/WF 4_Apr", 2 * TB)];
  const s = snap(db, ar, free(0));
  s.recycle.months = [month(2025, 12, "@Recycle/RealEstate-2025/WF 12_Dec", 0.5 * TB)];
  const c = build(s);
  assert.ok(c.recycleClear.length === 1 && c.archivePrune.length === 4, "all four are deletable in principle");
  // Only October is chosen for archiving, so January and March are not "in use" by the plan.
  const oct: Plan = { ...EMPTY, archive: [{ candidateId: "archive:2026-10", reason: "" }] };
  const r = standingRules(oct, c, ROOM, dbx(TiB));
  // 3 TB needed: February and April (2 TB each). January and March have files on Dropbox and are passed over.
  assert.deepEqual(ids(r.plan.archivePrune), ["qnap_prune:2025-02", "qnap_prune:2025-04"]);
  assert.deepEqual(r.plan.recycleClear, [], "the rule leaves the recycle bin to a person");
  assert.ok(![...r.auto].some((id) => id.startsWith("recycle_clear")));
  assert.match(r.notes.join(" "), /recycle bin holds/);
  assert.deepEqual(r.forMonth, { "qnap_prune:2025-02": "2026-10", "qnap_prune:2025-04": "2026-10" });
  // A recycle bin big enough to make the room by itself: no month is deleted, and the owner is told why.
  s.recycle.months = [month(2025, 12, "@Recycle/RealEstate-2025/WF 12_Dec", 50 * TB)];
  const full = standingRules(oct, build(s), ROOM, dbx(TiB));
  assert.deepEqual([full.plan.archivePrune.length, full.auto.size, full.plan.recycleClear.length], [0, 0, 0]);
  assert.match(full.notes.join(" "), /emptying it would make the room/);
  s.recycle.months = [month(2025, 12, "@Recycle/RealEstate-2025/WF 12_Dec", 0.5 * TB)];
  // Finishing March's copy as well: its own archive copy is never what makes the room.
  const both: Plan = { ...EMPTY, archive: [{ candidateId: "archive:2025-03", reason: "" }, { candidateId: "archive:2026-10", reason: "" }] };
  assert.ok(!ids(standingRules(both, c, ROOM, dbx(TiB)).plan.archivePrune).includes("qnap_prune:2025-03"));
});

test("the two rules together never leave a month in neither place", () => {
  const GiB = 1024 ** 3;
  // March 2025 is identical on both sides and old enough to prune; Dropbox is short and so is the archive.
  const db = [month(2025, 3, "d/WF 3_Mar", 2 * TB), month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const ar = [month(2025, 3, "RealEstate-2025/WF 3_Mar", 2 * TB), month(2025, 4, "RealEstate-2025/WF 4_Apr", 4 * TB)];
  const c = build(snap(db, ar, 1 * TB + 500 * GiB));
  const plan: Plan = { ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
  const r = standingRules(plan, c, { dropboxKeepFreeTB: 1.5, autoPruneArchive: true }, dbx(0.5 * TiB));
  assert.deepEqual(ids(r.plan.dropboxCleanup), ["dropbox_cleanup:2025-03"]);
  assert.deepEqual(ids(r.plan.archivePrune), ["qnap_prune:2025-04"], "March's archive copy is about to be the only one");
  assert.equal(enforce(r.plan, c).rejected.length, 0);
  // The same holds on its own, without relying on "its files are still on Dropbox".
  const bare = { ...c, archivePrune: c.archivePrune.map((p) => ({ ...p, dropboxHasFiles: false })) };
  const rb = standingRules(plan, bare, { dropboxKeepFreeTB: 1.5, autoPruneArchive: true }, dbx(0.5 * TiB));
  assert.deepEqual(ids(rb.plan.archivePrune), ["qnap_prune:2025-04"]);
});

test("a standing rule only stands in live mode, for its own kind of deletion", () => {
  const live = { mode: "live" as const, dropboxKeepFreeTB: 1.5, autoPruneArchive: true };
  assert.equal(standingRuleOn(live, "dropbox_cleanup"), true);
  assert.equal(standingRuleOn(live, "qnap_prune"), true);
  for (const t of ["recycle_clear", "cache_clear", "archive"] as const) assert.equal(standingRuleOn(live, t), false, t);
  assert.equal(standingRuleOn({ ...live, mode: "dry-run" }, "dropbox_cleanup"), false);
  assert.equal(standingRuleOn({ ...live, mode: "dry-run" }, "qnap_prune"), false);
  assert.equal(standingRuleOn({ ...live, dropboxKeepFreeTB: 0 }, "dropbox_cleanup"), false);
  assert.equal(standingRuleOn({ ...live, autoPruneArchive: false }, "qnap_prune"), false);
  assert.equal(standingRuleOn(DEFAULT_POLICY, "dropbox_cleanup"), false, "off unless switched on");
  assert.equal(standingRuleOn({ ...DEFAULT_POLICY, mode: "live" }, "qnap_prune"), false, "off unless switched on");
  assert.ok(STANDING_RULE.length > 0);
  // Locked on the server, a yes in the policy is not a yes.
  delete process.env.FERRY_MAKE_ROOM_RULE;
  try {
    assert.equal(standingRuleOn(live, "qnap_prune"), false);
    assert.equal(standingRuleOn(live, "dropbox_cleanup"), true, "the keep-free rule has no lock");
  } finally {
    process.env.FERRY_MAKE_ROOM_RULE = "on";
  }
});

test("make-room rule across several months: room is counted once, and no more is deleted than they need together", () => {
  const GiB = 1024 ** 3;
  const ar = [month(2025, 1, "RealEstate-2025/WF 1_Jan", 2 * TB), month(2025, 2, "RealEstate-2025/WF 2_Feb", 2 * TB), month(2025, 3, "RealEstate-2025/WF 3_Mar", 2 * TB)];
  // October needs 3 TB, November 1 TB; nothing is free above the reserve.
  const db = [month(2026, 11, "d/WF 11_Nov", 1 * TB), month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const c = build(snap(db, ar, 500 * GiB));
  const plan: Plan = { ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
  const r = standingRules(plan, c, ROOM, dbx(TiB));
  // January and February give 4 TB: 3 for October, and the 1 left over is November's.
  assert.deepEqual(ids(r.plan.archivePrune), ["qnap_prune:2025-01", "qnap_prune:2025-02"]);
  assert.equal(r.notes.length, 0);
  // With 2 TB already free, January alone is enough for both: 4 TB of room for 4 TB of need.
  const c1 = build(snap(db, ar, 2 * TB + 500 * GiB));
  assert.deepEqual(ids(standingRules(plan, c1, ROOM, dbx(TiB)).plan.archivePrune), ["qnap_prune:2025-01"]);
  // With 1 TB free it still takes two: 3 TB short.
  const c2 = build(snap(db, ar, 1 * TB + 500 * GiB));
  assert.deepEqual(ids(standingRules(plan, c2, ROOM, dbx(TiB)).plan.archivePrune), ["qnap_prune:2025-01", "qnap_prune:2025-02"]);
});

test("make-room rule: a deletion under way counts, so a second run doesn't delete a second month", () => {
  const GiB = 1024 ** 3;
  const ar = [month(2025, 1, "RealEstate-2025/WF 1_Jan", 3 * TB), month(2025, 2, "RealEstate-2025/WF 2_Feb", 3 * TB), month(2025, 3, "RealEstate-2025/WF 3_Mar", 3 * TB)];
  const db = [month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const run = (acts: Action[], archive = ar) => {
    const c = buildCandidates(snap(db, archive, 500 * GiB), DEFAULT_POLICY, acts, NOW);
    const plan: Plan = { ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
    return standingRules(plan, c, ROOM, { ...dbx(TiB), actions: acts });
  };
  const jan = (over: Partial<Action>) => acted({ type: "qnap_prune", monthKey: "2025-01", bytes: 3 * TB, updatedAt: NOW.getTime() - 60_000, ...over });
  assert.deepEqual(ids(run([]).plan.archivePrune), ["qnap_prune:2025-01"]);
  for (const status of ["approved", "running"] as const) {
    assert.deepEqual(ids(run([jan({ status })]).plan.archivePrune), [], `January is ${status}: February must stay`);
  }
  // Done a minute ago and already gone from the archive, but the space isn't showing yet.
  assert.deepEqual(ids(run([jan({ status: "done" })], ar.slice(1)).plan.archivePrune), []);
  // Done three days ago and still no room: that space is not coming, so the next oldest goes.
  assert.deepEqual(ids(run([jan({ status: "done", updatedAt: NOW.getTime() - 3 * 86400_000 })], ar.slice(1)).plan.archivePrune), ["qnap_prune:2025-02"]);
  // Approved four days ago and never finished: nobody knows whether that space is coming, so
  // nothing is deleted on top of it, and the owner is told.
  const stuck = run([jan({ status: "approved", updatedAt: NOW.getTime() - 4 * 86400_000 })]);
  assert.deepEqual([stuck.plan.archivePrune.length, stuck.auto.size], [0, 0]);
  assert.match(stuck.notes.join(" "), /hasn't finished/);
});

test("make-room rule: not a month the owner said no to, not for an archive that no longer needs room, and a limit per run", () => {
  const GiB = 1024 ** 3;
  const ar = [month(2025, 1, "RealEstate-2025/WF 1_Jan", 3 * TB), month(2025, 2, "RealEstate-2025/WF 2_Feb", 3 * TB), month(2025, 3, "RealEstate-2025/WF 3_Mar", 3 * TB)];
  const db = [month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const want = (c: ReturnType<typeof build>): Plan => ({ ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) });

  // He said no to deleting January: February goes instead, and the note says why January stayed.
  const no = [acted({ type: "qnap_prune", monthKey: "2025-01", status: "denied", updatedAt: 9 })];
  const cn = buildCandidates(snap(db, ar, 500 * GiB), DEFAULT_POLICY, no, NOW);
  const rn = standingRules(want(cn), cn, ROOM, { ...dbx(TiB), actions: no });
  assert.deepEqual(ids(rn.plan.archivePrune), ["qnap_prune:2025-02"]);
  assert.match(rn.notes.join(" "), /you said no: Jan 2025/);

  // October's old "waiting for space" record is still there, but October has since been copied by hand.
  const waiting = [acted({ type: "archive", monthKey: "2026-10", status: "waiting_space", bytes: 3 * TB, params: { needBytes: 3 * TB } })];
  const copied = [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 3 * TB)];
  const cw = buildCandidates(snap(db, copied, 500 * GiB), DEFAULT_POLICY, waiting, NOW);
  assert.deepEqual(standingRules(EMPTY, cw, ROOM, { ...dbx(TiB), actions: waiting }).plan.archivePrune, []);
  // And when October is gone from Dropbox altogether.
  const cg = buildCandidates(snap([], ar, 500 * GiB), DEFAULT_POLICY, waiting, NOW);
  assert.deepEqual(standingRules(EMPTY, cg, ROOM, { ...dbx(TiB), actions: waiting }).plan.archivePrune, []);
  // Half copied: only what is still missing needs room. 1 TB free covers the missing 1 TB.
  const half = [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 2 * TB)];
  const chalf = buildCandidates(snap(db, half, 1 * TB + 500 * GiB), DEFAULT_POLICY, waiting, NOW);
  assert.deepEqual(standingRules(EMPTY, chalf, ROOM, { ...dbx(TiB), actions: waiting }).plan.archivePrune, []);

  // A month that needs all three deleted gets two this run, and it says the rest follow.
  assert.equal(MAX_RULE_PRUNES_PER_RUN, 2);
  const big = build(snap([month(2026, 10, "d/WF 10_Oct", 9 * TB)], ar, 500 * GiB));
  const rb = standingRules(want(big), big, ROOM, dbx(TiB));
  assert.deepEqual(ids(rb.plan.archivePrune), ["qnap_prune:2025-01", "qnap_prune:2025-02"]);
  assert.match(rb.notes.join(" "), /next runs/);
  // A month that could never fit, whatever was deleted: nothing is deleted for it.
  const never = build(snap([month(2026, 10, "d/WF 10_Oct", 10 * TB)], ar, 500 * GiB));
  const rn2 = standingRules(want(never), never, ROOM, dbx(TiB));
  assert.deepEqual([rn2.plan.archivePrune.length, rn2.auto.size], [0, 0]);
  assert.match(rn2.notes.join(" "), /would not make it fit/);
});

test("the rules delete nothing on a partial reading, and an unreadable Dropbox month counts as still there", () => {
  const GiB = 1024 ** 3;
  const db = [month(2026, 6, "d/WF 6_Jun", TB), month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const ar = [month(2026, 6, "RealEstate-2026/WF 6_Jun", TB), month(2025, 1, "RealEstate-2025/WF 1_Jan", 3 * TB)];
  const c = build(snap(db, ar, 500 * GiB));
  const plan: Plan = { ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
  const both = { dropboxKeepFreeTB: 1.5, autoPruneArchive: true };
  const ok = standingRules(plan, c, both, dbx(0.5 * TiB));
  assert.deepEqual([ids(ok.plan.dropboxCleanup), ids(ok.plan.archivePrune)], [["dropbox_cleanup:2026-06"], ["qnap_prune:2025-01"]]);
  const partial = standingRules(plan, c, both, { ...dbx(0.5 * TiB), readErrors: ["Dropbox 2025: timeout"] });
  assert.deepEqual([partial.plan.dropboxCleanup.length, partial.plan.archivePrune.length, partial.auto.size, partial.notes.length], [0, 0, 0, 1]);

  // January 2025 has a folder on Dropbox that couldn't be read this run: maybe files, so its archive copy stays.
  const unread = month(2025, 1, "d/WF 1_Jan", 0, 0);
  unread.stats = undefined;
  const cu = build(snap([...db, unread], ar, 500 * GiB));
  const planU: Plan = { ...EMPTY, archive: cu.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
  assert.deepEqual(ids(standingRules(planU, cu, ROOM, dbx(TiB)).plan.archivePrune), []);
});

test("keep-free rule: a removal approved days ago and never finished is not counted on", () => {
  const db = [month(2026, 6, "d/WF 6_Jun", TB), month(2026, 7, "d/WF 7_Jul", TB)];
  const ar = [month(2026, 6, "RealEstate-2026/WF 6_Jun", TB), month(2026, 7, "RealEstate-2026/WF 7_Jul", TB)];
  const old = [acted({ type: "dropbox_cleanup", monthKey: "2026-06", bytes: TB, status: "approved", updatedAt: NOW.getTime() - 4 * 86400_000 })];
  const c = buildCandidates(snap(db, ar), DEFAULT_POLICY, old, NOW);
  const r = standingRules(EMPTY, c, KEEP, { ...dbx(1.5 * TiB - 0.2 * TB), actions: old });
  assert.deepEqual(ids(r.plan.dropboxCleanup), ["dropbox_cleanup:2026-07"]);
  assert.match(r.notes.join(" "), /hasn't finished/);
});

test("make-room rule: a stale waiting record doesn't spoil the sum for a month that does need room, and two months is the limit for the whole run", () => {
  const GiB = 1024 ** 3;
  const ar = [1, 2, 3, 4, 5].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 1 * TB));
  // October's waiting record is stale (October has left Dropbox). November needs 1 TB.
  const stale = [acted({ type: "archive", monthKey: "2026-10", status: "waiting_space", bytes: 3 * TB, params: { needBytes: 3 * TB } })];
  const c = buildCandidates(snap([month(2026, 11, "d/WF 11_Nov", 1 * TB)], ar, 500 * GiB), DEFAULT_POLICY, stale, NOW);
  const plan: Plan = { ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
  assert.deepEqual(ids(standingRules(plan, c, ROOM, { ...dbx(TiB), actions: stale }).plan.archivePrune), ["qnap_prune:2025-01"]);

  // October and November each need two months deleted. One run deletes two, not four.
  const db = [month(2026, 10, "d/WF 10_Oct", 2 * TB), month(2026, 11, "d/WF 11_Nov", 2 * TB)];
  const c2 = build(snap(db, ar, 500 * GiB));
  const plan2: Plan = { ...EMPTY, archive: c2.archive.map((a) => ({ candidateId: a.id, reason: "" })) };
  const r2 = standingRules(plan2, c2, ROOM, dbx(TiB));
  assert.deepEqual(ids(r2.plan.archivePrune), ["qnap_prune:2025-01", "qnap_prune:2025-02"]);
  assert.match(r2.notes.join(" "), /next run/);
});

// ---- Make-room over several runs ------------------------------------------------
const GIB = 1024 ** 3;
/** A month the rule deleted five days ago for `forMonthKey`, which then had `roomBefore` of room and `thereBefore` on the archive. */
const ruleDeleted = (key: string, forMonthKey: string, bytes: number, over: Partial<Action> = {}, roomBefore = 0, thereBefore = 0) =>
  acted({ id: `p-${key}`, type: "qnap_prune", monthKey: key, label: key, bytes, status: "done", decidedBy: STANDING_RULE, params: { forMonth: forMonthKey, roomBefore, thereBefore }, createdAt: NOW.getTime() - 6 * 86400_000, updatedAt: NOW.getTime() - 5 * 86400_000, ...over });
const wantAll = (c: ReturnType<typeof build>): Plan => ({ ...EMPTY, archive: c.archive.map((a) => ({ candidateId: a.id, reason: "" })) });

test("make-room rule: a month that needs three deletions gets them over three runs, and then no more", () => {
  const ar = [1, 2, 3, 4].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 3 * TB));
  const db = [month(2026, 10, "d/WF 10_Oct", 9 * TB), month(2026, 11, "d/WF 11_Nov", 1 * TB)];
  const run = (archive: MonthFolder[], freeAbove: number, acts: Action[]) => {
    const c = buildCandidates(snap(db, archive, freeAbove + 500 * GIB), DEFAULT_POLICY, acts, NOW);
    return standingRules(wantAll(c), c, ROOM, { ...dbx(TiB), actions: acts });
  };
  // Run 1: nothing free. Two go for October; November waits behind it and gets nothing deleted.
  const r1 = run(ar, 0, []);
  assert.deepEqual(ids(r1.plan.archivePrune), ["qnap_prune:2025-01", "qnap_prune:2025-02"]);
  assert.deepEqual(Object.values(r1.forMonth), ["2026-10", "2026-10"]);
  assert.deepEqual(Object.values(r1.basis), [{ room: 0, there: 0 }, { room: 0, there: 0 }]);
  // Run 2: their 6 TB is free. One more makes October's 9, and November's 1 TB takes the last month.
  const done2 = [ruleDeleted("2025-01", "2026-10", 3 * TB), ruleDeleted("2025-02", "2026-10", 3 * TB)];
  const r2 = run(ar.slice(2), 6 * TB, done2);
  assert.deepEqual(r2.forMonth, { "qnap_prune:2025-03": "2026-10", "qnap_prune:2025-04": "2026-11" });
  // Run 3: 12 TB free. Both fit, nothing more is deleted, and there is nothing to report.
  const done3 = [...done2, ruleDeleted("2025-03", "2026-10", 3 * TB), ruleDeleted("2025-04", "2026-11", 3 * TB)];
  const r3 = run([], 12 * TB, done3);
  assert.deepEqual([r3.plan.archivePrune.length, r3.notes.length], [0, 0]);
});

test("make-room rule: when the space it freed didn't come back, it stops deleting on its own and asks instead", () => {
  const ar = [3, 4, 5].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 3 * TB));
  const db = [month(2026, 10, "d/WF 10_Oct", 3 * TB), month(2026, 11, "d/WF 11_Nov", 1 * TB)];
  const before = [ruleDeleted("2025-01", "2026-10", 3 * TB)];
  const run = (freeAbove: number, acts: Action[]) => {
    const c = buildCandidates(snap(db, ar, freeAbove + 500 * GIB), DEFAULT_POLICY, acts, NOW);
    return standingRules(wantAll(c), c, ROOM, { ...dbx(TiB), actions: acts });
  };
  // January was deleted for October five days ago and nothing is free. The next month is proposed,
  // but only for the owner's OK, and nothing is deleted for November behind it.
  const stuck = run(0, before);
  assert.deepEqual([ids(stuck.plan.archivePrune), stuck.auto.size], [["qnap_prune:2025-03"], 0]);
  assert.match(stuck.plan.archivePrune[0].reason, /waits for your OK/);
  assert.match(stuck.notes.join(" "), /2025-01 was deleted from the archive to make room for Oct 2026.*deletes no more for it on its own/);
  // It doesn't wear off: the same a year later.
  const old = [ruleDeleted("2025-01", "2026-10", 3 * TB, { createdAt: NOW.getTime() - 400 * 86400_000, updatedAt: NOW.getTime() - 400 * 86400_000 })];
  assert.equal(run(0, old).auto.size, 0);
  // Most of the space did come back: carry on, one more month goes without asking.
  const back = run(2 * TB, before);
  assert.deepEqual([ids(back.plan.archivePrune), [...back.auto]], [["qnap_prune:2025-03"], ["qnap_prune:2025-03"]]);
  // A third of it came back: not enough to call it working. Ask.
  assert.deepEqual([run(1 * TB, before).plan.archivePrune.length, run(1 * TB, before).auto.size], [1, 0]);
  // A deletion a person approved is no such signal.
  const byHand = [ruleDeleted("2025-01", "2026-10", 3 * TB, { decidedBy: "Sam", params: {} })];
  assert.equal(run(0, byHand).auto.size, 2);
  // A record from before this was measured has nothing to compare with: ask.
  const unmeasured = [ruleDeleted("2025-01", "2026-10", 3 * TB, { params: { forMonth: "2026-10" } })];
  assert.equal(run(2 * TB, unmeasured).auto.size, 0);

  // Room that was there before the deletion is not the deletion's doing. October needs 5 TB and had
  // 3.5 TB of room; one 3 TB month went for it; a week later the room is still 3.5 TB.
  const big = [month(2026, 10, "d/WF 10_Oct", 5 * TB)];
  const hadRoom = [ruleDeleted("2025-01", "2026-10", 3 * TB, {}, 3.5 * TB)];
  const c1 = buildCandidates(snap(big, ar, 3.5 * TB + 500 * GIB), DEFAULT_POLICY, hadRoom, NOW);
  const r1 = standingRules(wantAll(c1), c1, ROOM, { ...dbx(TiB), actions: hadRoom });
  assert.deepEqual([r1.plan.archivePrune.length, r1.auto.size], [1, 0]);
  // Nor is what the month already had on the archive before: 3 TB of its 5 there then and now, 1.5 TB of room then and now.
  const partThere = [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 3 * TB)];
  const hadPart = [ruleDeleted("2025-01", "2026-10", 3 * TB, {}, 1.5 * TB, 3 * TB)];
  const c2 = buildCandidates(snap(big, partThere, 1.5 * TB + 500 * GIB), DEFAULT_POLICY, hadPart, NOW);
  const r2 = standingRules(wantAll(c2), c2, ROOM, { ...dbx(TiB), actions: hadPart });
  assert.deepEqual([r2.plan.archivePrune.length, r2.auto.size], [1, 0]);
  // But room that went into the month's own copy since does count: 2 TB of October's 3 arrived, 1 TB to go.
  const partCopied = [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 2 * TB)];
  const waiting = [...before, acted({ id: "w", type: "archive", monthKey: "2026-10", label: "Oct 2026", status: "waiting_space", bytes: 3 * TB, params: { needBytes: 1 * TB } })];
  const c3 = buildCandidates(snap([db[0]], partCopied, 500 * GIB), DEFAULT_POLICY, waiting, NOW);
  const own = standingRules(EMPTY, c3, ROOM, { ...dbx(TiB), actions: waiting });
  assert.deepEqual([ids(own.plan.archivePrune), own.auto.size], [["qnap_prune:2025-03"], 1]);
});

test("make-room rule: waits while a copy to the archive is running, and leaves an archive copy someone changed lately", () => {
  const ar = [1, 2, 3].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 1 * TB));
  const db = [month(2026, 10, "d/WF 10_Oct", 3 * TB)];
  const c = buildCandidates(snap(db, ar, 1 * TB + 500 * GIB), DEFAULT_POLICY, [], NOW);
  // 1 TB free and nothing running: two months go for October's 3 TB.
  assert.deepEqual(ids(standingRules(wantAll(c), c, ROOM, dbx(TiB)).plan.archivePrune), ["qnap_prune:2025-01", "qnap_prune:2025-02"]);
  // The same while a copy to the archive is still running: nobody knows exactly what it will still
  // write, so nothing is deleted, and the summary says what it is waiting for.
  const busy = standingRules(wantAll(c), c, ROOM, { ...dbx(TiB), openCopies: ["WF 9_Sept", "WF 9_Sept"] });
  assert.deepEqual([busy.plan.archivePrune.length, busy.auto.size], [0, 0]);
  assert.match(busy.notes.join(" "), /copies to it are still running \(WF 9_Sept\)/);
  // With room for October anyway there is nothing to wait for, and nothing to say.
  const roomy = buildCandidates(snap(db, ar, 5 * TB + 500 * GIB), DEFAULT_POLICY, [], NOW);
  const fine = standingRules(wantAll(roomy), roomy, ROOM, { ...dbx(TiB), openCopies: ["WF 9_Sept"] });
  assert.deepEqual([fine.plan.archivePrune.length, fine.notes.length], [0, 0]);

  // January's archive copy was changed last week: it stays, and the note says so.
  ar[0].stats!.newestModTime = new Date(NOW.getTime() - 2 * 86400_000).toISOString();
  const c2 = buildCandidates(snap(db, ar, 2 * TB + 500 * GIB), DEFAULT_POLICY, [], NOW);
  const r2 = standingRules(wantAll(c2), c2, ROOM, dbx(TiB));
  assert.deepEqual(ids(r2.plan.archivePrune), ["qnap_prune:2025-02"]);
  assert.match(r2.notes.join(" "), /archive copy was changed recently: Jan 2025/);
});

test("make-room rule: a deletion finished before the free space was read is already in that reading", () => {
  const ar = [2, 3].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 3 * TB));
  const db = [month(2026, 10, "d/WF 10_Oct", 6 * TB)];
  // Someone deleted January (3 TB) by approval an hour ago; the reading taken just now shows its 3 TB free.
  const jan = (over: Partial<Action>) => [acted({ id: "j", type: "qnap_prune", monthKey: "2025-01", label: "Jan 2025", bytes: 3 * TB, status: "done", decidedBy: "Sam", updatedAt: NOW.getTime() - 3600_000, ...over })];
  const run = (acts: Action[], spaceReadAt: number) => {
    const c = buildCandidates(snap(db, ar, 3 * TB + 500 * GIB), DEFAULT_POLICY, acts, NOW);
    return ids(standingRules(wantAll(c), c, ROOM, { ...dbx(TiB), actions: acts, spaceReadAt }).plan.archivePrune);
  };
  // Not counted twice: October still lacks 3 TB, so February goes.
  assert.deepEqual(run(jan({}), NOW.getTime()), ["qnap_prune:2025-02"]);
  // The reading is two hours old (a long run), so January's space is not in it yet: nothing more goes.
  assert.deepEqual(run(jan({}), NOW.getTime() - 2 * 3600_000), []);
});

test("the rules delete nothing more while a deletion with no size on record is under way, or two are already going", () => {
  const db = [month(2026, 6, "d/WF 6_Jun", TB), month(2026, 7, "d/WF 7_Jul", TB), month(2026, 10, "d/WF 10_Oct", 4 * TB)];
  const ar = [month(2026, 6, "RealEstate-2026/WF 6_Jun", TB), month(2026, 7, "RealEstate-2026/WF 7_Jul", TB), ...[1, 2, 3, 4].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 1 * TB))];
  const both = { dropboxKeepFreeTB: 1.5, autoPruneArchive: true };
  const run = (acts: Action[]) => {
    const c = buildCandidates(snap(db, ar, 500 * GIB), DEFAULT_POLICY, acts, NOW);
    return standingRules(wantAll(c), c, both, { ...dbx(0.2 * TiB), actions: acts });
  };
  const fresh = { status: "approved" as const, updatedAt: NOW.getTime() - 60_000 };
  const ok = run([]);
  assert.deepEqual([ok.plan.dropboxCleanup.length, ok.plan.archivePrune.length], [2, 2]);
  for (const bytes of [NaN, undefined as unknown as number, -5]) {
    const r = run([acted({ id: "a", type: "dropbox_cleanup", monthKey: "2026-05", bytes, ...fresh }), acted({ id: "b", type: "qnap_prune", monthKey: "2024-12", bytes, ...fresh })]);
    assert.deepEqual([r.plan.dropboxCleanup.length, r.plan.archivePrune.length, r.auto.size], [0, 0, 0], String(bytes));
    assert.equal(r.notes.filter((n) => /no size on record/.test(n)).length, 2);
  }
  // Two archive deletions already under way (1 TB each) and October still needs two more: they wait.
  const going = [acted({ id: "x", type: "qnap_prune", monthKey: "2024-11", bytes: TB, ...fresh }), acted({ id: "y", type: "qnap_prune", monthKey: "2024-12", bytes: TB, ...fresh })];
  const r = run(going);
  assert.equal(r.plan.archivePrune.length, 0);
  assert.match(r.notes.join(" "), /follow in the next runs/);
});

test("make-room rule: a deletion the owner approved doesn't release the brake, neither while it runs nor once its space is back", () => {
  // December needs 12 TB. The rule deleted August and September 2025 for it (9 TB) and none of that came back.
  const ar = [10, 11, 12].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 5 * TB));
  const db = [month(2026, 11, "d/WF 11_Nov", 12 * TB)];
  const before = [ruleDeleted("2025-08", "2026-11", 4.5 * TB), ruleDeleted("2025-09", "2026-11", 4.5 * TB)];
  const run = (archive: MonthFolder[], freeAbove: number, acts: Action[]) => {
    const c = buildCandidates(snap(db, archive, freeAbove + 500 * GIB), DEFAULT_POLICY, acts, NOW);
    return standingRules(wantAll(c), c, ROOM, { ...dbx(TiB), actions: acts });
  };
  // Asked: October and November 2025, for the owner's OK.
  const asked = run(ar, 0, before);
  assert.deepEqual([ids(asked.plan.archivePrune), asked.auto.size], [["qnap_prune:2025-10", "qnap_prune:2025-11"], 0]);
  // The owner approves October only. While it is being deleted, a run happens: November still asks.
  const octOk = (status: Action["status"], updatedAt: number) =>
    acted({ id: "o", type: "qnap_prune", monthKey: "2025-10", label: "Oct 2025", bytes: 5 * TB, status, decidedBy: "Sam", params: { forMonth: "2026-11" }, createdAt: NOW.getTime() - 3600_000, updatedAt });
  for (const status of ["approved", "running"] as const) {
    const during = run(ar.slice(1), 0, [...before, octOk(status, NOW.getTime() - 600_000)]);
    assert.deepEqual([ids(during.plan.archivePrune), during.auto.size], [["qnap_prune:2025-11"], 0], status);
  }
  // October is gone and its 5 TB is free. August's and September's still isn't: November still asks.
  const after = run(ar.slice(1), 5 * TB, [...before, octOk("done", NOW.getTime() - 2 * 86400_000)]);
  assert.deepEqual([ids(after.plan.archivePrune), after.auto.size], [["qnap_prune:2025-11", "qnap_prune:2025-12"], 0]);
  // The rule's own space shows up too (14 TB free): December fits and nothing is asked or deleted.
  const fits = run(ar.slice(1), 14 * TB, [...before, octOk("done", NOW.getTime() - 2 * 86400_000)]);
  assert.deepEqual([fits.plan.archivePrune.length, fits.notes.length], [0, 0]);
});

test("a waiting copy needs what is missing today, and a month counts as finished only when nothing is", () => {
  const ar = [1, 2].map((n) => month(2025, n, `RealEstate-2025/WF ${n}_x`, 2 * TB));
  // October is 9.3 TB on Dropbox with 8.8 TB on the archive: its copy stopped at the space limit with
  // "0 left" on record, and then more files arrived.
  const db = [month(2026, 10, "d/WF 10_Oct", 9.3 * TB)];
  const part = [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 8.8 * TB)];
  const waiting = [acted({ id: "w", type: "archive", monthKey: "2026-10", label: "Oct 2026", status: "waiting_space", bytes: 9.3 * TB, params: { needBytes: 0 } })];
  const c = buildCandidates(snap(db, part, 500 * GIB), DEFAULT_POLICY, waiting, NOW);
  assert.ok(Math.abs(c.stillNeeded["2026-10"] - 0.5 * TB) < 1e6);
  assert.deepEqual(ids(standingRules(EMPTY, c, ROOM, { ...dbx(TiB), actions: waiting }).plan.archivePrune), ["qnap_prune:2025-01"]);

  // 99.8 % there counts as archived for offering the Dropbox removal, but not as nothing left to copy.
  const near = buildCandidates(snap(db, [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 9.28 * TB)], 500 * GIB), DEFAULT_POLICY, [], NOW);
  assert.deepEqual([near.dropboxCleanup.length, near.settled, near.stillNeeded["2026-10"] > 0], [1, [], true]);
  const exact = buildCandidates(snap(db, [...ar, month(2026, 10, "RealEstate-2026/WF 10_Oct", 9.3 * TB)], 500 * GIB), DEFAULT_POLICY, [], NOW);
  assert.deepEqual([exact.settled, exact.stillNeeded["2026-10"]], [["2026-10"], undefined]);
});
