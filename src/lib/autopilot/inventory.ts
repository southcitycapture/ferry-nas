import "server-only";
import { DROPBOX_FS, fsAt, rc, type RcEntry } from "@/lib/rcd";
import { getDevice, type Device } from "@/lib/devices";
import { layout, type YearFolder } from "@/lib/autopilot/layout";
import { monthKey, monthLabel, monthsAgo, parseMonthFolder, type MonthRef } from "@/lib/autopilot/months";
import { getScanCache, rememberScan, type FolderStats, type SpaceInfo } from "@/lib/autopilot/store";

/**
 * A snapshot of both tiers: every month folder on Dropbox and on the archive
 * device, with sizes, file counts, newest edit and a by-kind breakdown, plus
 * free space. This is what the rules and the planner reason over.
 */

export { DROPBOX_FS };
// Scans are background work: keep them well under Dropbox's rate limit so they
// never push a transfer (or the team's own syncing) into a 5-minute backoff.
// Checkers is the number of folders listed at once, and the only brake there is
// per call: rclone reads --tpslimit once at startup and ignores it here.
const GENTLE = { Checkers: 4 };

export interface MonthFolder extends MonthRef {
  key: string;
  label: string;
  name: string; // "WF 7_Jul"
  path: string; // relative to the tier's fs root
  stats?: FolderStats;
  /** When stats were read; archive scans are cached because archived months don't change. */
  scannedAt?: number;
}

export interface Snapshot {
  takenAt: number;
  device: Device;
  archiveFs: string; // "qnap:Storage"
  dropbox: { space: SpaceInfo; months: MonthFolder[]; otherYears: string[] };
  archive: { space: SpaceInfo; months: MonthFolder[] };
  /** Month folders sitting in the NAS's recycle bin: deleted, but still using space. */
  recycle: { months: MonthFolder[] };
  errors: string[];
}

// Files that can be rebuilt, so clearing them from an archived month loses
// nothing a client would ever ask for. Matched on a path segment or extension.
export const CACHE_DIRS = [
  "Adobe Premiere Pro Audio Previews",
  "Adobe Premiere Pro Video Previews",
  "Adobe Premiere Pro Auto-Save",
  "Adobe After Effects Auto-Save",
  "Media Cache Files",
  "Media Cache",
];
export const CACHE_EXTS = [".cfa", ".pek", ".ims"];

/** The same set as rclone filter rules, for clearing them. */
export function cacheFilterRules(): string[] {
  return [
    ...CACHE_DIRS.map((d) => `+ **/${d}/**`),
    ...CACHE_EXTS.map((e) => `+ *${e}`),
    "- **",
  ];
}

const KINDS: Record<string, string[]> = {
  video: [".mp4", ".mov", ".mxf", ".braw", ".r3d", ".insv", ".mts", ".m4v", ".avi", ".lrv"],
  raw: [".cr2", ".cr3", ".arw", ".nef", ".dng", ".raf", ".orf", ".rw2"],
  photo: [".jpg", ".jpeg", ".png", ".heic", ".tif", ".tiff", ".psd", ".psb"],
  project: [".prproj", ".aep", ".drp", ".fcpxml", ".lrcat", ".xmp", ".prin"],
};

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i).toLowerCase() : "";
}

function isCache(path: string): boolean {
  const segs = path.split("/");
  return segs.some((s) => CACHE_DIRS.includes(s)) || CACHE_EXTS.includes(extOf(path));
}

function kindOf(entry: RcEntry): string {
  if (isCache(entry.Path)) return "cache";
  const ext = extOf(entry.Name);
  for (const [kind, exts] of Object.entries(KINDS)) if (exts.includes(ext)) return kind;
  return "other";
}

const ENOUGH_PIECES = 100;
const MAX_SPLIT_DEPTH = 4;

/** Do something for each folder, several at once, sharing GENTLE's number of listings
 *  between them. Stops at the first failure, once nothing is left running. */
async function eachGently(folders: string[], visit: (folder: string, config: typeof GENTLE) => Promise<void>): Promise<void> {
  const lanes = Math.min(GENTLE.Checkers, folders.length);
  if (!lanes) return;
  const config = { Checkers: Math.floor(GENTLE.Checkers / lanes) };
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (next < folders.length && !failed) {
      try {
        await visit(folders[next++], config);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  const ended = await Promise.allSettled(Array.from({ length: lanes }, lane));
  for (const r of ended) if (r.status === "rejected") throw r.reason;
}

/**
 * Walk a folder once and summarise it, in pieces. The engine
 * answers a listing in one piece and both ends hold all of it, which for a month of
 * 450,000 files is a reply of 100 MB. If any piece can't be read the scan fails: a
 * month that was partly read must never pass for a smaller one.
 */
export async function scanFolder(fsName: string, path: string): Promise<FolderStats> {
  const stats: FolderStats = { bytes: 0, count: 0, cacheBytes: 0, cacheCount: 0, byKind: {} };
  let newest = 0;
  const add = (e: RcEntry) => {
    const size = Math.max(0, e.Size ?? 0);
    stats.bytes += size;
    stats.count += 1;
    const kind = kindOf(e);
    stats.byKind[kind] = (stats.byKind[kind] ?? 0) + size;
    if (kind === "cache") {
      stats.cacheBytes += size;
      stats.cacheCount += 1;
    }
    const t = Date.parse(e.ModTime);
    if (Number.isFinite(t) && t > newest) newest = t;
  };

  // Go down level by level until there are enough pieces for each to be small; a
  // month can be a handful of folders with everything in one of them. Every folder
  // is still listed exactly once.
  let pieces = [path];
  for (let depth = 0; depth < MAX_SPLIT_DEPTH && pieces.length > 0 && pieces.length < ENOUGH_PIECES; depth++) {
    const below: string[] = [];
    await eachGently(pieces, async (folder, config) => {
      const { list } = await rc.list(fsName, folder, { noMimeType: true }, config);
      for (const e of list) {
        if (e.IsDir) below.push(e.Path);
        else add(e);
      }
    });
    pieces = below;
  }
  await eachGently(pieces, async (folder, config) => {
    const { list } = await rc.list(fsName, folder, { recurse: true, filesOnly: true, noMimeType: true }, config);
    for (const e of list) if (!e.IsDir) add(e);
  });
  if (newest) stats.newestModTime = new Date(newest).toISOString();
  return stats;
}

async function listDirs(fsName: string, path: string): Promise<RcEntry[]> {
  const { list } = await rc.list(fsName, path, { dirsOnly: true, noModTime: true, noMimeType: true }, GENTLE);
  return list.filter((e) => e.IsDir);
}

async function space(fsName: string): Promise<SpaceInfo> {
  const a = await rc.about(fsName);
  return { total: a.total, used: a.used, free: a.free };
}

/** The year folders on one side, wherever the layout puts them. */
async function yearFolders(fsName: string, where: YearFolder, root = ""): Promise<{ year: number; path: string }[]> {
  const parent = [root, where.parent].filter(Boolean).join("/");
  const found: { year: number; path: string }[] = [];
  for (const d of await listDirs(fsName, parent)) {
    const m = where.name.exec(d.Name);
    if (m) found.push({ year: Number(m[1]), path: d.Path });
  }
  return found;
}

/** Dropbox: the month folders in every year's folder (FERRY_DROPBOX_MONTHS). */
async function findDropboxMonths(errors: string[]): Promise<{ months: MonthFolder[]; otherYears: string[] }> {
  const months: MonthFolder[] = [];
  const otherYears: string[] = [];
  const where = layout().dropbox;
  for (const { year, path } of await yearFolders(DROPBOX_FS, where)) {
    let found = 0;
    try {
      for (const d of await listDirs(DROPBOX_FS, where.rest ? `${path}/${where.rest}` : path)) {
        const month = parseMonthFolder(d.Name);
        if (!month) continue;
        const ref = { year, month };
        months.push({ ...ref, key: monthKey(ref), label: monthLabel(ref), name: d.Name, path: d.Path });
        found++;
      }
    } catch (e) {
      // No such folder that year is normal. Anything else means a whole
      // year of months is missing from this run, which has to be said.
      if (!/not found/i.test(String(e))) {
        errors.push(`Dropbox ${path}: ${short(e)}`);
        continue;
      }
    }
    // A year that doesn't follow the month layout is still worth knowing about:
    // it's space Autopilot can't manage.
    if (!found) otherYears.push(path);
  }
  return { months, otherYears };
}

/** Archive: the year's folder (FERRY_ARCHIVE_YEAR), then month folders up to three
 *  levels down: some years may be nested, others flat. */
async function findArchiveMonths(fsName: string, root = ""): Promise<MonthFolder[]> {
  const months: MonthFolder[] = [];
  const walk = async (path: string, year: number, depth: number) => {
    for (const d of await listDirs(fsName, path)) {
      const month = parseMonthFolder(d.Name);
      if (month) {
        const ref = { year, month };
        months.push({ ...ref, key: monthKey(ref), label: monthLabel(ref), name: d.Name, path: d.Path });
      } else if (depth < 3 && !d.Name.startsWith("@") && d.Name !== layout().recycleBin) {
        await walk(d.Path, year, depth + 1);
      }
    }
  };
  for (const y of await yearFolders(fsName, layout().archive, root)) await walk(y.path, y.year, 1);
  return months;
}

/** Month folders in the NAS's recycle bin, which keeps them at their original path. */
async function findRecycledMonths(archiveFs: string): Promise<MonthFolder[]> {
  const bin = layout().recycleBin;
  if (!bin) return [];
  try {
    return await findArchiveMonths(archiveFs, bin);
  } catch (e) {
    if (/not found/i.test(String(e))) return []; // nothing was ever deleted
    throw e;
  }
}

/** What's in the archive device's recycle bin right now, sized. For requests
 *  that can't wait for the next run. */
export async function recycleMonthsNow(archiveFs: string): Promise<MonthFolder[]> {
  const months = await findRecycledMonths(archiveFs);
  for (const m of months) {
    const s = await rc.size(archiveFs, m.path);
    m.stats = { bytes: s.bytes, count: s.count, cacheBytes: 0, cacheCount: 0, byKind: {} };
  }
  return months;
}

/** One line for a person: Dropbox sometimes answers with a whole HTML error page. */
function short(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const title = /<title>([^<]+)<\/title>/i.exec(msg)?.[1];
  if (title) return `${title.trim()} (Dropbox had a server error; usually temporary)`;
  return msg.replace(/\s+/g, " ").slice(0, 240);
}

const ARCHIVE_SCAN_TTL = 30 * 24 * 3600 * 1000;
const DROPBOX_REUSE_MS = 28 * 24 * 3600 * 1000;

/** Sizes that match within a sliver: enough to propose something, never enough to
 *  delete. The executor compares file by file for that. */
export function isArchived(db: MonthFolder, ar: MonthFolder | undefined): boolean {
  if (!ar?.stats || !db.stats) return false;
  return ar.stats.bytes >= db.stats.bytes * 0.995 && ar.stats.count >= db.stats.count * 0.99;
}

/**
 * Whether last time's scan of a Dropbox month will do. Dropbox can't say "nothing
 * changed in here" through rclone, so a fresh look costs one request per folder.
 *
 * It is skipped only for a month that is three or more months old and already on
 * the archive. All the rules can do with such a month is offer to remove it from
 * Dropbox, and that is compared file by file before anything is deleted, so an
 * old size can't cause a wrong decision; at worst a late addition is noticed up
 * to four weeks later. A month still to be archived is always read fresh: whether
 * it's being edited decides if it's held back.
 */
export function canReuseDropboxScan(
  m: MonthFolder,
  hit: { stats: FolderStats; at: number } | undefined,
  archived: MonthFolder | undefined,
  failedCheck: boolean,
  now = new Date(),
): boolean {
  if (!hit || failedCheck || monthsAgo(m, now) < 3) return false;
  return now.getTime() - hit.at < DROPBOX_REUSE_MS && isArchived({ ...m, stats: hit.stats }, archived);
}

export interface SnapshotOptions {
  /** Month keys on Dropbox that need a full scan (the ones rules might act on).
   *  Others get a cheaper size-only read. */
  dropboxDetail?: (m: MonthFolder) => boolean;
  /** Months whose last comparison with the archive failed: always read fresh. */
  failedCheck?: (key: string) => boolean;
  /** Never reuse an earlier Dropbox scan. For when a rule may remove a month without
   *  anyone looking: "was it edited this week" must come from today, not from a month ago. */
  freshDropbox?: boolean;
  /** Read every archive month again, whatever was remembered. For when a rule may
   *  delete one unasked: "was the copy changed lately", and "how much of the new
   *  month is already there", have to be today's answers. */
  freshArchive?: boolean;
  onProgress?: (msg: string) => void;
}

export async function takeSnapshot(archiveDeviceId: string, opts: SnapshotOptions = {}): Promise<Snapshot> {
  const device = await getDevice(archiveDeviceId);
  if (!device) throw new Error(archiveDeviceId ? `archive device "${archiveDeviceId}" not found` : "Choose the archive device under Rules on the Autopilot page first.");
  const archiveFs = `${device.remote}:${device.share}`;
  const errors: string[] = [];
  const say = opts.onProgress ?? (() => {});

  const [dbSpace, arSpace] = await Promise.all([
    space(DROPBOX_FS).catch((e) => (errors.push(`Dropbox space: ${String(e)}`), {} as SpaceInfo)),
    space(archiveFs).catch((e) => (errors.push(`${device.name} space: ${String(e)}`), {} as SpaceInfo)),
  ]);

  say("listing month folders");
  const { months: dbMonths, otherYears } = await findDropboxMonths(errors);
  const { parent } = layout().archive;
  const arMonths = await findArchiveMonths(archiveFs).catch((e) => {
    // A new archive has no folder yet. Said as an error, because a mistyped setting
    // looks the same, and the standing rules act on nothing while there is one.
    if (!parent || !/not found/i.test(String(e))) throw e;
    errors.push(`${device.name}: there is no "${parent}" folder yet (FERRY_ARCHIVE_YEAR)`);
    return [] as MonthFolder[];
  });
  const rcMonths = await findRecycledMonths(archiveFs).catch((e) => {
    errors.push(`${device.name} recycle bin: ${short(e)}`);
    return [] as MonthFolder[];
  });

  // The archive first: what it holds decides which Dropbox months need reading.
  // Archived months only change when Autopilot changes them (and then it drops
  // the cache entry), so a month's scan is reused for 30 days.
  const cache = await getScanCache();
  for (const m of [...arMonths, ...rcMonths]) {
    const ck = scanCacheKey(archiveFs, m.path);
    const hit = cache[ck];
    if (hit && Date.now() - hit.at < ARCHIVE_SCAN_TTL && !opts.freshArchive) {
      m.stats = hit.stats;
      m.scannedAt = hit.at;
      continue;
    }
    say(`scanning ${device.name} ${rcMonths.includes(m) ? "recycle bin " : ""}${m.label}`);
    try {
      m.stats = await scanFolder(archiveFs, m.path);
      m.scannedAt = Date.now();
      await rememberScan(ck, m.stats);
    } catch (e) {
      errors.push(`${device.name} ${m.label}: ${short(e)}`);
    }
  }

  // Dropbox changes under us, so it's read fresh wherever that can matter.
  const archiveByKey = new Map(arMonths.map((m) => [m.key, m]));
  for (const m of dbMonths) {
    const ck = scanCacheKey(DROPBOX_FS, m.path);
    const hit = cache[ck];
    if (!opts.freshDropbox && canReuseDropboxScan(m, hit, archiveByKey.get(m.key), !!opts.failedCheck?.(m.key))) {
      m.stats = hit.stats;
      m.scannedAt = hit.at;
      continue;
    }
    say(`scanning Dropbox ${m.label}`);
    try {
      if (!opts.dropboxDetail || opts.dropboxDetail(m)) {
        m.stats = await scanFolder(DROPBOX_FS, m.path);
        await rememberScan(ck, m.stats);
      } else {
        const s = await rc.size(DROPBOX_FS, m.path, GENTLE);
        m.stats = { bytes: s.bytes, count: s.count, cacheBytes: 0, cacheCount: 0, byKind: {} };
      }
      m.scannedAt = Date.now();
    } catch (e) {
      errors.push(`Dropbox ${m.label}: ${short(e)}`);
    }
  }

  const byAge = (a: MonthFolder, b: MonthFolder) => a.year * 12 + a.month - (b.year * 12 + b.month);
  return {
    takenAt: Date.now(),
    device,
    archiveFs,
    dropbox: { space: dbSpace, months: dbMonths.sort(byAge), otherYears },
    archive: { space: arSpace, months: arMonths.sort(byAge) },
    recycle: { months: rcMonths.sort(byAge) },
    errors,
  };
}

/** The same string a transfer uses for that folder ("db:a/b", "qnap:Storage/a/b"). */
export function scanCacheKey(fsName: string, path: string): string {
  return fsAt(fsName, path);
}
