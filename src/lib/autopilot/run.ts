import "server-only";
import { randomUUID } from "node:crypto";
import { rc, readCheck, RcError, type CheckResult, type RcJobState } from "@/lib/rcd";
import { JUNK, SpaceError, isOpen, latestAttempt, listJobs, movedInAll, roomOn, startJob, type Job } from "@/lib/jobs";
import { getDevice, type Device } from "@/lib/devices";
import { humanBytes } from "@/lib/format";
import { sendPing, ferryUrl, pingProblem } from "@/lib/pings";
import { throughBlips } from "@/lib/retry";
import { shared } from "@/lib/shared";
import { layout } from "@/lib/autopilot/layout";
import { monthsAgo } from "@/lib/autopilot/months";
import { takeSnapshot, recycleMonthsNow, cacheFilterRules, DROPBOX_FS, scanCacheKey, type Snapshot } from "@/lib/autopilot/inventory";
import {
  buildCandidates,
  enforce,
  failedCheck,
  archiveShortfall,
  fallbackPlan,
  standingRules,
  type Candidates,
  type Standing,
  type Plan,
} from "@/lib/autopilot/rules";
import { overlaps, refuseDelete } from "@/lib/autopilot/guards";
import { planWithClaude, plannerConfigured } from "@/lib/autopilot/planner";
import {
  getPolicy,
  listActions,
  saveActions,
  listRuns,
  saveRun,
  serialize,
  forgetScan,
  savePolicy,
  standingRuleOn,
  STANDING_RULE,
  type Action,
  type ActionType,
  type Place,
  type Policy,
  type Run,
} from "@/lib/autopilot/store";

/** The Dropbox and archive in use, precisely enough to notice either being swapped. */
export function placeOf(device: Device): Place {
  return { dropbox: DROPBOX_FS, archive: `${device.id} ${device.host} ${device.remote}:${device.share}` };
}

// ---- The weekly run -------------------------------------------------------

const now = shared<{ running: boolean; progress: string }>("autopilot.run", () => ({ running: false, progress: "" }));

export function currentRun(): { running: boolean; progress: string } {
  return { running: now.running, progress: now.progress };
}

/** A run that was going when Ferry last stopped never ended on paper, and the page
 *  would say "Planning…" until the next one. Called once at startup. */
export async function closeAbandonedRuns(): Promise<void> {
  for (const run of await listRuns()) {
    if (run.status !== "running") continue;
    await saveRun({ ...run, status: "error", error: "Ferry was restarted during this run. Run it again.", finishedAt: Date.now() });
  }
}

/** Start a run in the background. Returns immediately; a second call while one
 *  is going just returns the first. */
export function startRun(trigger: Run["trigger"]): { started: boolean } {
  if (now.running) return { started: false };
  now.running = true;
  runOnce(trigger)
    .catch((e) => console.error(`[ferry] autopilot run failed: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => {
      now.running = false;
      now.progress = "";
    });
  return { started: true };
}

async function runOnce(trigger: Run["trigger"]): Promise<Run> {
  const policy = await getPolicy();
  const run: Run = {
    id: randomUUID(),
    startedAt: Date.now(),
    trigger,
    mode: policy.mode,
    status: "running",
    planner: "rules",
  };
  await saveRun(run);
  try {
    now.progress = "reading both tiers";
    await handToRules(policy);
    const actions = await listActions();
    const spaceReadAt = Date.now();
    const snapshot = await takeSnapshot(policy.archiveDeviceId, {
      failedCheck: (key) => failedCheck(actions, key),
      // A rule may remove a month from Dropbox with nobody looking, so "was it
      // edited this week" has to be today's answer.
      freshDropbox: policy.dropboxKeepFreeTB > 0,
      // The same for the archive, when the make-room rule may delete from it: both the
      // months it could delete and how much of a new month is already there.
      freshArchive: policy.autoPruneArchive,
      // Full scans only where a decision depends on them; the rest just get sized.
      dropboxDetail: (m) => monthsAgo(m) >= policy.archiveAfterMonths,
      onProgress: (msg) => (now.progress = msg),
    });
    run.space = { dropbox: snapshot.dropbox.space, archive: snapshot.archive.space };
    const summarize = (m: Snapshot["dropbox"]["months"][number]) => ({
      key: m.key,
      month: m.label,
      folder: m.path,
      bytes: m.stats?.bytes,
      files: m.stats?.count,
      newestEdit: m.stats?.newestModTime,
      cacheBytes: m.stats?.cacheBytes || undefined,
    });
    run.inventory = {
      dropbox: snapshot.dropbox.months.map(summarize),
      archive: snapshot.archive.months.map(summarize),
      recycle: snapshot.recycle.months.map(summarize),
    };

    let candidates = buildCandidates(snapshot, policy, await listActions());
    // Waiting copies that today's reading shows have nothing left to do are closed,
    // and then the picture is drawn again without them.
    if (await closeStaleWaits(snapshot, candidates)) candidates = buildCandidates(snapshot, policy, await listActions());

    now.progress = "planning";
    let plan: Plan;
    if (plannerConfigured()) {
      try {
        const runs = await listRuns();
        const input = {
          snapshot,
          candidates,
          policy,
          recentActions: actions,
          lastRun: runs.find((r) => r.id !== run.id && r.status === "done"),
        };
        const res = await throughBlips(
          () => {
            now.progress = "planning";
            return planWithClaude(input);
          },
          (why) => {
            now.progress = "waiting to try Claude again";
            console.error(`[ferry] planner: ${why}; trying again shortly`);
          },
        );
        plan = res.plan;
        run.planner = "claude";
        run.usage = res.usage;
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        plan = fallbackPlan(candidates, why);
        run.plannerNote = why;
      }
    } else {
      plan = fallbackPlan(candidates, "CLAUDE_CODE_OAUTH_TOKEN is not set");
      run.plannerNote = "CLAUDE_CODE_OAUTH_TOKEN is not set";
    }

    // The owner's standing rules replace the planner's choice of deletions where
    // one is switched on. They work from a plan enforce() has cleaned (a month
    // listed twice must not count twice), and enforce() checks their result too.
    const cleaned = enforce(plan, candidates);
    const standing = standingRules(cleaned.plan, candidates, policy, {
      dropboxSpace: snapshot.dropbox.space,
      actions: await listActions(),
      readErrors: snapshot.errors,
      openCopies: (await listJobs()).filter((j) => j.deviceId === policy.archiveDeviceId && isOpen(j)).map((j) => j.destName),
      spaceReadAt,
    });
    const { plan: safe, rejected: again } = enforce(standing.plan, candidates);
    const rejected = [...cleaned.rejected, ...again];
    run.rejected = rejected;
    const short = candidates.spaceKnown ? archiveShortfall(safe, candidates) : 0;
    const pruneFrees = safe.archivePrune.reduce(
      (s, ch) => s + (candidates.archivePrune.find((p) => p.id === ch.candidateId)?.bytes ?? 0),
      0,
    );
    run.anomalies = [
      ...snapshot.errors.map((e) => ({ severity: "warn" as const, message: `Couldn't read ${e}` })),
      ...safe.anomalies,
      ...candidates.notes.map((n) => ({ severity: "info" as const, message: n })),
      ...standing.notes.map((n) => ({ severity: "warn" as const, message: n })),
    ];
    if (short > pruneFrees) {
      run.anomalies.push({
        severity: "warn",
        message: `The months chosen for archiving need ${humanBytes(short)} more than ${snapshot.device.name} has room for, and the proposed removals only free ${humanBytes(pruneFrees)}. Some archiving will wait.`,
      });
    }
    // A planner's own summary describes its choices. With a standing rule on, some
    // of those were replaced, so the summary is written from the final plan instead.
    const ruled = policy.dropboxKeepFreeTB > 0 || policy.autoPruneArchive;
    run.summary = (ruled ? "" : safe.summary) || defaultSummary(safe, candidates, snapshot, policy, standing.auto);
    // What a rule couldn't do is the part the owner has to hear about.
    if (standing.notes.length) run.summary += ` Needs a look: ${standing.notes.join(" ")}`;
    run.forecast = safe.forecast;

    now.progress = "recording the plan";
    const created = await materialize(run, safe, candidates, snapshot, policy, standing);

    run.status = "done";
    run.finishedAt = Date.now();
    await saveRun(run);
    await notifySummary(run, created, policy, standing.notes.length > 0);
    const problem = await pingProblem(policy.notifyTo);
    if (problem) {
      run.anomalies.push({ severity: "warn", message: `${problem} Set the recipient under Rules on the Autopilot page.` });
      await saveRun(run);
    }
    return run;
  } catch (e) {
    run.status = "error";
    run.error = e instanceof Error ? e.message : String(e);
    run.finishedAt = Date.now();
    await saveRun(run);
    await sendPing({
      to: policy.notifyTo,
      title: "Ferry Autopilot couldn't run",
      message: run.error,
      level: "warn",
      url: ferryUrl("/autopilot"),
      key: `run-error-${run.id}`,
    });
    return run;
  }
}

/** How long room the make-room rule freed stays held for the month it was freed for. */
const HOLD_ROOM_MS = 30 * 24 * 3600_000;

/**
 * A copy waiting for space may have nothing left to do: someone finished it by
 * hand, or the month left Dropbox. Such a record would wait for ever, and the
 * size it remembers can hold up the months behind it. Closed here, on a complete
 * reading only. Any other is set to what today's reading says is still missing,
 * which can be less than it remembered (part was copied by hand) or more (files
 * arrived since). True when anything changed.
 */
async function closeStaleWaits(snapshot: Snapshot, c: Candidates): Promise<boolean> {
  if (snapshot.errors.length) return false;
  return serialize(async () => {
    const actions = await listActions();
    let changed = false;
    for (const a of actions) {
      if (a.type !== "archive" || a.status !== "waiting_space") continue;
      const folders = snapshot.dropbox.months.filter((m) => m.key === a.monthKey);
      if (folders.length > 1) continue; // two folders for one month: people sort that out first
      const why = !folders.length
        ? "It is no longer on Dropbox, so there is nothing to copy."
        : c.settled.includes(a.monthKey)
          ? "It is complete on the archive already, so there is nothing left to copy."
          : null;
      if (why) {
        Object.assign(a, { status: "superseded", detail: why, updatedAt: Date.now() });
        changed = true;
        continue;
      }
      const left = c.stillNeeded[a.monthKey];
      if (left != null && left > 0 && left !== (a.params.needBytes ?? a.bytes)) {
        // Something of it is on the archive already when less than all of it is missing.
        a.params = { ...a.params, needBytes: left, ...(left < folders[0].stats!.bytes ? { sizeOnly: true } : {}) };
        changed = true;
      }
    }
    if (changed) await saveActions(actions);
    return changed;
  });
}

/**
 * With a standing rule on, requests of its kind that are still waiting for an OK
 * are the rule's to decide from now on. Left open, each would keep its month out
 * of the rule's reach for good. They are closed here and the months come back as
 * ordinary candidates in this run.
 */
async function handToRules(policy: Policy): Promise<void> {
  if (!standingRuleOn(policy, "dropbox_cleanup") && !standingRuleOn(policy, "qnap_prune")) return;
  await serialize(async () => {
    const actions = await listActions();
    let changed = false;
    for (const a of actions) {
      if (a.status !== "awaiting_approval" || !standingRuleOn(policy, a.type)) continue;
      Object.assign(a, { status: "superseded", detail: "Your standing rule decides this now.", updatedAt: Date.now() });
      changed = true;
    }
    if (changed) await saveActions(actions);
  });
}

/** Turn the plan into action records. In dry-run they're only "planned". */
async function materialize(
  run: Run,
  plan: Plan,
  c: Candidates,
  snap: Snapshot,
  planned: Policy,
  standing: Pick<Standing, "auto" | "forMonth" | "basis"> = { auto: new Set(), forMonth: {}, basis: {} },
): Promise<Action[]> {
  const { auto, forMonth, basis } = standing;
  return serialize(async () => {
    const actions = await listActions();
    // Last run's unstarted suggestions are replaced by this run's.
    for (const a of actions) {
      if (a.status === "planned" || a.status === "held") {
        a.status = "superseded";
        a.updatedAt = Date.now();
      }
    }
    // The scans above can take an hour. Go by the settings as they are now, so a
    // rule or live mode switched off meanwhile approves nothing. A rule's OK also
    // needs the rule to have been standing when the plan was made: one switched on
    // (or live mode switched on) meanwhile starts with the next run.
    const policy = await getPolicy();
    const live = policy.mode === "live";
    // A deletion a standing rule decided needs no one's OK; every other one does.
    const deletion = (candidateId: string, type: ActionType): Pick<Action, "status" | "decidedBy"> =>
      !live
        ? { status: "planned" }
        : auto.has(candidateId) && standingRuleOn(planned, type) && standingRuleOn(policy, type)
          ? { status: "approved", decidedBy: STANDING_RULE }
          : { status: "awaiting_approval" };
    const at = Date.now();
    const created: Action[] = [];
    const add = (a: Omit<Action, "id" | "runId" | "createdAt" | "updatedAt">) => {
      // Where the scan read these paths, not where the settings point by now.
      const full: Action = { ...a, on: placeOf(snap.device), id: randomUUID(), runId: run.id, createdAt: at, updatedAt: at };
      created.push(full);
      actions.unshift(full);
    };
    const archiveByKey = new Map(snap.archive.months.map((m) => [m.key, m]));

    for (const ch of plan.archive) {
      const a = c.archive.find((x) => x.id === ch.candidateId)!;
      add({
        type: "archive",
        monthKey: a.monthKey,
        label: a.label,
        status: live ? "waiting_space" : "planned",
        reason: ch.reason,
        bytes: a.bytes,
        params: {
          dropboxPath: a.dropboxPath,
          destBase: a.destBase,
          destName: a.name,
          sizeOnly: a.bytesAlreadyArchived > 0,
          needBytes: Math.max(0, a.bytes - a.bytesAlreadyArchived),
        },
      });
    }
    for (const ch of plan.hold) {
      const a = c.archive.find((x) => x.id === ch.candidateId)!;
      add({ type: "archive", monthKey: a.monthKey, label: a.label, status: "held", reason: ch.reason, bytes: a.bytes, params: {} });
    }
    for (const ch of plan.dropboxCleanup) {
      const d = c.dropboxCleanup.find((x) => x.id === ch.candidateId)!;
      add({
        type: "dropbox_cleanup",
        monthKey: d.monthKey,
        label: d.label,
        ...deletion(ch.candidateId, "dropbox_cleanup"),
        reason: ch.reason,
        bytes: d.bytes,
        params: { dropboxPath: d.dropboxPath, qnapPath: archiveByKey.get(d.monthKey)?.path },
      });
    }
    for (const ch of plan.archivePrune) {
      const p = c.archivePrune.find((x) => x.id === ch.candidateId)!;
      add({
        type: "qnap_prune",
        monthKey: p.monthKey,
        label: p.label,
        ...deletion(ch.candidateId, "qnap_prune"),
        reason: ch.reason,
        bytes: p.bytes,
        params: {
          qnapPath: p.archivePath,
          // Which month this makes room for, and what that month had at this moment.
          ...(forMonth[ch.candidateId]
            ? { forMonth: forMonth[ch.candidateId], roomBefore: basis[ch.candidateId]?.room, thereBefore: basis[ch.candidateId]?.there }
            : {}),
        },
      });
    }
    for (const ch of plan.cacheClear) {
      const x = c.cacheClear.find((y) => y.id === ch.candidateId)!;
      add({
        type: "cache_clear",
        monthKey: x.monthKey,
        label: x.label,
        status: live ? "awaiting_approval" : "planned",
        reason: ch.reason,
        bytes: x.cacheBytes,
        params: { qnapPath: x.archivePath },
      });
    }
    for (const ch of plan.recycleClear) {
      const r = c.recycleClear.find((y) => y.id === ch.candidateId)!;
      add({
        type: "recycle_clear",
        monthKey: r.monthKey,
        label: r.label,
        status: live ? "awaiting_approval" : "planned",
        reason: ch.reason,
        bytes: r.bytes,
        params: { qnapPath: r.recyclePath },
      });
    }
    const settled = new Set<Action["status"]>(["done", "failed", "denied", "superseded"]);
    await saveActions(actions.filter((a, i) => i < 500 || !settled.has(a.status)));
    return created;
  });
}

function defaultSummary(plan: Plan, c: Candidates, snap: Snapshot, policy: Policy, auto: Set<string> = new Set()): string {
  const parts: string[] = [];
  if (plan.archive.length) parts.push(`Archiving ${plan.archive.length} month(s) to ${snap.device.name}.`);
  const deletions = [...plan.dropboxCleanup, ...plan.archivePrune, ...plan.cacheClear];
  const byRule = deletions.filter((ch) => auto.has(ch.candidateId)).length;
  const asks = deletions.length - byRule;
  const live = policy.mode === "live";
  if (byRule) parts.push(`${byRule} removal(s) ${live ? "are going ahead" : "would go ahead"} under your standing rules.`);
  if (asks) parts.push(`${asks} removal(s) ${live ? "need your OK" : "would be proposed"}.`);
  parts.push(
    `Dropbox has ${humanBytes(snap.dropbox.space.free)} free; ${snap.device.name} has ${humanBytes(snap.archive.space.free)}.`,
  );
  if (!plan.archive.length && !asks && !byRule) parts.push("Nothing to do this week.");
  void c;
  return parts.join(" ");
}

async function notifySummary(run: Run, created: Action[], policy: Policy, needsALook = false) {
  const asks = created.filter((a) => a.status === "awaiting_approval");
  const prefix = policy.mode === "dry-run" ? "[Dry run] " : "";
  await sendPing({
    to: policy.notifyTo,
    title: `${prefix}Storage this week`,
    message: run.summary ?? "",
    level: asks.length || needsALook ? "warn" : "info",
    url: ferryUrl("/autopilot"),
    key: `run-${run.id}`,
  });
  for (const a of asks) await pingApproval(a, policy);
}

const VERB: Record<ActionType, string> = {
  archive: "Archive",
  dropbox_cleanup: "Remove from Dropbox",
  qnap_prune: "Delete from the archive",
  cache_clear: "Clear caches",
  recycle_clear: "Empty from the recycle bin",
};

async function pingApproval(a: Action, policy: Policy) {
  await sendPing({
    to: policy.notifyTo,
    title: `Approve? ${VERB[a.type]}: ${a.label} (${humanBytes(a.bytes)})`,
    message: a.reason,
    level: "warn",
    url: ferryUrl(`/autopilot#${a.id}`),
    key: `approve-${a.id}`,
  });
}

// ---- Requests from people ---------------------------------------------------

/** Someone asked (in Pings) to empty a month out of the recycle bin. This only
 *  creates the approval request; nothing is deleted until they say yes. The
 *  folder must be one the last run actually saw in the recycle bin. */
export async function requestRecycleClear(folder: string, reason: string): Promise<Action> {
  // Look in the recycle bin as it is now, not as the last run saw it.
  const policy = await getPolicy();
  const device = await getDevice(policy.archiveDeviceId);
  if (!device) throw new Error("no archive device configured");
  const inBin = (await recycleMonthsNow(`${device.remote}:${device.share}`)).map((m) => ({
    key: m.key,
    month: m.label,
    folder: m.path,
    bytes: m.stats?.bytes,
  }));
  const want = folder.trim().toLowerCase();
  return serialize(async () => {
    const m = inBin.find((x) => x.folder.toLowerCase() === want || x.month.toLowerCase() === want || x.folder.toLowerCase().endsWith(`/${want}`));
    if (!m || !layout().paths.recycle.test(m.folder)) throw new Error(`"${folder}" isn't in ${device.name}'s recycle bin`);
    const actions = await listActions();
    const open = actions.find((a) => a.type === "recycle_clear" && a.on?.archive === placeOf(device).archive && a.params.qnapPath === m.folder && ["awaiting_approval", "approved", "running"].includes(a.status));
    if (open) return open;
    const at = Date.now();
    const a: Action = {
      id: randomUUID(),
      runId: "request",
      type: "recycle_clear",
      monthKey: m.key ?? m.month,
      label: m.month,
      status: "awaiting_approval",
      reason,
      bytes: m.bytes ?? 0,
      params: { qnapPath: m.folder },
      on: placeOf(device), // the one that was looked at above
      createdAt: at,
      updatedAt: at,
    };
    actions.unshift(a);
    await saveActions(actions);
    return a;
  });
}

// ---- Settings -------------------------------------------------------------

export class PolicyConflict extends Error {}
const OPEN: Action["status"][] = ["waiting_space", "awaiting_approval", "approved", "running", "verifying"];

/** Save settings. An action records a path, not a device, so while one is open the
 *  archive must stay where it is: an approved deletion would run on the new one. */
export async function changePolicy(next: Partial<Policy>): Promise<Policy> {
  return serialize(async () => {
    const before = await getPolicy();
    if (next.archiveDeviceId !== undefined && next.archiveDeviceId !== before.archiveDeviceId) {
      if (!(await getDevice(next.archiveDeviceId))) throw new PolicyConflict("There is no such device.");
      if (now.running) throw new PolicyConflict("Autopilot is running. Change the archive device when it has finished.");
      const open = (await listActions()).filter((a) => OPEN.includes(a.status)).length;
      if (open) throw new PolicyConflict(`${open} action(s) are still open on the current archive device. Finish or decline them first.`);
    }
    // A missed run is counted from here, so a new schedule isn't taken for one.
    const moved = (["weeklyDay", "weeklyHour"] as const).some((k) => next[k] !== undefined && next[k] !== before[k]);
    return savePolicy(moved ? { ...next, scheduleSetAt: Date.now() } : next);
  });
}

// ---- Decisions ------------------------------------------------------------

export async function decide(id: string, decision: "approve" | "deny", who: string): Promise<Action> {
  return serialize(async () => {
    const actions = await listActions();
    const a = actions.find((x) => x.id === id);
    if (!a) throw new Error("no such action");
    if (a.status !== "awaiting_approval") throw new Error(`already ${a.status.replace("_", " ")}`);
    a.status = decision === "approve" ? "approved" : "denied";
    a.decidedBy = who;
    a.updatedAt = Date.now();
    await saveActions(actions);
    return a;
  });
}

// ---- The executor ---------------------------------------------------------

/** Why an approved deletion has to wait, or null when it can start. */
export function waitsFor(a: Action, deletions: Action[], jobs: Job[], archiveFs: string): string | null {
  const other = deletions.find((x) => x.monthKey === a.monthKey);
  if (other) return `Waiting for "${VERB[other.type]}: ${other.label}" to finish first.`;
  const from = a.params.dropboxPath ? `${DROPBOX_FS}${a.params.dropboxPath}` : null;
  const at = a.params.qnapPath ? `${archiveFs}/${a.params.qnapPath}` : null;
  const job = jobs.find((j) => (from && overlaps(j.srcFs, from)) || (at && overlaps(j.dstFs, at)));
  return job ? `Waiting for the transfer of ${job.destName} to finish first.` : null;
}

/** A check that compared nothing is not a pass. If Dropbox answered with an empty
 *  folder where we expected files, purging would delete whatever it failed to
 *  list. Null = couldn't ask; try again next tick. */
async function confirmCheck(a: Action, check: CheckResult): Promise<CheckResult | null> {
  if (!check.ok || a.bytes <= 0) return check;
  try {
    const { checks } = await rc.stats(a.rcGroup);
    return checks > 0 ? check : { ok: false, detail: "the check found no files to compare" };
  } catch {
    return null;
  }
}

/**
 * Moves every open action one step, then returns. Called on a timer, so every
 * step is short: start an engine job, or read a job's status. Nothing here
 * waits for a transfer to finish.
 */
export async function advance(): Promise<void> {
  const policy = await getPolicy();
  // Dry run stops Autopilot acting on its own (starting archives). Something a
  // person asked for and approved still goes ahead in either mode.
  const live = policy.mode === "live";
  const device = await getDevice(policy.archiveDeviceId);
  if (!device) return;
  const archiveFs = `${device.remote}:${device.share}`;
  const pings: (() => Promise<unknown>)[] = [];

  await serialize(async () => {
    const actions = await listActions();
    const jobs = await listJobs();
    let changed = false;
    const set = (a: Action, patch: Partial<Action>) => {
      Object.assign(a, patch, { updatedAt: Date.now() });
      changed = true;
    };
    const fail = (a: Action, detail: string) => {
      set(a, { status: "failed", detail });
      pings.push(() =>
        sendPing({
          to: policy.notifyTo,
          title: `${VERB[a.type]} failed: ${a.label}`,
          message: detail,
          level: "warn",
          url: ferryUrl(`/autopilot#${a.id}`),
          key: `failed-${a.id}`,
        }),
      );
    };
    const done = (a: Action, detail: string) => {
      set(a, { status: "done", detail, phase: undefined, rcJobId: undefined });
      pings.push(() =>
        sendPing({
          to: policy.notifyTo,
          title: `Done: ${VERB[a.type]} ${a.label}`,
          message: detail,
          level: "success",
          url: ferryUrl(`/autopilot#${a.id}`),
          key: `done-${a.id}`,
        }),
      );
    };
    /** How an action's engine job ended, or null while it's still going. */
    const engine = async (a: Action): Promise<Exclude<RcJobState, { state: "running" }> | null> => {
      try {
        const s = await rc.jobState({ jobid: a.rcJobId!, group: a.rcGroup });
        return s.state === "running" ? null : s;
      } catch {
        return null; // can't reach the engine; try again next tick
      }
    };
    const LOST = "the engine lost track of this job (restarted?), so it's unknown how far it got";
    /** For deletions: the reason it failed, or null when it finished cleanly. */
    const problem = (r: Exclude<RcJobState, { state: "running" }>): string | null =>
      r.state === "lost" ? LOST : r.ok ? null : r.error || "no reason given";

    // An action is good only for the Dropbox and archive it was made for. Checked
    // first, for every step, so nothing below can act on another one.
    const here = placeOf(device);
    for (const a of actions) {
      if (!OPEN.includes(a.status) || (a.on?.dropbox === here.dropbox && a.on.archive === here.archive)) continue;
      fail(a, "Stopped: the Dropbox or archive device in the settings isn't the one this was planned for. The next run plans it again.");
    }

    // Archives: one at a time. Dropbox caps the account's throughput, so two in
    // parallel finish no sooner and are twice as likely to trip rate limits.
    for (const a of actions.filter((x) => x.type === "archive" && x.status === "running")) {
      // An interrupted transfer continues as a new one; follow it there.
      const job = latestAttempt(jobs, a.jobId ?? "");
      if (!job) {
        fail(a, "Its transfer record is missing.");
        continue;
      }
      if (job.id !== a.jobId) set(a, { jobId: job.id, detail: `Copying to ${device.name} (continued after an interruption).` });
      if (isOpen(job) || job.verify?.status === "running") continue;
      const moved = movedInAll(jobs, job);
      if (job.status === "paused_space") {
        const left = Math.max(0, (a.params.needBytes ?? a.bytes) - moved);
        // The archive copy changed: the next run must read it, not remember it.
        await forgetScan(scanCacheKey(archiveFs, `${a.params.destBase}/${a.params.destName}`));
        set(a, { status: "waiting_space", detail: job.reason, params: { ...a.params, needBytes: left, sizeOnly: true } });
      } else if (job.status === "done" && job.verify?.status === "passed") {
        await forgetScan(scanCacheKey(archiveFs, `${a.params.destBase}/${a.params.destName}`));
        done(a, `Copied and verified on ${device.name} (${humanBytes(moved)} moved).`);
        // The natural next step, asked for straight away. While the keep-free rule
        // stands, nobody is asked: the month leaves Dropbox when Dropbox needs the room.
        if (!standingRuleOn(policy, "dropbox_cleanup")) {
          const cleanup: Action = {
            id: randomUUID(),
            runId: a.runId,
            type: "dropbox_cleanup",
            monthKey: a.monthKey,
            label: a.label,
            status: "awaiting_approval",
            reason: `${a.label} is now on ${device.name} and verified. Removing it from Dropbox frees ${humanBytes(a.bytes)}. It's checked again, file by file, right before anything is deleted.`,
            bytes: a.bytes,
            params: { dropboxPath: a.params.dropboxPath, qnapPath: `${a.params.destBase}/${a.params.destName}` },
            on: a.on,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          actions.unshift(cleanup);
          pings.push(() => pingApproval(cleanup, policy));
        }
      } else if (job.status === "done") {
        fail(a, `Copied, but verification ${job.verify?.status ?? "didn't run"}: ${job.verify?.detail ?? "no detail"}`);
      } else {
        fail(a, job.reason || job.error || `Transfer ended: ${job.status}`);
      }
    }
    if (live && !actions.some((x) => x.type === "archive" && x.status === "running")) {
      // Oldest month first, and the first one that fits starts. A month too big for
      // what's there doesn't hold up the ones behind it, with one exception: room the
      // make-room rule deleted other months for is that month's, so nothing newer
      // starts ahead of it and takes it.
      const waiting = actions
        .filter((x) => x.type === "archive" && x.status === "waiting_space")
        .sort((x, y) => x.monthKey.localeCompare(y.monthKey) || x.createdAt - y.createdAt);
      // Only while the make-room rule stands: switched off, nothing is held.
      const madeRoomFor = new Set(
        standingRuleOn(policy, "qnap_prune")
          ? actions
              .filter(
                (x) =>
                  x.type === "qnap_prune" &&
                  x.params.forMonth &&
                  (["approved", "verifying", "running"].includes(x.status) || (x.status === "done" && Date.now() - x.updatedAt < HOLD_ROOM_MS)),
              )
              .map((x) => x.params.forMonth!)
          : [],
      );
      let budget: number | undefined;
      for (const next of waiting) {
        // Someone may be copying that month by hand already; two copies would collide.
        const byHand = jobs.find((j) => isOpen(j) && overlaps(j.dstFs, `${archiveFs}/${next.params.destBase}/${next.params.destName}`));
        if (byHand) {
          const detail = `Waiting for the transfer of ${byHand.destName} that's already open.`;
          if (next.detail !== detail) set(next, { detail });
          continue;
        }
        try {
          budget ??= await roomOn(device);
          const need = next.params.needBytes ?? next.bytes;
          // Start only when the whole remaining copy fits; a partial start would
          // hit the ceiling, wait, and restart every tick.
          if (budget >= need) {
            const job = await startJob(next.params.dropboxPath!, device.id, next.params.destName, {
              sourceBytes: next.bytes,
              alreadyThere: Math.max(0, next.bytes - need) || undefined,
              basePath: next.params.destBase,
              sizeOnly: next.params.sizeOnly,
              origin: "autopilot",
            });
            set(next, { status: "running", jobId: job.id, detail: `Copying to ${device.name}.` });
            break;
          }
          const detail = `Waiting for space: needs ${humanBytes(need)}, ${humanBytes(Math.max(0, budget))} available above the reserve.`;
          if (next.detail !== detail) set(next, { detail });
          if (madeRoomFor.has(next.monthKey)) {
            // Say so on the months held back, or their cards would explain nothing.
            const behind = `Waiting behind ${next.label}: the room being made on the archive is for it first.`;
            for (const w of waiting.filter((x) => x.monthKey > next.monthKey && x.detail !== behind)) set(w, { detail: behind });
            break;
          }
        } catch (e) {
          const why = e instanceof Error ? e.message : String(e);
          // Nothing started, so nothing is lost by asking again in a minute.
          if (e instanceof SpaceError || (e instanceof RcError && e.unreachable)) {
            if (next.detail !== why) set(next, { detail: why });
          } else fail(next, why);
          break;
        }
      }
    }

    // Deletions. Each goes: approved -> (verify) -> purge -> done.
    const busyJobs = (await listJobs()).filter((j) => isOpen(j) || j.verify?.status === "running");
    const deleting = (x: Action) => x.type !== "archive" && ["verifying", "running"].includes(x.status);
    for (const a of actions.filter((x) => ["approved", "verifying", "running"].includes(x.status) && x.type !== "archive")) {
      try {
        if (a.status === "approved" || a.phase === "verify") {
          // A standing rule's OK lasts only while the rule is on. Switched off, or
          // back in dry-run, before the purge started: it needs a person instead.
          if (a.decidedBy === STANDING_RULE && !standingRuleOn(policy, a.type)) {
            set(a, {
              status: "awaiting_approval",
              decidedBy: undefined,
              phase: undefined,
              rcJobId: undefined,
              rcGroup: undefined,
              detail: "The rule that chose this was switched off before it started, so it now needs your OK.",
            });
            pings.push(() => pingApproval(a, policy));
            continue;
          }
          const no = refuseDelete(a);
          if (no) {
            fail(a, no);
            continue;
          }
          // One thing at a time per month: a Dropbox removal relies on the archive
          // copy it was checked against, so nothing may be deleting (or still
          // writing) that copy meanwhile. It simply waits its turn.
          const blocked = waitsFor(a, actions.filter((x) => x.id !== a.id && deleting(x)), busyJobs, archiveFs);
          if (blocked) {
            // Mid-check: whatever it finds is about to be out of date. Start over after.
            if (a.status !== "approved") set(a, { status: "approved", phase: undefined, rcJobId: undefined, rcGroup: undefined });
            if (a.detail !== blocked) set(a, { detail: blocked });
            continue;
          }
        }
        if (a.type === "dropbox_cleanup") {
          if (a.status === "approved") {
            // Re-check right before deleting: every Dropbox file must be on the
            // archive at the same size. Anything added since the archive fails it.
            // Only operating-system junk is excused.
            const ref = await rc.checkAsync(
              `${DROPBOX_FS}${a.params.dropboxPath}`,
              `${archiveFs}/${a.params.qnapPath}`,
              { ExcludeRule: JUNK },
              { Checkers: 8 },
            );
            set(a, {
              status: "verifying",
              phase: "verify",
              rcJobId: ref.jobid,
              rcGroup: ref.group,
              verifyTries: (a.verifyTries ?? 0) + 1,
              detail: "Re-verifying against the archive.",
            });
          } else if (a.phase === "verify") {
            // A job without a group predates this check and could be anyone's.
            const r = a.rcGroup ? await engine(a) : ({ state: "lost" } as const);
            if (!r) continue;
            if (r.state === "lost") {
              if ((a.verifyTries ?? 1) >= 3) fail(a, `Not deleted: the check never finished (${LOST}).`);
              else set(a, { status: "approved", phase: undefined, rcJobId: undefined, rcGroup: undefined, detail: "The engine restarted during the check; checking again." });
              continue;
            }
            const check = await confirmCheck(a, readCheck(r));
            if (!check) continue;
            if (!check.ok) {
              // Next run must look at both copies again, not at remembered sizes.
              await forgetScan(scanCacheKey(archiveFs, a.params.qnapPath!));
              fail(a, `Not deleted: the archive copy doesn't match Dropbox (${check.detail}). The next run will offer to copy what's missing.`);
            } else {
              const ref = await rc.purgeAsync(DROPBOX_FS, a.params.dropboxPath!);
              set(a, { status: "running", phase: "purge", rcJobId: ref.jobid, rcGroup: ref.group, detail: "Removing from Dropbox." });
            }
          } else if (a.phase === "purge") {
            const r = await engine(a);
            if (!r) continue;
            const err = problem(r);
            if (err) fail(a, `Dropbox removal failed: ${err}`);
            else done(a, `Removed from Dropbox, freeing ${humanBytes(a.bytes)}. Dropbox keeps deleted files recoverable for a while.`);
          }
        } else if (a.type === "qnap_prune") {
          if (a.status === "approved") {
            const ref = await rc.purgeAsync(archiveFs, a.params.qnapPath!);
            set(a, { status: "running", phase: "purge", rcJobId: ref.jobid, rcGroup: ref.group, detail: `Deleting from ${device.name}.` });
          } else if (a.rcJobId != null) {
            const r = await engine(a);
            if (!r) continue;
            await forgetScan(scanCacheKey(archiveFs, a.params.qnapPath!));
            const err = problem(r);
            if (err) {
              fail(a, `Delete failed: ${err}`);
            } else if (a.phase === "purge") {
              // Many NASes move deletions into a recycle bin, which frees nothing.
              // Empty just this month's copy out of it.
              const bin = layout().recycleBin;
              if (!bin) {
                done(a, `Deleted from ${device.name}, freeing ${humanBytes(a.bytes)}.`);
                continue;
              }
              const recycled = `${bin}/${a.params.qnapPath}`;
              let exists: boolean;
              try {
                const l = await rc.list(archiveFs, recycled.split("/").slice(0, -1).join("/"), { dirsOnly: true, noModTime: true });
                exists = l.list.some((e) => e.Path === recycled);
              } catch (e) {
                if (/not found/i.test(String(e))) exists = false;
                else {
                  // Don't claim space came back when we couldn't look.
                  done(a, `Deleted from ${device.name}, but its recycle bin couldn't be read, so the space may not be free yet.`);
                  continue;
                }
              }
              if (exists) {
                const ref = await rc.purgeAsync(archiveFs, recycled);
                set(a, { phase: "recycle", rcJobId: ref.jobid, rcGroup: ref.group, detail: "Emptying it from the recycle bin." });
              } else {
                done(a, `Deleted from ${device.name}, freeing ${humanBytes(a.bytes)}.`);
              }
            } else if (a.phase === "recycle") {
              done(a, `Deleted from ${device.name} and its recycle bin, freeing ${humanBytes(a.bytes)}.`);
            }
          }
        } else if (a.type === "recycle_clear") {
          // Only ever a path inside the recycle bin (refuseDelete): this empties what was
          // already deleted.
          if (a.status === "approved") {
            const ref = await rc.purgeAsync(archiveFs, a.params.qnapPath!);
            set(a, { status: "running", phase: "purge", rcJobId: ref.jobid, rcGroup: ref.group, detail: "Emptying it from the recycle bin." });
          } else if (a.rcJobId != null) {
            const r = await engine(a);
            if (!r) continue;
            await forgetScan(scanCacheKey(archiveFs, a.params.qnapPath!));
            const err = problem(r);
            if (err) fail(a, `Couldn't empty it: ${err}`);
            else done(a, `Emptied from ${device.name}'s recycle bin, freeing ${humanBytes(a.bytes)}.`);
          }
        } else if (a.type === "cache_clear") {
          if (a.status === "approved") {
            const ref = await rc.deleteAsync(`${archiveFs}/${a.params.qnapPath}`, { FilterRule: cacheFilterRules() });
            set(a, { status: "running", phase: "purge", rcJobId: ref.jobid, rcGroup: ref.group, detail: "Clearing caches." });
          } else if (a.rcJobId != null) {
            const r = await engine(a);
            if (!r) continue;
            await forgetScan(scanCacheKey(archiveFs, a.params.qnapPath!));
            const err = problem(r);
            if (err) fail(a, `Cache clear failed: ${err}`);
            else done(a, `Cleared about ${humanBytes(a.bytes)} of rebuildable caches. They may sit in the recycle bin until it's emptied.`);
          }
        }
      } catch (e) {
        fail(a, e instanceof Error ? e.message : String(e));
      }
    }

    if (changed) await saveActions(actions);
  });

  for (const p of pings) await p();
}
