# How Ferry works

The browser talks to Ferry, Ferry talks to rclone's remote-control daemon (the engine),
and rclone moves the files. The files never pass through Ferry.

## Transfers

- An interrupted transfer (engine restart, network or NAS timeout) resumes by
  itself: 5 tries in a row, from 1 minute to 3 hours apart. Stop calls it off.
- Two copies at once per device (`FERRY_MAX_COPIES`); more wait in a queue.
- After a copy, every source file must be at the destination with the same size.
  rclone reports differences only in the job's *output*, never as a failed job:
  read them with `readCheck` in `src/lib/rcd.ts`.
- Each engine job gets its own group name, because rclone reuses job numbers
  after a restart.

## Where things are

- `src/app/api/` route handlers: auth, devices, dropbox browsing, engine
  status, settings, transfers.
- `src/lib/rcd.ts` the rclone rcd client (HTTP, or curl over SSH).
- `src/lib/jobs.ts` transfer job records; `src/lib/tracker.ts` polls them.
- `src/lib/autopilot/` weekly archive planner: folder layout, inventory, rules, Claude
  planner, executor, scheduler. `src/lib/pings.ts` sends Pings notifications.
- `data/` runtime state, never in git.
