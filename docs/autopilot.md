# Autopilot

> Autopilot can delete files. Check a few dry-run plans before you switch it to Live.

`/autopilot` runs the storage housekeeping every week (Sunday 22:00 by default) so
months move off Dropbox without anyone remembering to. Choose the archive device
under Rules on that page first; until then it does nothing. The day and hour are
set there too. If the clocks go forward over that hour, that week's run starts in
the hour after it.

1. **Scan** both tiers: every month folder on Dropbox and on the archive
   device (nested or flat inside its year), with sizes, file counts, newest edit
   and a by-kind breakdown. Archive scans are cached for 30 days; Dropbox
   months at least 3 months old that the archive already holds, for 28. A
   standing rule that is on reads its side again on every run.
2. **Rules** (`src/lib/autopilot/rules.ts`) decide what's *allowed*: archive
   months at least `archiveAfterMonths` old; remove a month from Dropbox only
   when the archive holds it; delete from the archive only after
   `minKeepMonths` (hard floor 6, the client promise); clear only rebuildable
   caches.
3. **Claude** (`src/lib/autopilot/planner.ts`, Opus 5.6 via headless Claude Code
   on the subscription) chooses among
   those: holds back months still being edited, picks what to prune and only
   as much as needed, spots anomalies, and writes the summary. Anything it names
   that the rules didn't allow is dropped and listed as blocked. Without a
   token, or if the call fails (usage limit included), the built-in rules plan
   instead.
4. **Execute** (`src/lib/autopilot/run.ts`, every 20 seconds): archives start on
   their own, one at a time, oldest month first, each only when its whole copy
   fits above the device reserve, then verify. Every deletion waits for a
   one-tap approval, unless one of the two standing rules under Rules covers it.
   Both are off until switched on, and work only in Live. The second is
   locked off in this build (see below):
   - **Keep free on Dropbox (TB)**: when Dropbox has less than this free, the
     oldest months that are verified on the archive leave Dropbox, as few as it
     takes. Each is re-verified file by file right before it goes.
   - **Make room on the archive**: when a month to archive doesn't fit, the
     archive's oldest months past the 6-month promise are deleted, at most two
     at a time, and newer months wait behind the one the room was made for. It
     waits while any copy to the archive is running. It never deletes a month
     whose files are still on Dropbox, one changed in the last week, or one you
     said no to, and it never empties the recycle bin. If a deletion it made
     didn't bring the space back, it stops deleting for that month on its own
     and asks for your OK instead.
   A rule deletes nothing on a run that couldn't read everything. What a rule
   couldn't do is in the run's summary after "Needs a look". Archive
   deletions also empty that folder out of the NAS's recycle bin, or no space
   comes back.

   **Make room is locked.** It can't be switched on from the page, the API or
   `policy.json` unless the server runs with `FERRY_MAKE_ROOM_RULE=on`. Until
   then an archive deletion is proposed and waits for one tap, as before. Known
   cases it still gets wrong, to fix before unlocking: a waiting copy whose only
   missing files are junk (a `.DS_Store`) counts as needing room; a deletion
   that ended as failed isn't counted by the "space didn't come back" check;
   a month with two folders on the archive can be given room it doesn't need.
5. **Notify** you of the summary, approval requests and results, if a
   notification service is set up.

It starts in **dry run**: it plans and reports but moves nothing. Switch to
Live on the page once the plans look right.

Settings in the env file:

| Variable | Purpose |
|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude planner, billed to the Claude subscription. From `claude setup-token`. Unset = built-in rules only. Needs Claude Code installed on the box (`npm i -g @anthropic-ai/claude-code`). |
| `FERRY_PINGS_URL` | Notification service. Ferry sends `POST /v1/notify` with `to`, `title`, `message`, `level`, `url` and `key`. It was written for Pings Dispatch, a private team messenger; a small bridge to ntfy or Slack would do. |
| `FERRY_PINGS_TOKEN` | Its bearer token |
| `FERRY_MAKE_ROOM_RULE` | `on` unlocks the make-room rule. Leave unset. |
| `FERRY_PUBLIC_URL` | Base for links in notifications, default `http://localhost:3000` |

If pings stop arriving, the Autopilot page and `ferry_status` say so. Set the
recipient under Rules, or with `FERRY_NOTIFY_TO` before the first save.

Everything else is in [.env.example](../.env.example). State lives in `data/autopilot/` (`policy.json`, `runs.json`,
`actions.json`, `scan-cache.json`, `pings.json`).

The engine has to be up for any of this, so make sure something restarts it after a
reboot.

## Folder names

Browsing and copying work with any folders. Autopilot works on **one folder per
month**, and needs to know what yours are called:

| Variable | Default | Meaning |
|---|---|---|
| `FERRY_DROPBOX_MONTHS` | `Real Estate/{year}/Working Files` | Dropbox folder holding a year's month folders |
| `FERRY_ARCHIVE_YEAR` | `RealEstate-{year}` | The archive's folder for a year, on the device's share |
| `FERRY_MONTH_FOLDER` | `WF {n}_` | How a month folder's name starts; `{n}` is the month's number |
| `FERRY_RECYCLE_BIN` | `@Recycle` | The NAS's recycle bin: `"#recycle"` on Synology, empty for none |

The defaults find `Real Estate/2026/Working Files/WF 7_Jul` and archive it to
`RealEstate-2026/WF 7_Jul`. For `Shoots/2026/7 - July` archived to
`Old/2026/7 - July`:

```bash
FERRY_DROPBOX_MONTHS="Shoots/{year}"
FERRY_ARCHIVE_YEAR="Old/{year}"
FERRY_MONTH_FOLDER="{n} - "
```

Choose a month pattern that no other folder matches: with `{n}_`, a folder called
`3_Main Street` is March. A setting Ferry can't read one way only is an error, and
then nothing is deleted. Each action also remembers which Dropbox and archive device
it was planned for, and stops if you've changed them since.
