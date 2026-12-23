import "server-only";
import { advance, closeAbandonedRuns, startRun } from "@/lib/autopilot/run";
import { getLastScheduledRun, getPolicy, setLastScheduledRun, type Policy } from "@/lib/autopilot/store";
import { DROPBOX_FS } from "@/lib/autopilot/inventory";
import { rc } from "@/lib/rcd";

/**
 * Two clocks, one timer:
 *  - every 20 seconds, move open actions one step (start a copy, check a job);
 *  - once a week, at the policy's day and hour in the policy's time zone, run
 *    the planner. The container runs on UTC, so the zone is explicit;
 *  - in between, plan early when Dropbox drops under the amount kept free.
 */

// rclone forgets a finished job 60 seconds after it ends, so looking once a
// minute could miss how a deletion ended and report it as failed. With nothing
// open, a tick only reads three small files.
const TICK_MS = 20_000;
let started = false;
let inFlight = false;

// Kept between looks: making one is far slower than using it.
let clock: { timeZone: string; format: Intl.DateTimeFormat } | undefined;

function zoned(now: Date, timeZone: string): { weekday: number; hour: number } {
  if (clock?.timeZone !== timeZone) {
    clock = { timeZone, format: new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" }) };
  }
  const parts = clock.format.formatToParts(now);
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  return {
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wd),
    hour: Number(parts.find((p) => p.type === "hour")?.value ?? 0),
  };
}

/** True in the scheduled hour. When the clocks go forward over that hour, it never
 *  comes, so the hour that follows the jump stands in for it. */
function inScheduledHour(policy: Policy, now: Date): boolean {
  const hourOfWeek = (t: Date) => {
    const { weekday, hour } = zoned(t, policy.timeZone);
    return weekday * 24 + hour;
  };
  const current = hourOfWeek(now);
  // How far the clock moved in the last hour: 1, or 2 just after it goes forward.
  // Just after it goes back this is 0, or wraps round to nearly a week where it goes
  // back two hours; only the scheduled hour itself counts then.
  const moved = (current - hourOfWeek(new Date(now.getTime() - 3600_000)) + 168) % 168;
  const sinceScheduled = (current - (policy.weeklyDay * 24 + policy.weeklyHour) + 168) % 168;
  return sinceScheduled < (moved > 0 && moved < 84 ? moved : 1);
}

/** Due when it's the scheduled hour, or when a run was missed entirely (server off
 *  on Sunday night). The one-day gap stops a second run in the same hour; a longer
 *  one would skip the first run after the day was changed. For the same reason a
 *  missed run is counted from the last change, when that is later than the last run. */
export function isDue(policy: Policy, lastRun: number, now = new Date()): boolean {
  const since = now.getTime() - lastRun;
  if (since > 86400_000 && inScheduledHour(policy, now)) return true;
  return lastRun > 0 && now.getTime() - Math.max(lastRun, policy.scheduleSetAt) > 8 * 86400_000;
}

// Between weekly runs Dropbox can fall under the amount the owner wants kept free.
// Look once an hour (one small request); plan for it at most once a day.
const SPACE_LOOK_MS = 3600_000;
const SPACE_RUN_MS = 86400_000;
let lastSpaceLook = 0;
let lastSpaceRun = 0;

/** True when the keep-free rule is on, live, and Dropbox has less than it asks for. */
export function belowKeepFree(policy: Pick<Policy, "mode" | "dropboxKeepFreeTB">, free: number | undefined, total?: number): boolean {
  if (policy.mode !== "live" || !(policy.dropboxKeepFreeTB > 0) || free == null) return false;
  // An over-full Dropbox can read as more free than it has room. That needs a run
  // too: the run removes nothing on such a reading, but it says so.
  if (!Number.isFinite(free) || free < 0 || (total != null && free > total)) return true;
  return free < policy.dropboxKeepFreeTB * 1024 ** 4;
}

async function dropboxNeedsRoom(policy: Policy, now = Date.now()): Promise<boolean> {
  if (policy.mode !== "live" || !(policy.dropboxKeepFreeTB > 0)) return false;
  if (now - lastSpaceLook < SPACE_LOOK_MS || now - lastSpaceRun < SPACE_RUN_MS) return false;
  lastSpaceLook = now;
  const { free, total } = await rc.about(DROPBOX_FS);
  return belowKeepFree(policy, free, total);
}

export function startAutopilot(): void {
  if (started) return;
  started = true;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      // On its own: trouble with an open action must not cancel the weekly run.
      await advance().catch((e) => console.error(`[ferry] autopilot executor: ${e instanceof Error ? e.message : String(e)}`));
      const policy = await getPolicy();
      if (!policy.archiveDeviceId) return; // not set up yet
      const last = await getLastScheduledRun();
      if (isDue(policy, last)) {
        // Record first, so a crash mid-run can't cause a run every minute.
        await setLastScheduledRun(Date.now());
        lastSpaceRun = Date.now();
        startRun("schedule");
      } else if (last === 0) {
        // First boot: start counting from now instead of running immediately.
        await setLastScheduledRun(Date.now());
      } else if (await dropboxNeedsRoom(policy)) {
        lastSpaceRun = Date.now();
        console.log("[ferry] Dropbox is under the amount kept free; planning now");
        startRun("schedule");
      }
    } catch (e) {
      console.error(`[ferry] autopilot tick failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      inFlight = false;
    }
  };
  setInterval(tick, TICK_MS);
  void closeAbandonedRuns()
    .catch((e) => console.error(`[ferry] autopilot startup: ${e instanceof Error ? e.message : String(e)}`))
    .then(tick);
  console.log(`[ferry] autopilot scheduler started (executor every ${TICK_MS / 1000}s, planner weekly)`);
}
