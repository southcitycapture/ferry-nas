"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { humanBytes, humanRate, humanDuration } from "@/lib/format";
import { AddDeviceModal } from "@/components/AddDeviceModal";
import { SettingsModal } from "@/components/SettingsModal";
import { ChangePasswordModal } from "@/components/ChangePasswordModal";

type Engine = { ok: boolean; remotes?: string[]; error?: string };
type Folder = { name: string; path: string };
type Space = { total: number | null; used: number | null; free: number | null } | null;
type Device = {
  id: string;
  name: string;
  remote: string;
  host: string;
  share: string;
  basePath: string;
  reserveGiB: number;
  note?: string;
  space: Space;
};
type Stats = {
  bytes: number;
  totalBytes: number;
  speed: number;
  eta: number | null;
  errors: number;
  transfers: number;
  totalTransfers: number;
} | null;
type Verify = {
  jobid?: number;
  status: "running" | "passed" | "failed" | "error";
  detail?: string;
};
type Job = {
  id: string;
  jobid: number;
  source: string;
  deviceName: string;
  destName: string;
  dstFs: string;
  startedAt: number;
  finishedAt?: number;
  status: "queued" | "running" | "done" | "error" | "stopped" | "paused_space" | "unknown";
  error?: string;
  reason?: string;
  resumedFrom?: string;
  bytesDone?: number;
  bytesTotal?: number;
  verify?: Verify;
  stats?: Stats;
  /** When Ferry will pick an interrupted transfer up again by itself. */
  retryAt?: number;
  progress?: {
    copied: number;
    total: number | null;
    listedSoFar: number;
    percent: number | null;
    etaSeconds: number | null;
  };
  engineError?: string;
};

export default function Home() {
  const [engine, setEngine] = useState<Engine | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [path, setPath] = useState<string | null>(null);
  // Where browsing starts; the server knows (path is null until someone clicks).
  const [root, setRoot] = useState("");
  const [folders, setFolders] = useState<Folder[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);

  const [source, setSource] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [showAddDevice, setShowAddDevice] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [me, setMe] = useState<string | null>(null);

  const loadDevices = useCallback(() => {
    fetch("/api/devices")
      .then((r) => r.json())
      .then((d) => {
        setDevices(d.devices ?? []);
        setDeviceId((cur) => cur ?? (d.devices?.length ? d.devices[0].id : null));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetch("/api/engine").then((r) => r.json()).then(setEngine).catch((e) => setEngine({ ok: false, error: String(e) }));
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((d) => d && setMe(d.username)).catch(() => {});
    loadDevices();
  }, [loadDevices]);

  const browse = useCallback((p: string | null) => {
    setLoadingFolders(true);
    setBrowseError(null);
    fetch(p == null ? "/api/dropbox" : `/api/dropbox?path=${encodeURIComponent(p)}`)
      .then((r) => r.json())
      .then((d) => {
        if (!d.ok) return setBrowseError(d.error ?? "failed to list");
        setFolders(d.folders);
        if (p == null) setRoot(d.path);
      })
      .catch((e) => setBrowseError(String(e)))
      .finally(() => setLoadingFolders(false));
  }, []);

  useEffect(() => {
    const t = setTimeout(() => browse(path), 0);
    return () => clearTimeout(t);
  }, [path, browse]);

  const jobsRef = useRef<Job[]>([]);
  useEffect(() => {
    jobsRef.current = jobs;
  }, [jobs]);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    let busy = false;
    const tick = async () => {
      // Nobody is looking: the server follows transfers by itself. Showing the
      // tab again starts this up.
      if (busy || document.hidden) return;
      busy = true;
      try {
        const d = await fetch("/api/transfers").then((r) => r.json());
        if (alive && d.ok) setJobs(d.jobs);
      } catch {
        /* ignore */
      }
      busy = false;
      if (!alive) return;
      const active = jobsRef.current.some((j) => ["running", "queued"].includes(j.status) || j.retryAt || j.verify?.status === "running");
      timer = setTimeout(tick, active ? 2000 : 8000);
    };
    const onShow = () => {
      clearTimeout(timer);
      timer = setTimeout(tick, 0);
    };
    timer = setTimeout(tick, 300);
    document.addEventListener("visibilitychange", onShow);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, []);

  const start = async () => {
    if (!source || !deviceId) return;
    setStarting(true);
    setStartError(null);
    try {
      const res = await fetch("/api/transfers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, deviceId }),
      });
      const d = await res.json();
      if (!d.ok) setStartError(d.error ?? "failed to start");
      else {
        setJobs((prev) => [d.job, ...prev]);
        setSource(null);
      }
    } catch (e) {
      setStartError(String(e));
    } finally {
      setStarting(false);
    }
  };

  const removeDevice = async (d: Device) => {
    if (!confirm(`Remove ${d.name} from Ferry? No files are deleted: everything on the device stays where it is.`)) return;
    setRemoving(d.id);
    setRemoveError(null);
    try {
      const res = await fetch(`/api/devices/${encodeURIComponent(d.id)}`, { method: "DELETE" });
      const r = await res.json().catch(() => ({}));
      // 404: someone else removed it already, which is what was asked for.
      if (!r.ok && res.status !== 404) return setRemoveError(r.error ?? `could not remove ${d.name} (${res.status})`);
      const left = devices.filter((x) => x.id !== d.id);
      setDevices((prev) => prev.filter((x) => x.id !== d.id));
      setDeviceId((cur) => (cur === d.id ? (left[0]?.id ?? null) : cur));
    } catch (e) {
      setRemoveError(String(e));
    } finally {
      setRemoving(null);
    }
  };

  const stop = async (id: string) => {
    setStartError(null);
    try {
      const d = await fetch(`/api/transfers/${id}/stop`, { method: "POST" }).then((r) => r.json());
      if (!d.ok) setStartError(d.error ?? "could not stop it");
    } catch (e) {
      setStartError(String(e));
    }
  };

  const resume = async (id: string) => {
    setStartError(null);
    try {
      const d = await fetch(`/api/transfers/${id}/resume`, { method: "POST" }).then((r) => r.json());
      if (!d.ok) setStartError(d.error ?? "could not resume");
      else setJobs((prev) => [d.job, ...prev]);
    } catch (e) {
      setStartError(String(e));
    }
  };

  // A resume is a new engine job continuing an old one. Show ONE card per
  // transfer — the newest attempt — with its earlier attempts folded into it,
  // rather than stacking a card per attempt.
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const supersededIds = new Set(jobs.map((j) => j.resumedFrom).filter(Boolean) as string[]);
  const visibleJobs = jobs
    .filter((j) => !supersededIds.has(j.id))
    .map((job) => {
      const previous: Job[] = [];
      let cursor = job.resumedFrom ? byId.get(job.resumedFrom) : undefined;
      while (cursor) {
        previous.push(cursor);
        cursor = cursor.resumedFrom ? byId.get(cursor.resumedFrom) : undefined;
      }
      return { job, previous };
    });

  const crumbs = (path ?? root).split("/").filter(Boolean);
  const device = devices.find((d) => d.id === deviceId);
  const canStart = !!source && !!deviceId && !starting;
  const destPreview = device && source ? `${device.name} / ${device.basePath} / ${source.split("/").filter(Boolean).pop()}` : null;

  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-8">
      {/* Header */}
      <header className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-edge pb-6">
        <div className="flex items-center gap-3">
          <Logo />
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-ink">Ferry</h1>
            <p className="text-sm text-ink2">Pull a Dropbox folder onto a device on the network.</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <EngineBadge engine={engine} />
          <Link
            href="/autopilot"
            className="rounded-md px-2.5 py-1 text-sm font-medium text-accent ring-1 ring-accent/40 transition hover:bg-accent/10"
          >
            Autopilot
          </Link>
          {me && (
            <button
              onClick={() => setShowPassword(true)}
              className="text-sm text-ink2 transition hover:text-ink"
              title="Change password"
            >
              {me}
            </button>
          )}
          <button
            onClick={() => setShowSettings(true)}
            className="rounded-md p-1.5 text-ink3 transition hover:bg-panel2 hover:text-ink"
            title="Settings"
            aria-label="Settings"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z"
                stroke="currentColor"
                strokeWidth="1.6"
              />
              <path
                d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"
                stroke="currentColor"
                strokeWidth="1.4"
              />
            </svg>
          </button>
          <button
            onClick={async () => {
              await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
              // A full load on purpose: it drops everything this page still holds.
              // eslint-disable-next-line @next/next/no-location-assign-relative-destination
              window.location.href = "/login";
            }}
            className="text-sm text-ink3 transition hover:text-ink"
          >
            Sign out
          </button>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        {/* Source */}
        <section className="card overflow-hidden">
          <div className="flex items-center justify-between border-b border-edge px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Source · Dropbox</h2>
            <span className="text-xs text-ink3">click a folder to open · “Select” to pick it</span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 px-4 py-3 text-sm">
            {crumbs.map((c, i) => {
              const to = crumbs.slice(0, i + 1).join("/");
              const last = i === crumbs.length - 1;
              return (
                <span key={to} className="flex items-center gap-1.5">
                  {i > 0 && <span className="text-ink3">/</span>}
                  <button
                    className={`rounded px-1.5 py-0.5 transition ${last ? "text-ink" : "text-ink2 hover:bg-panel2 hover:text-ink"}`}
                    onClick={() => setPath(to)}
                  >
                    {c}
                  </button>
                </span>
              );
            })}
          </div>

          <div className="max-h-[440px] overflow-y-auto px-2 pb-2">
            {loadingFolders && <Placeholder>Loading…</Placeholder>}
            {browseError && <div className="px-3 py-6 text-sm text-danger">{browseError}</div>}
            {!loadingFolders && !browseError && folders.length === 0 && <Placeholder>No sub-folders here.</Placeholder>}
            {folders.map((f) => {
              const selected = source === f.path;
              return (
                <div
                  key={f.path}
                  className={`group flex items-center justify-between rounded-lg px-2.5 py-2 transition ${
                    selected ? "bg-accent/12 ring-1 ring-accent/50" : "hover:bg-panel2"
                  }`}
                >
                  <button className="flex flex-1 items-center gap-2.5 text-left" onClick={() => setPath(f.path)}>
                    <FolderIcon />
                    <span className="text-sm text-ink">{f.name}</span>
                  </button>
                  <button
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                      selected
                        ? "bg-accent text-[#06122a]"
                        : "text-accent opacity-0 ring-1 ring-accent/50 group-hover:opacity-100 hover:bg-accent/10"
                    }`}
                    onClick={() => setSource(f.path)}
                  >
                    {selected ? "selected" : "select"}
                  </button>
                </div>
              );
            })}
          </div>
        </section>

        {/* Destinations */}
        <section className="card overflow-hidden self-start">
          <div className="flex items-center justify-between border-b border-edge px-4 py-3">
            <h2 className="text-sm font-semibold text-ink">Destination</h2>
            <button
              onClick={() => setShowAddDevice(true)}
              className="rounded-md px-2 py-1 text-xs font-medium text-accent ring-1 ring-accent/40 transition hover:bg-accent/10"
            >
              + Add
            </button>
          </div>
          <div className="space-y-2.5 p-3">
            {removeError && (
              <div role="alert" className="rounded-lg bg-danger/12 px-3 py-2 text-sm text-danger">
                {removeError}
              </div>
            )}
            {devices.length === 0 && <Placeholder>No devices yet.</Placeholder>}
            {devices.map((d) => {
              const selected = deviceId === d.id;
              return (
                <div
                  key={d.id}
                  className={`relative rounded-xl border transition ${
                    selected ? "border-accent/60 bg-accent/8" : "border-edge bg-panel2/40 hover:border-edge2"
                  }`}
                >
                  <button onClick={() => setDeviceId(d.id)} className="w-full rounded-xl p-3.5 text-left">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-ink">{d.name}</span>
                      <span className="text-xs text-ink3">{d.host}</span>
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-ink3">
                      {d.remote}:{d.share}/{d.basePath}
                    </div>
                    {d.space ? (
                      <div className="mt-2.5">
                        <FreeBar free={d.space.free} total={d.space.total} />
                        <div className="mt-1.5 pr-16 text-xs text-ink2">
                          <span className="font-medium text-ink">{humanBytes(d.space.free)}</span> free of {humanBytes(d.space.total)}
                        </div>
                      </div>
                    ) : (
                      <div className="mt-2 pr-16 text-xs text-ink3">space unavailable</div>
                    )}
                  </button>
                  <button
                    onClick={() => removeDevice(d)}
                    disabled={removing !== null}
                    aria-label={`Remove ${d.name}`}
                    className="absolute right-2 bottom-2.5 rounded-md px-1.5 py-1 text-xs text-ink3 transition hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                  >
                    {removing === d.id ? "Removing…" : "Remove"}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {/* Start bar */}
      <div className="card mt-5 p-4">
        {startError && <div className="mb-3 rounded-lg bg-danger/12 px-3 py-2 text-sm text-danger">{startError}</div>}
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex-1 text-sm">
            {source ? (
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="text-ink3">Copy</span>
                <span className="rounded-md bg-panel2 px-2 py-0.5 font-medium text-accent">{source}</span>
                <span className="text-ink3">→</span>
                <span className={`rounded-md px-2 py-0.5 font-medium ${destPreview ? "bg-panel2 text-success" : "text-ink3"}`}>
                  {destPreview ?? "pick a destination"}
                </span>
              </div>
            ) : (
              <span className="text-ink2">Select a source folder and a destination to begin.</span>
            )}
          </div>
          <button disabled={!canStart} onClick={start} className="btn btn-primary">
            {starting ? "Starting…" : "Start transfer"}
          </button>
        </div>
      </div>

      {showAddDevice && <AddDeviceModal onClose={() => setShowAddDevice(false)} onAdded={loadDevices} />}
      {showPassword && <ChangePasswordModal username={me} onClose={() => setShowPassword(false)} />}
      {showSettings && (
        <SettingsModal
          onClose={() => setShowSettings(false)}
          onSaved={() => {
            fetch("/api/engine").then((r) => r.json()).then(setEngine).catch(() => {});
            loadDevices();
          }}
        />
      )}

      {/* Transfers */}
      {jobs.length > 0 && (
        <section className="mt-8">
          <h2 className="mb-3 text-sm font-semibold text-ink2">Transfers</h2>
          <div className="space-y-3">
            {visibleJobs.map(({ job, previous }) => (
              <JobCard
                key={job.id}
                job={job}
                previous={previous}
                onStop={() => stop(job.id)}
                onResume={() => resume(job.id)}
              />
            ))}
          </div>
        </section>
      )}
    </main>
  );
}

function JobCard({
  job,
  previous = [],
  onStop,
  onResume,
}: {
  job: Job;
  previous?: Job[];
  onStop: () => void;
  onResume: () => void;
}) {
  const resumable =
    ["paused_space", "unknown", "stopped", "error"].includes(job.status) || (job.status === "done" && job.verify?.status === "failed");
  const stoppable = job.status === "running" || job.status === "queued" || !!job.retryAt;
  const earlier = previous[0];
  const carriedOver = previous.reduce((sum, p) => sum + (p.bytesDone ?? 0), 0);
  const s = job.stats;
  const p = job.progress;
  // Only a measured size makes a percentage. rclone's own total is what it has
  // listed so far, and it keeps growing while the copy runs.
  const pct = p?.percent ?? null;

  return (
    <div className="card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-ink">
            {job.destName} <span className="font-normal text-ink3">→ {job.deviceName}</span>
          </div>
          <div className="truncate font-mono text-xs text-ink3">{job.source}</div>
          {earlier && (
            <div className="mt-1 text-xs text-ink3">
              Attempt {previous.length + 1} · earlier attempt {STATUS_PAST[earlier.status] ?? "ended"}
              {carriedOver > 0 ? ` after ${humanBytes(carriedOver)}` : ""} — already-copied files are skipped
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {job.verify && <VerifyBadge v={job.verify} />}
          <StatusPill status={job.status} />
          {stoppable && (
            <button onClick={onStop} className="rounded-md px-2.5 py-1 text-xs font-medium text-danger ring-1 ring-danger/40 transition hover:bg-danger/10">
              Stop
            </button>
          )}
          {resumable && (
            <button onClick={onResume} className="rounded-md px-2.5 py-1 text-xs font-medium text-accent ring-1 ring-accent/40 transition hover:bg-accent/10">
              Resume
            </button>
          )}
        </div>
      </div>

      {job.status === "running" && (
        <div className="mt-3.5">
          <div className="h-2 w-full overflow-hidden rounded-full bg-panel2">
            <div
              className={`h-full rounded-full bg-accent ${pct == null ? "animate-pulse" : ""}`}
              style={{ width: pct == null ? "100%" : `${pct}%` }}
            />
          </div>
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-ink2">
            <span>
              {pct != null
                ? `${humanBytes(p?.copied)} / ${humanBytes(p?.total)} · ${pct.toFixed(1)}%`
                : `${humanBytes(p?.copied ?? 0)} copied · measuring the folder (${humanBytes(p?.listedSoFar ?? 0)} listed so far)`}
            </span>
            <span>{humanRate(s?.speed)}</span>
            {p?.etaSeconds != null && <span title="Files already at the destination are skipped, so it may be sooner">ETA {humanDuration(p.etaSeconds)} at most</span>}
            {job.engineError && <span className="text-warning">can&apos;t reach the engine; showing the last known numbers</span>}
            {!!s?.errors && <span className="text-warning">{s.errors} errors</span>}
          </div>
        </div>
      )}

      {job.status !== "running" && (
        <>
          {/* Progress at the moment it stopped — so a partial transfer shows how far it got. */}
          {job.status !== "done" && pct != null && pct > 0 && (
            <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-panel2">
              <div className="h-full rounded-full bg-ink3" style={{ width: `${pct}%` }} />
            </div>
          )}
          <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink3">
            {job.status === "done" ? <span className="text-ink2">{humanBytes(job.bytesDone ?? 0)} copied</span> : null}
            {job.status !== "done" && (job.bytesDone ?? 0) > 0 ? (
              <span className="text-ink2">
                {p?.total != null ? `${humanBytes(p.copied)} of ${humanBytes(p.total)} copied` : `${humanBytes(job.bytesDone)} copied (folder size unknown)`}
              </span>
            ) : null}
            {job.finishedAt ? <span>took {humanDuration((job.finishedAt - job.startedAt) / 1000)}</span> : null}
            {job.verify?.status === "failed" && job.verify.detail ? <span className="text-danger">{job.verify.detail}</span> : null}
          </div>
          {/* Never leave a stopped job unexplained. */}
          {job.reason && (
            <div
              className={`mt-2.5 rounded-lg px-3 py-2 text-xs ${
                job.status === "error" ? "bg-danger/10 text-danger" : "bg-panel2 text-ink2"
              }`}
            >
              {job.reason}
              {job.retryAt && ` Ferry will resume it by itself around ${new Date(job.retryAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}.`}
            </div>
          )}
        </>
      )}
    </div>
  );
}

const STATUS_PAST: Record<Job["status"], string> = {
  queued: "was waiting",
  running: "was still running",
  done: "finished",
  error: "hit an error",
  stopped: "was stopped",
  paused_space: "ran out of space",
  unknown: "was interrupted",
};

function VerifyBadge({ v }: { v: Verify }) {
  const map: Record<Verify["status"], { c: string; t: string }> = {
    running: { c: "bg-indigo-400/15 text-indigo-300", t: "verifying…" },
    passed: { c: "bg-success/15 text-success", t: "verified ✓" },
    failed: { c: "bg-danger/15 text-danger", t: "verify failed" },
    error: { c: "bg-warning/15 text-warning", t: "verify error" },
  };
  const { c, t } = map[v.status];
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${c}`} title={v.detail || ""}>
      {t}
    </span>
  );
}

function StatusPill({ status }: { status: Job["status"] }) {
  const map: Record<Job["status"], { c: string; t: string }> = {
    queued: { c: "bg-panel2 text-ink2", t: "queued" },
    running: { c: "bg-accent/15 text-accent", t: "running" },
    done: { c: "bg-success/15 text-success", t: "done" },
    error: { c: "bg-danger/15 text-danger", t: "error" },
    stopped: { c: "bg-panel2 text-ink2", t: "stopped" },
    paused_space: { c: "bg-warning/15 text-warning", t: "out of space" },
    unknown: { c: "bg-warning/15 text-warning", t: "interrupted" },
  };
  const { c, t } = map[status];
  return <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${c}`}>{t}</span>;
}

function EngineBadge({ engine }: { engine: Engine | null }) {
  const state = engine == null ? "checking" : engine.ok ? "up" : "down";
  const color = state === "up" ? "bg-success" : state === "down" ? "bg-danger" : "bg-warning animate-pulse";
  const label =
    state === "up" ? `Engine online · ${engine?.remotes?.length ?? 0} remotes` : state === "down" ? "Engine offline" : "Checking engine…";
  return (
    <div className="flex items-center gap-2 rounded-full border border-edge bg-panel px-3 py-1.5 text-xs text-ink2">
      <span className={`h-2 w-2 rounded-full ${color}`} />
      <span>{label}</span>
    </div>
  );
}

function FreeBar({ free, total }: { free: number | null; total: number | null }) {
  if (free == null || total == null || total <= 0) return null;
  const usedPct = Math.min(100, Math.max(0, ((total - free) / total) * 100));
  const tight = free / total < 0.15;
  return (
    <div className="h-2 w-full overflow-hidden rounded-full bg-panel2">
      <div className={`h-full rounded-full ${tight ? "bg-warning" : "bg-success"}`} style={{ width: `${usedPct}%` }} />
    </div>
  );
}

function Placeholder({ children }: { children: React.ReactNode }) {
  return <div className="px-3 py-8 text-center text-sm text-ink3">{children}</div>;
}

function Logo() {
  return (
    <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-edge bg-panel">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" className="text-accent">
        <path d="M3 15h18M6 15l-1.5 3.5A1 1 0 0 0 5.4 20h13.2a1 1 0 0 0 .9-1.5L18 15M12 4v7M12 4 9 7M12 4l3 3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function FolderIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" className="shrink-0 text-ink3">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}
