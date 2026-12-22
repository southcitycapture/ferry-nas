# Contributing to Ferry

Bug reports, fixes and support for other setups are welcome. For anything large,
open an issue first so we can agree on the approach.

## Run it

You need Node 22.18 or newer and [rclone](https://rclone.org/install/).

```bash
npm install
npm run lint
npm run typecheck
npm test
npm run build
```

Please run them yourself: nothing runs automatically on a pull request. A maintainer
reads the change, then runs the same checks on their own machine with
`scripts/remote-check.sh`, and the result shows on the commit. The tests start a private rclone on your machine with
temporary folders. They need no Dropbox or NAS, and touch neither. Without rclone,
the tests that need it are skipped, so install it before you rely on a pass.

To try the app without a Dropbox account, give rclone two `alias` remotes that point
at local folders. `test/engine.test.mts` shows how.

## Rules for code that deletes

People trust Ferry with the only copy of their work.

- Every safety property lives in code: `rules.ts` decides what is allowed and
  `guards.ts` checks again right before a deletion. Never rely on a prompt.
- When something can't be read or is unclear, do nothing and say so.
- A change to `src/lib/autopilot/` or to a delete in `src/lib/rcd.ts` needs a test
  that fails without it, including for what must *not* be deleted.
- Folder names come from `layout.ts`. Don't write one into the code.

## Pull requests

- One change per pull request, with what it does and how you tested it.
- Leave out real host names, addresses, folder listings and tokens, in code, tests
  and screenshots.
- This Next.js version differs from older ones. Its docs are in
  `node_modules/next/dist/docs/`.

By contributing you agree that your work is released under the [MIT license](LICENSE).
