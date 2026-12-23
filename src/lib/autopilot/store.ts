import "server-only";
import path from "node:path";
import { readJson, writeJson } from "@/lib/jsonfile";
import { serializer } from "@/lib/shared";

/**
 * Autopilot's state on disk, in data/autopilot/. Plain JSON like the rest of
 * Ferry: small, inspectable with cat, and it survives restarts and redeploys.
 */

const DIR = path.join(process.cwd(), "data", "autopilot");

const read = <T>(name: string, fallback: T): Promise<T> => readJson<T>(path.join(DIR, name), fallback);
const write = (name: string, value: unknown): Promise<void> => writeJson(path.join(DIR, name), value);

// All read-modify-write of Autopilot state goes through one queue: the weekly
// run, the executor tick and people clicking Approve all touch actions.json.
export const serialize = serializer("autopilot");

// ---- Policy ---------------------------------------------------------------

export interface Policy {
  /** "dry-run" plans and reports but never moves or deletes anything. */
  mode: "dry-run" | "live";
  /** Archive a month once it is this many months back (1 = last month). */
  archiveAfterMonths: number;
  /** Never offer to delete a month until this many months after it ended. */
  minKeepMonths: number;
  /** Months past this are flagged as removable, but only removed when space is needed. */
  targetKeepMonths: number;
  /** Don't clear cache folders out of months younger than this. */
  cacheClearAfterMonths: number;
  /** A month with Dropbox edits this recent is treated as still in progress. */
  activeWithinDays: number;
  /** Weekly run, in the office's time zone. 0 = Sunday. */
  weeklyDay: number;
  weeklyHour: number;
  /** When the day or hour was last changed. 0 = never. */
  scheduleSetAt: number;
  timeZone: string;
  /** Pings display name (or peer id) that gets summaries and approval requests. */
  notifyTo: string;
  /** The destination device the archive lives on. "" until one is chosen: Autopilot then does nothing. */
  archiveDeviceId: string;
  /** Standing rule: keep this much free on Dropbox, in TB as Ferry and Dropbox show
   *  them (1 TB = 1024 GB). When it has less, the oldest months verified on the
   *  archive leave Dropbox without asking, as few as it takes, and no other Dropbox
   *  removal is offered. 0 = ask every time. */
  dropboxKeepFreeTB: number;
  /** Standing rule: when new months don't fit on the archive, delete its oldest
   *  months (never inside the 6-month promise) without asking, as few as it takes. */
  autoPruneArchive: boolean;
}

export const DEFAULT_POLICY: Policy = {
  mode: "dry-run",
  archiveAfterMonths: 1,
  minKeepMonths: 6,
  targetKeepMonths: 12,
  cacheClearAfterMonths: 3,
  activeWithinDays: 7,
  weeklyDay: 0,
  weeklyHour: 22,
  scheduleSetAt: 0,
  timeZone: process.env.FERRY_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  notifyTo: process.env.FERRY_NOTIFY_TO || "",
  archiveDeviceId: process.env.FERRY_ARCHIVE_DEVICE || "",
  dropboxKeepFreeTB: 0,
  autoPruneArchive: false,
};

// The client promise. Code enforces this whatever the saved policy says.
export const HARD_MIN_KEEP_MONTHS = 6;

/** Who "decided" a deletion that a standing rule approved. */
export const STANDING_RULE = "your standing rule";

/**
 * The make-room rule deletes archive months for good, with nobody looking. It stays
 * locked until it has passed an independent review with no open findings: locked,
 * the setting reads as off wherever the policy is loaded and can't be saved as on,
 * and every deletion from the archive asks first. Unlocking is a deliberate act on
 * the server (FERRY_MAKE_ROOM_RULE=on in Ferry's environment), not a click.
 */
export function makeRoomRuleAvailable(): boolean {
  return process.env.FERRY_MAKE_ROOM_RULE === "on";
}

/** Whether the standing rule for this kind of deletion is on right now. Only then
 *  may a deletion go ahead without a person's OK. */
export function standingRuleOn(policy: Pick<Policy, "mode" | "dropboxKeepFreeTB" | "autoPruneArchive">, type: ActionType): boolean {
  if (policy.mode !== "live") return false;
  if (type === "dropbox_cleanup") return policy.dropboxKeepFreeTB > 0;
  if (type === "qnap_prune") return policy.autoPruneArchive === true && makeRoomRuleAvailable();
  return false;
}

export async function getPolicy(): Promise<Policy> {
  const saved = await read<Partial<Policy>>("policy.json", {});
  const p = { ...DEFAULT_POLICY, ...saved };
  p.minKeepMonths = Math.max(HARD_MIN_KEEP_MONTHS, p.minKeepMonths);
  if (!makeRoomRuleAvailable()) p.autoPruneArchive = false;
  return p;
}

export async function savePolicy(next: Partial<Policy>): Promise<Policy> {
  const merged = { ...(await getPolicy()), ...next };
  merged.minKeepMonths = Math.max(HARD_MIN_KEEP_MONTHS, merged.minKeepMonths);
  if (!makeRoomRuleAvailable()) merged.autoPruneArchive = false;
  await write("policy.json", merged);
  return merged;
}

// ---- Actions --------------------------------------------------------------

export type ActionType = "archive" | "dropbox_cleanup" | "qnap_prune" | "cache_clear" | "recycle_clear";

export type ActionStatus =
  | "planned" // dry run: what it would have done
  | "held" // the planner chose to wait, with a reason
  | "waiting_space" // archive that fits once space is freed
  | "awaiting_approval"
  | "approved"
  | "denied"
  | "running"
  | "verifying"
  | "done"
  | "failed"
  | "superseded"; // a newer run replaced this proposal

export interface Place {
  dropbox: string;
  archive: string;
}

export interface Action {
  id: string;
  runId: string;
  type: ActionType;
  monthKey: string;
  label: string; // "Aug 2026"
  status: ActionStatus;
  /** The planner's reason, in plain English. */
  reason: string;
  /** What happened, for anything past planning. */
  detail?: string;
  bytes: number;
  /** Everything needed to carry it out. */
  params: {
    dropboxPath?: string;
    destBase?: string; // archive: sub-path under the share
    destName?: string;
    sizeOnly?: boolean;
    needBytes?: number; // archive: what's left to copy
    qnapPath?: string; // prune / cache clear / recycle clear, relative to the share
    forMonth?: string; // prune by the make-room rule: the month it makes room for
    roomBefore?: number; // ...the room that month had on the archive when this was chosen
    thereBefore?: number; // ...and the bytes it already had there
  };
  /** Which Dropbox and which archive those paths are on (placeOf). The settings can
   *  change after a person said yes; the same path elsewhere is somebody else's data. */
  on?: Place;
  jobId?: string; // Ferry transfer (archive)
  rcJobId?: number; // engine job (verify, purge, delete)
  rcGroup?: string; // proves rcJobId is still ours after an engine restart
  verifyTries?: number;
  phase?: "verify" | "purge" | "recycle";
  decidedBy?: string;
  createdAt: number;
  updatedAt: number;
}

export async function listActions(): Promise<Action[]> {
  return read<Action[]>("actions.json", []);
}

export async function saveActions(actions: Action[]): Promise<void> {
  await write("actions.json", actions);
}

// ---- Runs -----------------------------------------------------------------

export interface Anomaly {
  severity: "info" | "warn";
  message: string;
}

export interface Run {
  id: string;
  startedAt: number;
  finishedAt?: number;
  trigger: "schedule" | "manual";
  mode: Policy["mode"];
  status: "running" | "done" | "error";
  error?: string;
  planner: "claude" | "rules"; // "rules" = Claude unavailable, deterministic fallback
  plannerNote?: string;
  summary?: string;
  forecast?: string;
  anomalies?: Anomaly[];
  /** Guardrail rejections: anything the planner proposed that the rules refused. */
  rejected?: string[];
  space?: { dropbox?: SpaceInfo; archive?: SpaceInfo };
  /** Every month folder seen this run, so later questions can be answered
   *  without rescanning. */
  inventory?: { dropbox: MonthSummary[]; archive: MonthSummary[]; recycle?: MonthSummary[] };
  usage?: { inputTokens: number; outputTokens: number; model: string };
}

export interface MonthSummary {
  key?: string; // "2026-07"
  month: string; // "Jul 2026"
  folder: string;
  bytes?: number;
  files?: number;
  newestEdit?: string;
  cacheBytes?: number;
}

export interface SpaceInfo {
  total?: number;
  used?: number;
  free?: number;
}

export async function listRuns(): Promise<Run[]> {
  return read<Run[]>("runs.json", []);
}

export async function saveRun(run: Run): Promise<void> {
  const runs = await listRuns();
  const i = runs.findIndex((r) => r.id === run.id);
  if (i >= 0) runs[i] = run;
  else runs.unshift(run);
  await write("runs.json", runs.slice(0, 60));
}

// ---- Scan cache -----------------------------------------------------------

export interface FolderStats {
  bytes: number;
  count: number;
  newestModTime?: string;
  cacheBytes: number;
  cacheCount: number;
  /** Bytes by kind: video, raw, photo, project, cache, other. */
  byKind: Record<string, number>;
}

type ScanCache = Record<string, { stats: FolderStats; at: number }>;

// Its own queue: a weekly scan runs for a long time while transfers finish and
// drop entries, and neither may write back a stale copy of the other's work.
const scanQueue = serializer("scan-cache");
const SCAN_KEEP_MS = 120 * 86400_000;

export async function getScanCache(): Promise<ScanCache> {
  return read<ScanCache>("scan-cache.json", {});
}

export async function rememberScan(key: string, stats: FolderStats): Promise<void> {
  await scanQueue(async () => {
    const cache = await getScanCache();
    cache[key] = { stats, at: Date.now() };
    // Folders that no longer exist would otherwise stay here forever.
    for (const [k, v] of Object.entries(cache)) if (Date.now() - v.at > SCAN_KEEP_MS) delete cache[k];
    await write("scan-cache.json", cache);
  });
}

export async function forgetScan(key: string): Promise<void> {
  await scanQueue(async () => {
    const cache = await getScanCache();
    if (!(key in cache)) return;
    delete cache[key];
    await write("scan-cache.json", cache);
  });
}

// ---- Scheduler bookkeeping ------------------------------------------------

export async function getLastScheduledRun(): Promise<number> {
  return (await read<{ at: number }>("schedule.json", { at: 0 })).at;
}

export async function setLastScheduledRun(at: number): Promise<void> {
  await write("schedule.json", { at });
}
