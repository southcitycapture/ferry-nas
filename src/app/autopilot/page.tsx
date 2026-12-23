"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { humanBytes } from "@/lib/format";

type SpaceInfo = { total?: number; used?: number; free?: number };
type Policy = {
  mode: "dry-run" | "live";
  archiveAfterMonths: number;
  minKeepMonths: number;
  targetKeepMonths: number;
  weeklyDay: number;
  weeklyHour: number;
  timeZone: string;
  notifyTo: string;
  archiveDeviceId: string;
  dropboxKeepFreeTB: number;
  autoPruneArchive: boolean;
};
type Run = {
  id: string;
  startedAt: number;
  finishedAt?: number;
  trigger: "schedule" | "manual";
  mode: Policy["mode"];
  status: "running" | "done" | "error";
  error?: string;
  planner: "claude" | "rules";
  plannerNote?: string;
  summary?: string;
  forecast?: string;
  anomalies?: { severity: "info" | "warn"; message: string }[];
  rejected?: string[];
  space?: { dropbox?: SpaceInfo; archive?: SpaceInfo };
  usage?: { inputTokens: number; outputTokens: number; model: string };
};
type Action = {
  id: string;
  runId: string;
  type: "archive" | "dropbox_cleanup" | "qnap_prune" | "cache_clear" | "recycle_clear";
  label: string;
  status: string;
  reason: string;
  detail?: string;
  bytes: number;
  decidedBy?: string;
  updatedAt: number;
};
type State = {
  policy: Policy;
  devices: { id: string; name: string }[];
  run: { running: boolean; progress: string };
  configured: { claude: boolean; pings: boolean; makeRoomRule?: boolean };
  notifications?: { to: string; problem: string | null; knownNames: string[] };
  runs: Run[];
  actions: Action[];
};

const VERB: Record<Action["type"], string> = {
  archive: "Archive",
  dropbox_cleanup: "Remove from Dropbox",
  qnap_prune: "Delete from archive",
  cache_clear: "Clear caches",
  recycle_clear: "Empty from recycle bin",
};
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function when(t?: number) {
  if (!t) return "—";
  return new Date(t).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

export default function Autopilot() {
  const [s, setS] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await fetch("/api/autopilot").then((r) => r.json());
      if (d.ok) setS(d);
      else setError(d.error ?? "failed to load");
    } catch (e) {
      setError(String(e));
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(load, 0);
    const refresh = () => {
      if (!document.hidden) void load();
    };
    const t = setInterval(refresh, s?.run.running ? 3000 : 10000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(first);
      clearInterval(t);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load, s?.run.running]);

  // Arriving from a ping link (#<action id>): bring that card into view.
  useEffect(() => {
    if (!s || !location.hash) return;
    document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "center" });
  }, [s]);

  const post = async (url: string, body?: unknown, label?: string) => {
    setBusy(label ?? url);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || d.ok === false) setError(d.error ?? d.skipped ?? `request failed (${res.status})`);
      await load();
      return d;
    } finally {
      setBusy(null);
    }
  };

  if (!s) {
    return (
      <main className="mx-auto w-full max-w-5xl px-6 py-8 text-sm text-ink2">{error ?? "Loading Autopilot…"}</main>
    );
  }

  const latest = s.runs[0];
  const lastDone = s.runs.find((r) => r.status === "done");
  const space = lastDone?.space;
  const asks = s.actions.filter((a) => a.status === "awaiting_approval");
  const moving = s.actions.filter((a) => ["waiting_space", "approved", "running", "verifying"].includes(a.status));
  const plan = latest ? s.actions.filter((a) => a.runId === latest.id && ["planned", "held"].includes(a.status)) : [];
  const history = s.actions.filter((a) => ["done", "failed", "denied"].includes(a.status)).slice(0, 15);
  const live = s.policy.mode === "live";
  const archive = s.devices.find((d) => d.id === s.policy.archiveDeviceId);

  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-8">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-edge pb-6">
        <div>
          <Link href="/" className="text-xs font-medium text-ink3 hover:text-ink2">
            ← Ferry
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-ink">Autopilot</h1>
          <p className="text-sm text-ink2">
            Every {DAYS[s.policy.weeklyDay]} at {s.policy.weeklyHour}:00, Claude plans what to archive and what to free up. Deletions wait
            for your OK{s.policy.dropboxKeepFreeTB > 0 || s.policy.autoPruneArchive ? ", except the ones your standing rules under Rules cover" : ""}.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <div className="flex rounded-lg border border-edge p-0.5 text-sm">
            {(["dry-run", "live"] as const).map((m) => (
              <button
                key={m}
                disabled={!!busy}
                onClick={() => {
                  if (m === "live" && !confirm(goLiveQuestion(s.policy))) return;
                  void post("/api/autopilot/policy", { mode: m }, "mode");
                }}
                className={`rounded-md px-3 py-1.5 font-medium transition ${
                  s.policy.mode === m ? (m === "live" ? "bg-success/20 text-success" : "bg-panel2 text-ink") : "text-ink3 hover:text-ink2"
                }`}
              >
                {m === "dry-run" ? "Dry run" : "Live"}
              </button>
            ))}
          </div>
          <button className="btn btn-primary" disabled={s.run.running || !!busy} onClick={() => post("/api/autopilot/run", undefined, "run")}>
            {s.run.running ? "Running…" : "Run now"}
          </button>
        </div>
      </header>

      {error && <div className="mb-4 rounded-lg bg-danger/12 px-3 py-2 text-sm text-danger">{error}</div>}
      {note && <div className="mb-4 rounded-lg bg-success/12 px-3 py-2 text-sm text-success">{note}</div>}

      {(!s.configured.claude || !s.configured.pings || s.notifications?.problem) && (
        <div className="card mb-5 space-y-1 p-4 text-sm text-warning">
          {!s.configured.claude && <p>CLAUDE_CODE_OAUTH_TOKEN isn&apos;t set, so plans come from the built-in rules instead of Claude.</p>}
          {!s.configured.pings && <p>FERRY_PINGS_URL / FERRY_PINGS_TOKEN aren&apos;t set, so nothing is sent to Pings.</p>}
          {s.notifications?.problem && <p>{s.notifications.problem} Set who gets them under Rules, below, then send a test ping.</p>}
        </div>
      )}

      {!archive && (
        <div className="card mb-5 p-4 text-sm text-warning">
          Choose the device your archive lives on under Rules, below. Until then Autopilot does nothing.
        </div>
      )}

      {s.run.running && (
        <div className="card mb-5 flex items-center gap-3 p-4 text-sm text-ink2">
          <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
          Running: {s.run.progress || "starting"}. The first run reads every month folder and can take a while; later ones reuse the archive scan.
        </div>
      )}

      {/* Space */}
      <div className="mb-5 grid gap-4 sm:grid-cols-2">
        <SpaceCard name="Dropbox" space={space?.dropbox} />
        <SpaceCard name={archive ? `${archive.name} (archive)` : "Archive"} space={space?.archive} />
      </div>

      {/* Latest plan */}
      {latest && (
        <section className="card mb-5 p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">
              {latest.status === "running" ? "Planning…" : `Plan from ${when(latest.finishedAt ?? latest.startedAt)}`}
            </h2>
            <div className="flex items-center gap-2 text-xs">
              {latest.mode === "dry-run" && <span className="rounded-md bg-panel2 px-2 py-0.5 text-ink2">dry run</span>}
              <span className={`rounded-md px-2 py-0.5 ${latest.planner === "claude" ? "bg-accent/15 text-accent" : "bg-warning/15 text-warning"}`}>
                {latest.planner === "claude" ? "planned by Claude" : "built-in rules"}
              </span>
            </div>
          </div>
          {latest.status === "error" && <p className="text-sm text-danger">This run failed: {latest.error}</p>}
          {latest.summary && <p className="whitespace-pre-line text-[15px] leading-relaxed text-ink">{latest.summary}</p>}
          {latest.forecast && <p className="mt-3 text-sm text-ink2">{latest.forecast}</p>}
          {latest.plannerNote && <p className="mt-3 text-xs text-ink3">Why the rules planned it: {latest.plannerNote}</p>}
          {!!latest.anomalies?.length && (
            <ul className="mt-4 space-y-1.5">
              {latest.anomalies.map((a, i) => (
                <li key={i} className={`text-sm ${a.severity === "warn" ? "text-warning" : "text-ink2"}`}>
                  {a.severity === "warn" ? "⚠ " : "• "}
                  {a.message}
                </li>
              ))}
            </ul>
          )}
          {!!latest.rejected?.length && (
            <details className="mt-3 text-xs text-ink3">
              <summary className="cursor-pointer">{latest.rejected.length} suggestion(s) blocked by the safety rules</summary>
              <ul className="mt-1 list-disc pl-5">
                {latest.rejected.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}

      {asks.length > 0 && (
        <Section title="Needs your decision">
          {asks.map((a) => (
            <ActionRow key={a.id} a={a}>
              <div className="flex gap-2">
                <button
                  className="btn btn-ghost"
                  disabled={!!busy}
                  onClick={() => post(`/api/autopilot/actions/${a.id}`, { decision: "deny" }, a.id)}
                >
                  Not now
                </button>
                <button
                  className="btn btn-primary"
                  disabled={!!busy}
                  onClick={async () => {
                    const d = await post(`/api/autopilot/actions/${a.id}`, { decision: "approve" }, a.id);
                    if (d?.ok) setNote(`${VERB[a.type]}: ${a.label} approved. It starts within a minute.`);
                  }}
                >
                  Approve
                </button>
              </div>
            </ActionRow>
          ))}
        </Section>
      )}

      {moving.length > 0 && (
        <Section title="In progress">
          {moving.map((a) => (
            <ActionRow key={a.id} a={a} />
          ))}
        </Section>
      )}

      {plan.length > 0 && (
        <Section title={latest?.mode === "dry-run" ? "What it would do (dry run)" : "Planned"}>
          {plan.map((a) => (
            <ActionRow key={a.id} a={a} />
          ))}
        </Section>
      )}

      {history.length > 0 && (
        <Section title="Recent">
          {history.map((a) => (
            <ActionRow key={a.id} a={a} />
          ))}
        </Section>
      )}

      <Settings key={JSON.stringify(s.policy)} policy={s.policy} devices={s.devices} makeRoomRule={!!s.configured.makeRoomRule} names={s.notifications?.knownNames ?? []} busy={!!busy} onSave={(p) => post("/api/autopilot/policy", p, "policy")} onTestPing={async () => {
        const d = await post("/api/autopilot/test-ping", undefined, "ping");
        if (d?.ok) setNote(`Test ping sent to ${s.policy.notifyTo}.`);
      }} />

      {!live && (
        <p className="mt-6 text-xs text-ink3">
          Dry run: Autopilot reads, plans and reports, but copies and deletes nothing. Switch to Live once its plans look right.
        </p>
      )}
    </main>
  );
}

function SpaceCard({ name, space }: { name: string; space?: SpaceInfo }) {
  const pct = space?.total && space.free != null ? 1 - space.free / space.total : null;
  const tone = pct == null ? "bg-edge2" : pct > 0.93 ? "bg-danger" : pct > 0.85 ? "bg-warning" : "bg-success";
  return (
    <div className="card p-4">
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-semibold text-ink">{name}</span>
        {pct != null && <span className="text-xs text-ink3">{Math.round(pct * 100)}% full</span>}
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-panel2">
        <div className={`h-full ${tone}`} style={{ width: `${Math.round((pct ?? 0) * 100)}%` }} />
      </div>
      <div className="mt-2 text-sm text-ink2">
        {space?.free != null ? (
          <>
            <span className="font-medium text-ink">{humanBytes(space.free)}</span> free of {humanBytes(space.total)}
          </>
        ) : (
          "Not read yet. Run Autopilot to see."
        )}
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mb-5">
      <h2 className="mb-2.5 text-sm font-semibold text-ink2">{title}</h2>
      <div className="space-y-2.5">{children}</div>
    </section>
  );
}

const STATUS: Record<string, { text: string; cls: string }> = {
  planned: { text: "would do", cls: "text-ink2 bg-panel2" },
  held: { text: "held", cls: "text-warning bg-warning/12" },
  waiting_space: { text: "queued", cls: "text-ink2 bg-panel2" },
  awaiting_approval: { text: "needs OK", cls: "text-warning bg-warning/12" },
  approved: { text: "approved", cls: "text-accent bg-accent/12" },
  running: { text: "running", cls: "text-accent bg-accent/12" },
  verifying: { text: "verifying", cls: "text-accent bg-accent/12" },
  done: { text: "done", cls: "text-success bg-success/12" },
  failed: { text: "failed", cls: "text-danger bg-danger/12" },
  denied: { text: "declined", cls: "text-ink3 bg-panel2" },
};

function ActionRow({ a, children }: { a: Action; children?: React.ReactNode }) {
  const st = STATUS[a.status] ?? { text: a.status, cls: "text-ink3 bg-panel2" };
  return (
    <div id={a.id} className="card flex flex-wrap items-start justify-between gap-4 p-4 target:border-accent">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-ink">
            {VERB[a.type]}: {a.label}
          </span>
          <span className="text-sm text-ink3">{humanBytes(a.bytes)}</span>
          <span className={`rounded-md px-2 py-0.5 text-xs font-medium ${st.cls}`}>{st.text}</span>
        </div>
        <p className="mt-1.5 text-sm text-ink2">{a.reason}</p>
        {a.detail && <p className="mt-1 text-xs text-ink3">{a.detail}</p>}
        {a.decidedBy && <p className="mt-1 text-xs text-ink3">Decided by {a.decidedBy}</p>}
      </div>
      {children}
    </div>
  );
}

/** What the standing rules will delete without asking, in a sentence. Empty when none is set. */
function unaskedDeletions(p: Pick<Policy, "dropboxKeepFreeTB" | "autoPruneArchive">): string {
  const parts = [
    p.dropboxKeepFreeTB > 0 ? `months that are verified on the archive leave Dropbox when it has under ${p.dropboxKeepFreeTB} TB free` : "",
    p.autoPruneArchive ? "the archive's oldest months past your client promise are deleted when a month to archive doesn't fit and no copy to the archive is running" : "",
  ].filter(Boolean);
  return parts.length ? `Your standing rules delete without asking: ${parts.join(", and ")}.` : "";
}

function goLiveQuestion(p: Policy): string {
  const rules = unaskedDeletions(p);
  return rules
    ? `Go live? Archives start on their own. ${rules} Every other deletion still asks you first.`
    : "Go live? Archives start on their own; deletions still ask you first.";
}

function Settings({
  policy,
  devices,
  makeRoomRule,
  names,
  busy,
  onSave,
  onTestPing,
}: {
  policy: Policy;
  devices: { id: string; name: string }[];
  /** False while the make-room rule is locked on the server. */
  makeRoomRule: boolean;
  names: string[];
  busy: boolean;
  onSave: (p: Partial<Policy>) => void;
  onTestPing: () => void;
}) {
  // Re-keyed by the parent whenever the saved policy changes, so edits start fresh.
  const [p, setP] = useState(policy);
  const num = (k: keyof Policy, label: string, hint: string) => (
    <label className="block text-sm">
      <span className="text-ink2">{label}</span>
      <input
        type="number"
        step="any"
        className="field mt-1"
        value={p[k] as number}
        onChange={(e) => setP({ ...p, [k]: Number(e.target.value) })}
      />
      <span className="mt-1 block text-xs text-ink3">{hint}</span>
    </label>
  );
  return (
    <details className="card mt-6 p-5">
      <summary className="cursor-pointer text-sm font-semibold text-ink">Rules</summary>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="text-ink2">Archive device</span>
          <select className="field mt-1" value={p.archiveDeviceId} onChange={(e) => setP({ ...p, archiveDeviceId: e.target.value })}>
            {!devices.some((d) => d.id === p.archiveDeviceId) && <option value={p.archiveDeviceId}>Choose a device</option>}
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs text-ink3">Can&apos;t change while anything is waiting or running</span>
        </label>
        <div className="text-sm">
          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-ink2">Run every</span>
              <select className="field mt-1" value={p.weeklyDay} onChange={(e) => setP({ ...p, weeklyDay: Number(e.target.value) })}>
                {DAYS.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-ink2">At</span>
              <select className="field mt-1" value={p.weeklyHour} onChange={(e) => setP({ ...p, weeklyHour: Number(e.target.value) })}>
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {h}:00
                  </option>
                ))}
              </select>
            </label>
          </div>
          <span className="mt-1 block text-xs text-ink3">Time zone: {policy.timeZone}</span>
        </div>
        {num("archiveAfterMonths", "Archive months older than", "1 = last month and earlier")}
        {num("minKeepMonths", "Never delete before (months)", "Your client promise. Can't go below 6.")}
        {num("targetKeepMonths", "Keep on the archive (months)", "Older months are removed only when space is needed")}
        {num("dropboxKeepFreeTB", "Keep free on Dropbox (TB)", "With less than this, the oldest archived months leave Dropbox without asking. 0 = always ask.")}
        <label className="block text-sm">
          <span className="text-ink2">Make room on the archive without asking</span>
          <span className="mt-1 flex items-center gap-2">
            <input
              type="checkbox"
              checked={makeRoomRule && p.autoPruneArchive}
              disabled={!makeRoomRule}
              onChange={(e) => setP({ ...p, autoPruneArchive: e.target.checked })}
            />
            <span className="text-ink">{!makeRoomRule ? "Not available yet" : p.autoPruneArchive ? "On" : "Off"}</span>
          </span>
          <span className="mt-1 block text-xs text-ink3">
            {makeRoomRule
              ? "When a month to archive doesn't fit, the oldest months past your client promise are deleted, two at most at a time. It waits while copies to the archive are running, and asks you instead if a deletion brought no space back."
              : "Still being tested, so it is switched off. Until then Ferry tells you which old month it would delete to make room, and waits for your OK."}
          </span>
        </label>
        <label className="block text-sm">
          <span className="text-ink2">Send pings to</span>
          <input
            className="field mt-1"
            list="pings-names"
            value={p.notifyTo}
            onChange={(e) => setP({ ...p, notifyTo: e.target.value })}
          />
          <datalist id="pings-names">
            {names.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
          <span className="mt-1 block text-xs text-ink3">Your name as it appears in Pings</span>
        </label>
      </div>
      <div className="mt-4 flex gap-2">
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => {
            // Live, and a rule that deletes unasked is being switched on or widened: say so first.
            const wider =
              p.dropboxKeepFreeTB > policy.dropboxKeepFreeTB ||
              (p.autoPruneArchive && !policy.autoPruneArchive) ||
              // A shorter promise lets the make-room rule reach younger months.
              (p.autoPruneArchive && p.minKeepMonths < policy.minKeepMonths);
            if (policy.mode === "live" && wider && !confirm(`Autopilot is live. ${unaskedDeletions(p)} Save?`)) return;
            onSave({
              archiveAfterMonths: p.archiveAfterMonths,
              minKeepMonths: p.minKeepMonths,
              targetKeepMonths: p.targetKeepMonths,
              weeklyDay: p.weeklyDay,
              weeklyHour: p.weeklyHour,
              notifyTo: p.notifyTo,
              ...(p.archiveDeviceId !== policy.archiveDeviceId ? { archiveDeviceId: p.archiveDeviceId } : {}),
              dropboxKeepFreeTB: p.dropboxKeepFreeTB,
              autoPruneArchive: p.autoPruneArchive,
            });
          }}
        >
          Save
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={onTestPing}>
          Send a test ping
        </button>
      </div>
    </details>
  );
}
