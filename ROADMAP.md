# Roadmap

What would make Ferry better, sorted by size. Nothing here has a date. To take one, open
an issue with its title (or comment if there is one) and see
[how a change gets in](CONTRIBUTING.md#how-a-change-gets-in).

**Where it's going:** first easy to try, then useful beyond the setup it was born in, then
safe to leave alone. In that order, because each step brings the people who help with the
next.

## Small: good for a first contribution

An evening each, and no knowledge of the deletion code needed.

| Task | Where to look | Done when |
|---|---|---|
| **Show "select" without a mouse.** The button appears only on hover, so keyboard and touch users can't see it. | `src/app/page.tsx` | It shows on focus and on touch screens |
| **Remove a device from the page.** The API can already do it; there is no button. | `src/app/page.tsx`, `src/app/api/devices/[id]` | A button with a confirmation; refused while it's Autopilot's archive device |
| **Choose Autopilot's day and hour on the page.** The API accepts both. | `src/app/autopilot/page.tsx` | Both can be set under Rules |
| **A systemd example.** One unit for rclone, one for Ferry. | new `docs/` page | Someone can follow it on a clean Debian machine |
| **Tell us about your NAS.** Synology, TrueNAS, Unraid: what worked, what didn't. | an issue | It's in the docs |

## Medium

Open an issue first with your approach.

| Task | Why |
|---|---|
| **A demo mode** (`npm run demo`): a stand-in engine and sample data | Try or change the interface without Dropbox, a NAS or rclone. The most helpful one for other contributors |
| **Docker Compose**: Ferry and rclone together | The quickest honest way to try it |
| **Notifications by ntfy, email, Slack or Discord** | Today they need a private service (`src/lib/pings.ts`) |
| **Slow down login attempts, and a `Secure` cookie behind HTTPS** | See [SECURITY.md](SECURITY.md) |
| **Tests for the SSH transport** | It has none (`src/lib/rcd.ts`) |
| **A light theme** | All colours are already tokens in `globals.css` |

## Large: let's design these together

| Task | What makes it hard |
|---|---|
| **Sources other than Dropbox.** rclone reads dozens. | "Dropbox" is in the names, the checks and the rules. Start with copying, then Autopilot |
| **Folders that aren't months**: by client, by project | The rules and the deletion checks reason in months |
| **Different rights for different people** | Everyone signed in can approve a deletion today |
| **Finish the "make room" rule** | It deletes from the archive without asking, so it's locked. The [known gaps](docs/autopilot.md) come first, each with a test |

## Not planned

- **Syncing both ways.** Ferry copies one way, and that keeps it easy to trust.
- **A hosted version.** Your files and passwords stay on your network.
- **Fewer checks before deleting**, for speed.

## For maintainers

- Answer new issues and pull requests within a week, even if only to say when.
- Turn a roadmap row into an issue when someone could start on it today. Label the small
  ones `good first issue` and the medium ones `help wanted`.
- Read a stranger's change before running `scripts/remote-check.sh`: it runs their code.
- Once someone has had a few good changes merged, invite them to help review.
