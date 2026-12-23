import "server-only";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { forgetScan, getScanCache } from "@/lib/autopilot/store";
import { getDevice, type Device } from "@/lib/devices";
import { humanBytes } from "@/lib/format";
import { readJson, writeJson } from "@/lib/jsonfile";
import { progressOf, type Progress } from "@/lib/progress";
import { DROPBOX_FS, rc, statsGroup, readCheck, RcError, type RcJobRef, type RcStats } from "@/lib/rcd";
import { nextRetry } from "@/lib/retry";
import { serializer, shared } from "@/lib/shared";

export type JobStatus =
  | "queued" // waiting for a free slot on its device; starts by itself
  | "running"
  | "done"
  | "error"
  | "stopped" // stopped by a person
  | "paused_space" // hit the free-space ceiling; resumable once there's room
  | "unknown"; // the engine no longer knows this job (see reason)

export interface Job {
  id: string;
  jobid: number; // rclone rc job id (restarts from 1 with the engine; see RcJobRef)
  group?: string; // the engine-side name that proves jobid is still ours
  source: string; // Dropbox path, e.g. "Real Estate/2026/Working Files/WF 5_May"
  deviceId: string;
  deviceName: string;
  destName: string;
  srcFs: string;
  dstFs: string;
  startedAt: number;
  finishedAt?: number;
  status: JobStatus;
  error?: string;
  /** Human-readable explanation of how the job ended. Never leave a stopped job
   *  without one — "interrupted" with no context is useless at 9am. */
  reason?: string;
  /** The space ceiling this run was given, so we can explain what it hit. */
  budgetBytes?: number;
  /** Set when this job was started to continue an earlier one. */
  resumedFrom?: string;
  /** Destination sub-path under the share when it differs from the device default. */
  basePath?: string;
  /** Compare by size only (resuming onto a copy made by another tool, whose
   *  modtimes may not match Dropbox's). */
  sizeOnly?: boolean;
  /** Who started it: a person in the UI, or Autopilot. */
  origin?: "manual" | "autopilot";
  // Last-seen progress, persisted each poll. rclone clears a job's stats group
  // the instant it finishes, so a post-completion poll reads zeros — we keep the
  // last good numbers here so finished jobs still show what they moved.
  bytesDone?: number;
  bytesTotal?: number; // only what rclone has listed so far; see lib/progress.ts
  /** The part of bytesDone in files not finished yet: lost if it's interrupted. */
  bytesInFlight?: number;
  /** The real size of the source folder, measured apart from the copy. */
  sourceBytes?: number;
  sourceFiles?: number;
  /** The engine job measuring it, while that runs. */
  sizing?: RcJobRef;
  /** Bytes of this folder that earlier attempts had already copied. */
  alreadyThere?: number;
  /** Set on an ended transfer Ferry will pick up again by itself, and when. */
  retryAt?: number;
  /** Automatic tries in a row so far (see lib/retry.ts). */
  autoTries?: number;
  /** Queued: don't try to start before this (the engine didn't answer). */
  notBefore?: number;
  // Auto-verify (size-only check) kicked off when the copy finishes successfully.
  verify?: {
    jobid?: number;
    group?: string;
    tries?: number;
    status: "running" | "passed" | "failed" | "error";
    detail?: string;
    startedAt?: number;
    finishedAt?: number;
  };
}

/**
 * What every copy tells rclone, for months of large video files mixed with
 * hundreds of thousands of small ones, from Dropbox to a NAS over SMB. All of
 * these are honoured per call; TPSLimit is NOT (rclone reads it once, when the
 * engine starts), which is why it isn't here.
 */
const COPY_CONFIG = {
  // Files at once. Small files are limited by round trips, so this wants to be
  // above rclone's default of 4; each one is also an SMB connection to the NAS.
  Transfers: 6,
  // Folders compared at once: Dropbox listings and more SMB connections. 8 is
  // rclone's default; the 12 used before, times three copies, was 54 connections.
  Checkers: 8,
  // One stream per file. Splitting a file over SMB means random writes to a RAID
  // of spinning disks, and Dropbox answers bursts with HTML error pages.
  MultiThreadStreams: 1,
  // Tries per file (default 10). A failed file fails the whole transfer, because
  // the rc API ignores rclone's --retries.
  LowLevelRetries: 20,
  // Idle limit per connection, in ns: 10 minutes. rclone's default is 5, exactly
  // as long as Dropbox's rate-limit pause, so a pause killed every waiting SMB
  // connection at the same moment.
  Timeout: 10 * 60 * 1e9,
  // Finish the files in flight when the space ceiling is reached.
  CutoffMode: "SOFT",
};
/** Copies running at once per destination device; the rest queue. One copy nearly
 *  fills the line. The second slot is so a small job needn't wait out a 13-hour one. */
const MAX_COPIES = Math.max(1, Math.floor(Number(process.env.FERRY_MAX_COPIES)) || 2);

/** Files the operating system or Dropbox leaves behind; never worth archiving. */
export const JUNK = [".DS_Store", "._*", ".dropbox", ".dropbox.attr"];
const EXCLUDES = ["*.partial", ...JUNK];
const MAX_VERIFY_TRIES = 3;
const KEEP_ENDED = 200;
const GiB = 1024 * 1024 * 1024;

const FILE = path.join(process.cwd(), "data", "jobs.json");

const readAll = () => readJson<Job[]>(FILE, []);

async function writeAll(jobs: Job[]): Promise<void> {
  let ended = 0;
  await writeJson(
    FILE,
    jobs.filter((j) => isOpen(j) || j.verify?.status === "running" || ++ended <= KEEP_ENDED),
  );
}

/**
 * Everything that reads, changes and writes jobs.json goes through here, one at a
 * time: the tracker, every open browser, the API and Autopilot. Otherwise a
 * transfer started during a poll could vanish from the file while its copy runs.
 */
const serialize = serializer("jobs");
const live = shared<{ at: number; jobs: JobWithLive[] }>("jobs.live", () => ({ at: 0, jobs: [] }));

function change<T>(fn: (jobs: Job[]) => Promise<T>): Promise<T> {
  return serialize(async () => {
    live.at = 0;
    return fn(await readAll());
  });
}

/** Run `fn` with a device's open transfers. None can start, queue or resume until it ends. */
export function withOpenJobs<T>(deviceId: string, fn: (open: Job[]) => Promise<T>): Promise<T> {
  return change((jobs) => fn(jobs.filter((j) => j.deviceId === deviceId && isOpen(j))));
}

export function basename(p: string): string {
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Running, or going to run without anyone doing anything. */
export function isOpen(j: Job): boolean {
  return j.status === "running" || j.status === "queued" || j.retryAt != null;
}

/** The newest attempt continuing this one, however many resumes later. */
export function latestAttempt(jobs: Job[], id: string): Job | undefined {
  let cur = jobs.find((j) => j.id === id);
  for (let next = cur; next; next = jobs.find((j) => j.resumedFrom === cur!.id)) cur = next;
  return cur;
}

/** Bytes in files that made it across whole; the next attempt skips only those. */
const kept = (j: Job) => Math.max(0, (j.bytesDone ?? 0) - (j.bytesInFlight ?? 0));

/** Bytes moved for good by an attempt and all the ones it continues. */
export function movedInAll(jobs: Job[], job: Job): number {
  let sum = 0;
  for (let j: Job | undefined = job; j; j = jobs.find((x) => x.id === j!.resumedFrom)) sum += kept(j);
  return sum;
}

// ---- Starting ---------------------------------------------------------------

export class StartError extends Error {}
/** The device has no room above its reserve: waits for space, not for a retry. */
export class SpaceError extends StartError {}

export interface StartOptions {
  basePath?: string;
  sizeOnly?: boolean;
  origin?: "manual" | "autopilot";
  /** The folder's real size, when the caller has just measured it. */
  sourceBytes?: number;
  alreadyThere?: number;
}

/** Bytes a new copy may write: free space, less the reserve, less what the copies
 *  already running still have to bring. rclone gets a fixed ceiling per copy, so
 *  without the last part two copies would each spend the same free space. */
export async function roomOn(device: Device, jobs?: Job[]): Promise<number> {
  const fs = `${device.remote}:${device.share}`;
  const about = await rc.about(fs).catch(() => rc.about(fs));
  if (about.free == null) throw new StartError(`${device.name} didn't say how much space is free, so nothing was started.`);
  return about.free - device.reserveGiB * GiB - spokenFor(jobs ?? (await readAll()), device.id);
}

/** Bytes the copies now running to a device still have to write there. */
export function spokenFor(jobs: Job[], deviceId: string): number {
  return jobs
    .filter((j) => j.status === "running" && j.deviceId === deviceId)
    .reduce((sum, j) => sum + (progressOf(j).remaining ?? Math.max(0, (j.bytesTotal ?? 0) - (j.bytesDone ?? 0))), 0);
}

/** Hand a job to the engine and mark it running. Throws, leaving it as it was.
 *
 *  Note on the space guard: rclone takes a fixed byte ceiling (`MaxTransfer`), so
 *  the budget is what was free at THIS moment. If someone frees up space mid-run
 *  the ceiling does not grow, and the job stops early with status "paused_space",
 *  which is what Resume is for: it recomputes the budget and continues. */
async function launch(jobs: Job[], job: Job): Promise<void> {
  const device = await getDevice(job.deviceId);
  if (!device) throw new StartError(`unknown device: ${job.deviceId}`);
  const budget = await roomOn(device, jobs);
  if (budget <= 0) {
    throw new SpaceError(`No room on ${device.name}: what's free is needed for its ${device.reserveGiB} GiB reserve and the copies already running.`);
  }
  const config = { ...COPY_CONFIG, MaxTransfer: Math.floor(budget), ...(job.sizeOnly ? { SizeOnly: true } : {}) };
  const ref = await rc.copyAsync(job.srcFs, job.dstFs, config, { ExcludeRule: EXCLUDES });
  Object.assign(job, ref, {
    status: "running",
    startedAt: Date.now(),
    budgetBytes: budget,
    reason: undefined,
    notBefore: undefined,
  } satisfies Partial<Job>);
  if (job.sourceBytes == null) await measure(job);
}

/** Find the folder's real size: from a scan in the last day, or by asking the
 *  engine to add it up alongside the copy. Failing only costs the total. */
async function measure(job: Job): Promise<void> {
  const seen = (await getScanCache().catch(() => null))?.[job.srcFs];
  if (seen && Date.now() - seen.at < 86400_000) {
    job.sourceBytes = seen.stats.bytes;
    job.sourceFiles = seen.stats.count;
    return;
  }
  job.sizing = await rc.sizeAsync(job.srcFs, { ExcludeRule: EXCLUDES }, { Checkers: 4 }).catch(() => undefined);
}

function slotFree(jobs: Job[], deviceId: string): boolean {
  return jobs.filter((j) => j.status === "running" && j.deviceId === deviceId).length < MAX_COPIES;
}

const WAITING = `Waiting for one of the ${MAX_COPIES} transfers to this device to finish. It starts by itself.`;

/** Start a transfer with the space guard + reliability defaults applied, or queue
 *  it when its device is busy enough already. */
export async function startJob(source: string, deviceId: string, destName?: string, opts: StartOptions = {}): Promise<Job> {
  return change((jobs) => start(jobs, source, deviceId, destName, opts));
}

async function start(
  jobs: Job[],
  source: string,
  deviceId: string,
  destName: string | undefined,
  opts: StartOptions,
  resumedFrom?: string,
): Promise<Job> {
  const device = await getDevice(deviceId);
  if (!device) throw new StartError(`unknown device: ${deviceId}`);
  if (!source) throw new StartError("no source folder selected");

  const name = (destName && destName.trim()) || basename(source);
  const basePath = opts.basePath ?? device.basePath;
  const dstFs = `${device.remote}:${device.share}/${basePath ? `${basePath}/` : ""}${name}`;
  // Two copies writing one folder trip over each other's part-written files.
  if (jobs.some((j) => isOpen(j) && j.dstFs.toLowerCase() === dstFs.toLowerCase())) {
    throw new StartError(`A transfer to ${dstFs} is already running or waiting to.`);
  }

  const job: Job = {
    id: randomUUID(),
    jobid: 0,
    source,
    deviceId,
    deviceName: device.name,
    destName: name,
    srcFs: `${DROPBOX_FS}${source}`,
    dstFs,
    startedAt: Date.now(),
    status: "queued",
    reason: WAITING,
    resumedFrom,
    basePath: opts.basePath,
    sizeOnly: opts.sizeOnly || undefined,
    origin: opts.origin ?? "manual",
    sourceBytes: opts.sourceBytes,
    alreadyThere: opts.alreadyThere,
  };
  if (slotFree(jobs, deviceId)) await launch(jobs, job);
  jobs.unshift(job);
  await writeAll(jobs);
  return job;
}

/** Continue a transfer that stopped early. A fresh copy skips what's already
 *  on the destination, so this is a resume in every practical sense — and it
 *  recomputes the space budget against however much room there is now. */
export async function resumeJob(id: string): Promise<Job> {
  return change(async (jobs) => {
    const prev = jobs.find((j) => j.id === id);
    if (!prev) throw new StartError("job not found");
    if (prev.status === "running" || prev.status === "queued") throw new StartError("that transfer is already running");
    // A person got there first. If starting throws, nothing is written and the
    // automatic retry still stands.
    prev.retryAt = undefined;
    return start(jobs, prev.source, prev.deviceId, prev.destName, continuing(prev), prev.id);
  });
}

function continuing(prev: Job): StartOptions {
  return {
    basePath: prev.basePath,
    sizeOnly: prev.sizeOnly,
    origin: prev.origin,
    sourceBytes: prev.sourceBytes,
    alreadyThere: Math.min((prev.alreadyThere ?? 0) + kept(prev), prev.sourceBytes ?? Infinity) || undefined,
  };
}

/** After an engine restart the number may belong to somebody else's job. */
async function stopIfOurs(ref: RcJobRef): Promise<void> {
  if ((await rc.jobState(ref)).state === "running") await rc.jobStop(ref.jobid);
}

/** Stop a transfer, take it out of the queue, or call off its automatic retry. */
export async function stopJob(id: string): Promise<Job | undefined> {
  return change(async (jobs) => {
    const job = jobs.find((j) => j.id === id);
    if (!job || !isOpen(job)) return job;
    if (job.status === "running") {
      // If the engine can't be asked, say so, rather than show "stopped" over a
      // copy that is still going.
      try {
        await stopIfOurs(job);
        if (job.sizing) await stopIfOurs(job.sizing);
        job.sizing = undefined;
      } catch (e) {
        throw new StartError(`Couldn't stop it: the engine didn't answer (${message(e)}).`);
      }
    }
    job.status = "stopped";
    job.finishedAt ??= Date.now();
    job.reason = job.retryAt || job.reason === WAITING ? undefined : job.reason;
    job.retryAt = undefined;
    await writeAll(jobs);
    await forgetScan(job.dstFs);
    return job;
  });
}

// ---- Following ----------------------------------------------------------------

export interface JobWithLive extends Job {
  stats?: RcStats | null;
  progress: Progress;
  /** Set when the engine couldn't be asked, so the numbers are the last known. */
  engineError?: string;
}

export async function listJobs(): Promise<Job[]> {
  return readAll();
}

/** Every transfer, brought up to date with the engine. Answers from the last
 *  look when that was a moment ago, so extra browser tabs cost the engine nothing. */
export async function listJobsWithLive(maxAgeMs = 2500): Promise<JobWithLive[]> {
  return serialize(async () => {
    if (Date.now() - live.at < maxAgeMs) return live.jobs;
    const jobs = await readAll();
    const before = JSON.stringify(jobs);
    const seen = new Map<string, Pick<JobWithLive, "stats" | "engineError">>();
    // Together: each touches only its own job, and one after another a slow engine
    // would hold this lock (and with it Start, Stop and every page) for the sum.
    await Promise.all(jobs.map(async (job) => seen.set(job.id, await follow(job))));
    await runQueue(jobs);
    if (JSON.stringify(jobs) !== before) await writeAll(jobs);
    live.jobs = jobs.map((j) => {
      const s = seen.get(j.id);
      return { ...j, ...s, progress: progressOf(j, s?.stats) };
    });
    live.at = Date.now();
    return live.jobs;
  });
}

/** Bring one job up to date, in place: its size, its copy, then its verify. */
async function follow(job: Job): Promise<Pick<JobWithLive, "stats" | "engineError">> {
  try {
    if (job.sizing) {
      const s = await rc.jobState(job.sizing);
      if (s.state === "finished" && s.ok && typeof s.output.bytes === "number") {
        job.sourceBytes = s.output.bytes;
        job.sourceFiles = Number(s.output.count ?? 0);
      }
      if (s.state !== "running") job.sizing = undefined;
    }
    if (job.verify?.status === "running") await followVerify(job);
    if (job.status !== "running") return {};

    const [status, stats] = await Promise.all([rc.jobState(job), rc.stats(statsGroup(job))]);
    if (status.state === "lost") {
      // The engine no longer knows this job: it restarted, or the job finished
      // while nothing was watching. Either way we lost the ending. Copying again
      // is safe, because existing files are skipped.
      await end(job, "unknown", "Lost track of this transfer: the engine restarted, or it ended while nothing was watching.");
      return {};
    }
    // Keep the high-water marks (bytes are monotonic during a run; a transient
    // rate-limited poll can return 0, so never let the numbers go backwards).
    job.bytesDone = Math.max(job.bytesDone ?? 0, stats.bytes ?? 0);
    job.bytesTotal = Math.max(job.bytesTotal ?? 0, stats.totalBytes ?? 0);
    job.bytesInFlight = (stats.transferring ?? []).reduce((sum, t) => sum + (t.bytes ?? 0), 0) || undefined;
    if (status.state === "running") return { stats };

    if (status.ok) {
      await end(job, "done");
      job.verify = await startVerify(job);
    } else if (/max transfer/i.test(status.error)) {
      // Hitting the space ceiling is not a failure — the guard did its job. It
      // reads as an error from rclone, so translate it into something a person
      // can act on.
      const had = job.budgetBytes ? ` (it had ${humanBytes(job.budgetBytes)} to use when it started)` : "";
      await end(job, "paused_space", `Stopped at the free-space limit for ${job.deviceName}${had}. Free up space, then Resume.`);
    } else {
      job.error = status.error || undefined;
      await end(job, "error", status.error || "Ended with an error.");
    }
    return { stats };
  } catch (e) {
    return { stats: null, engineError: message(e) }; // a later poll retries
  }
}

async function end(job: Job, status: JobStatus, reason?: string): Promise<void> {
  job.status = status;
  job.reason = reason;
  job.finishedAt = Date.now();
  const retry = nextRetry(job);
  if (retry) {
    job.retryAt = Date.now() + retry.delayMs;
    job.autoTries = retry.tries;
  } else if (status === "unknown" || (status === "error" && job.autoTries)) {
    job.reason = `${reason} Ferry has tried ${job.autoTries ?? 0} times by itself; it needs a look. Resume is safe: it skips files already copied.`;
  }
  // Whatever Autopilot remembers about the destination is out of date now.
  await forgetScan(job.dstFs);
}

/** Start (or restart) the size-only comparison. Same exclusions as the copy:
 *  files we chose not to copy are not missing. */
async function startVerify(job: Job): Promise<Job["verify"]> {
  const tries = (job.verify?.tries ?? 0) + 1;
  try {
    const ref = await rc.checkAsync(job.srcFs, job.dstFs, { ExcludeRule: EXCLUDES }, { Checkers: 8 });
    return { ...ref, tries, status: "running", startedAt: Date.now() };
  } catch (e) {
    // Not an answer about the files: stay "running" without a job, and ask again.
    if (e instanceof RcError && e.unreachable) return { tries: tries - 1, status: "running", startedAt: Date.now() };
    return { tries, status: "error", detail: message(e) };
  }
}

async function followVerify(job: Job): Promise<void> {
  const v = job.verify!;
  const s = v.jobid ? await rc.jobState({ jobid: v.jobid, group: v.group }) : ({ state: "lost" } as const);
  if (s.state === "running") return;
  if (s.state === "lost") {
    // The engine restarted mid-check. We don't know the answer, so ask again.
    job.verify =
      (v.tries ?? 1) < MAX_VERIFY_TRIES || !v.jobid
        ? await startVerify(job)
        : { ...v, status: "error", detail: "The engine kept losing the check.", finishedAt: Date.now() };
    return;
  }
  const r = readCheck(s);
  job.verify = { ...v, status: r.ok ? "passed" : "failed", detail: r.detail || undefined, finishedAt: Date.now() };
}

/** Put due retries in the queue, then start what fits, oldest first. */
async function runQueue(jobs: Job[]): Promise<void> {
  const now = Date.now();
  for (const prev of jobs.filter((j) => j.retryAt != null && j.retryAt <= now)) {
    prev.retryAt = undefined;
    if (jobs.some((j) => j.resumedFrom === prev.id)) continue;
    const next: Job = {
      id: randomUUID(),
      jobid: 0,
      source: prev.source,
      deviceId: prev.deviceId,
      deviceName: prev.deviceName,
      destName: prev.destName,
      srcFs: prev.srcFs,
      dstFs: prev.dstFs, // exactly where it was going, whatever the device says now
      startedAt: now,
      status: "queued",
      reason: WAITING,
      resumedFrom: prev.id,
      autoTries: prev.autoTries,
      ...continuing(prev),
    };
    jobs.unshift(next);
  }
  const waiting = jobs.filter((j) => j.status === "queued" && (j.notBefore ?? 0) <= now).sort((a, b) => a.startedAt - b.startedAt);
  // Devices the engine gave no answer for in this round. Asking again for each
  // transfer waiting on one would cost a full timeout every time.
  const silent = new Map<string, string>();
  const wait = (job: Job, why: string) => {
    job.notBefore = Date.now() + 60_000;
    job.reason = `Waiting for the engine: ${why}`;
  };
  for (const job of waiting) {
    const why = silent.get(job.deviceId);
    if (why != null) {
      wait(job, why);
      continue;
    }
    if (!slotFree(jobs, job.deviceId)) continue;
    try {
      await launch(jobs, job);
    } catch (e) {
      if (e instanceof RcError && e.unreachable) {
        // The engine is down, which says nothing about this transfer: keep its
        // place and don't count it as a try.
        silent.set(job.deviceId, message(e));
        wait(job, message(e));
      } else if (e instanceof SpaceError) {
        await end(job, "paused_space", `${message(e)} Free up space, then Resume.`);
      } else {
        job.error = message(e);
        await end(job, "error", message(e));
      }
    }
    await writeAll(jobs); // a started copy must be on record before anything else can fail
  }
}
