/** When Ferry picks an interrupted transfer up again by itself. */

const MIN = 60_000;
// Long enough in total (about 4 hours) to sit out a NAS reboot or a Dropbox
// incident, few enough that something truly broken stops and asks for a person.
const DELAYS = [1 * MIN, 5 * MIN, 15 * MIN, 60 * MIN, 180 * MIN];
export const MAX_AUTO_TRIES = DELAYS.length;

/** An attempt that got this far proves the setup works. */
const PROGRESS_BYTES = 1024 ** 3;

export interface EndedAttempt {
  status: string;
  error?: string;
  bytesDone?: number;
  /** Automatic tries in a row, before this attempt ended. */
  autoTries?: number;
}

/**
 * The delay before the next automatic try, and its number, or null to leave it
 * to a person. An engine restart after real progress starts the count again, so
 * a 13-hour copy survives any number of them. An error never does: one file that
 * fails every time must not loop forever.
 */
export function nextRetry(a: EndedAttempt): { delayMs: number; tries: number } | null {
  if (a.status !== "unknown" && !(a.status === "error" && isTransient(a.error))) return null;
  const tries = a.status === "unknown" && (a.bytesDone ?? 0) >= PROGRESS_BYTES ? 0 : (a.autoTries ?? 0);
  if (tries >= MAX_AUTO_TRIES) return null;
  return { delayMs: DELAYS[tries], tries: tries + 1 };
}

const PERMANENT =
  /context canceled|max transfer|no space|not enough space|disk (is )?full|insufficient|quota|permission|access.?denied|unauthori[sz]ed|invalid_grant|expired_access|logon|directory not found|didn't find section/i;
const TRANSIENT =
  /time[d-]?\s?-?out|deadline exceeded|connection (was )?(reset|refused|aborted|closed)|closed network|broken pipe|\beof\b|no route|unreachable|host is down|temporar|too many|rate.?limit|\b(429|500|502|503|504)\b|internal server error|server error|unexpected error|bad gateway|couldn't (connect|initialize) SMB|object not found|path\/not_found/i;

/** Waits between tries when Claude can't be reached. A plan is made once a week, so
 *  a few minutes are cheaper than a week on the built-in rules. */
export const CLAUDE_RETRY_MS = [1 * MIN, 5 * MIN];

/** The network or the service, not the account: a usage limit or a bad token gives
 *  the same answer in five minutes. */
export function isClaudeBlip(error: string): boolean {
  if (/usage|limit|quota|credit|billing|auth|token|log ?in|\b40[13]\b/i.test(error)) return false;
  return /can't reach|connection error|network|fetch failed|socket hang up|overloaded|\bE(AI_AGAIN|NOTFOUND|CONN\w+|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE)\b|\b(500|502|503|504|529)\b/i.test(error);
}

/** Run something that asks Claude, again after a blip. Throws the last error. */
export async function throughBlips<T>(ask: () => Promise<T>, onWait: (error: string) => void = () => {}, waits = CLAUDE_RETRY_MS): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await ask();
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (i >= waits.length || !isClaudeBlip(why)) throw e;
      onWait(why);
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** Errors worth trying again. rclone's rc API ignores its --retries setting, so a
 *  single file that failed at the wrong moment fails the whole transfer. */
export function isTransient(error: string | undefined): boolean {
  return !!error && !PERMANENT.test(error) && TRANSIENT.test(error);
}
