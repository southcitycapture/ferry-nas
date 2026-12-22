<p align="center">
  <img src="docs/images/hero.svg" alt="Ferry: Dropbox to your NAS, checked on arrival. A ferry carries months of work, as containers, from a Dropbox quay to a NAS." width="100%">
</p>

<p align="center">
  <a href="#set-up"><b>Set up</b></a> &nbsp;·&nbsp;
  <a href="docs/autopilot.md"><b>Autopilot</b></a> &nbsp;·&nbsp;
  <a href="docs/how-it-works.md"><b>How it works</b></a> &nbsp;·&nbsp;
  <a href="ROADMAP.md"><b>Roadmap</b></a> &nbsp;·&nbsp;
  <a href="CONTRIBUTING.md"><b>Contribute</b></a>
</p>

Dropbox fills up, and the finished work belongs on the NAS. Ferry moves it there and
makes sure it arrived. It's a small web app for your own network, built on
[rclone](https://rclone.org) and made for teams with terabytes of photos and video.

## Copy a folder, and know it arrived

Pick a Dropbox folder, pick a device, press Start.

<img src="docs/images/transfers.png" alt="Ferry's main page: Dropbox folders on the left, two NAS devices with their free space on the right, and transfers with live progress and verified badges below." width="100%">

- **It picks up where it stopped.** After a restart or a network problem it resumes by itself.
- **It leaves room.** A copy stops before the device goes below the free space you reserve.
- **It checks.** Every source file must be at the destination with the same size.
- **It keeps going without you.** Close the tab; the server follows the copy and queues the next.

## Let Autopilot do it every week

If you keep one folder per month, Autopilot archives the finished ones and tells you
what can go. Claude can write the plan, or built-in rules do. Either way, fixed rules
in the code decide what is allowed.

<img src="docs/images/journey.svg" alt="One month's journey: copy, check, ask, check again, then make room on Dropbox." width="100%">

<img src="docs/images/autopilot.png" alt="The Autopilot page: space on Dropbox and the archive, this week's plan in plain English, and a removal waiting for approval." width="100%">

> [!IMPORTANT]
> **Autopilot can delete files.** It starts in dry run, which only plans. In Live,
> deletions wait for your approval unless you switch on a standing rule. Read
> [how it works](docs/autopilot.md) first. Ferry is not a backup.

## Set up

You need Node 22.18 or newer, and rclone on a machine that can reach both Dropbox
and the NAS (often the NAS itself).

1. On that machine, add your Dropbox to rclone with `rclone config`. Name the
   remote `db`, or set `FERRY_DROPBOX_REMOTE` to its name.
2. Start the engine there, and keep it running (systemd, tmux, cron):

   ```bash
   rclone rcd --rc-addr 127.0.0.1:5572 --rc-user ferry --rc-pass "<password>"
   ```

   Keep it on `127.0.0.1`. Whoever reaches it controls every remote it knows.
3. Start Ferry:

   ```bash
   git clone https://github.com/southcitycapture/ferry-nas.git && cd ferry-nas
   cp .env.example .env.local   # then fill in the Required part
   npm install
   npm run dev                  # http://localhost:3000
   ```

4. Create an account on `/signup` with your invite code, then add your NAS with
   **+ Add** under Destination.

For production, run `npm run build` and `npm start` as a service, with the env file
loaded. Ferry follows transfers from the server, so it must be one long-running
process, not serverless. Put it behind HTTPS or a private network: see
[SECURITY.md](SECURITY.md). `scripts/deploy.sh` is an example for a Proxmox container.

Using Autopilot? [Tell it what your folders are called](docs/autopilot.md#folder-names).

<details>
<summary><b>Accounts and passwords</b></summary>

Anyone with the team invite code (`FERRY_APP_PASSWORD` in the env file) can
create an account on `/signup`. Passwords are stored scrypt-hashed in
`data/users.json`.

- **Change your own password:** click your username in the app header.
- **Forgotten password:** on the box, in the app directory:

  ```bash
  npm run set-password <username>
  ```

  It prompts for the new password with echo off.

- **Change the invite code:** edit `FERRY_APP_PASSWORD` in the env file and
  restart Ferry. Existing accounts are unaffected.

</details>

<details>
<summary><b>Claude and other agents (MCP)</b></summary>

`mcp/` is an MCP server over Ferry's API. Set `FERRY_AGENT_TOKEN` on the server, put
the same value in `~/.config/ferry/agent-token` and Ferry's address in
`~/.config/ferry/url`, then:

```bash
cd mcp && npm install
claude mcp add ferry --scope user -- node "$PWD/ferry-mcp.mjs"
```

An agent with this token can approve deletions.

</details>

## Help build it

Ferry began as one studio's tool, so support for other setups is the most useful thing
you can add. The [roadmap](ROADMAP.md) has tasks sorted by size, including small ones for
a first contribution. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run it and how a
change gets in.

[MIT license](LICENSE) · [Report a security problem](SECURITY.md)
