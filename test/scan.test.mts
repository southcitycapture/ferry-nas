/** Reading a month in pieces: the same totals as in one go, gently, all or nothing. */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Entry = { Path: string; Name: string; Size: number; ModTime: string; IsDir: boolean };
let files: Entry[] = [];
let broken = "";
let asked: { remote: string; recurse: boolean; checkers: number }[] = [];
let load = 0;
let peak = 0;

const file = (Path: string, Size: number, ModTime = "2026-01-01T00:00:00Z"): Entry => ({ Path, Name: Path.split("/").pop()!, Size, ModTime, IsDir: false });
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const p = JSON.parse(body) as { remote: string; opt: { recurse?: boolean; filesOnly?: boolean }; _config: { Checkers: number } };
    asked.push({ remote: p.remote, recurse: !!p.opt.recurse, checkers: p._config.Checkers });
    load += p._config.Checkers;
    peak = Math.max(peak, load);
    setTimeout(() => {
      load -= p._config.Checkers;
      if (p.remote === broken) {
        res.statusCode = 500;
        return res.end(JSON.stringify({ error: "directory not found", status: 500 }));
      }
      const under = files.filter((f) => f.Path.startsWith(`${p.remote}/`));
      const rest = (f: Entry) => f.Path.slice(p.remote.length + 1).split("/");
      const dirs = [...new Set(under.filter((f) => rest(f).length > 1).map((f) => rest(f)[0]))];
      const list = p.opt.recurse
        ? under
        : [...under.filter((f) => rest(f).length === 1), ...dirs.map((d) => ({ Path: `${p.remote}/${d}`, Name: d, Size: -1, ModTime: "2030-01-01T00:00:00Z", IsDir: true }))];
      res.end(JSON.stringify({ list }));
    }, 10);
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
process.env.FERRY_RC_TRANSPORT = "http";
process.env.FERRY_RC_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const { scanFolder } = await import("@/lib/autopilot/inventory");

beforeEach(() => {
  files = [];
  broken = "";
  asked = [];
  load = peak = 0;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

test("every file counts once: at the top, nested, and in caches", async () => {
  files = [
    file("m/top.mov", 1),
    file("m/a/1.mov", 10),
    file("m/a/deep/er/2.jpg", 20, "2026-05-05T00:00:00Z"),
    file("m/Media Cache/x.bin", 40),
    file("m/b/3.pek", 80),
    file("other/no.mov", 1000),
  ];
  assert.deepEqual(await scanFolder("db:", "m"), {
    bytes: 151, count: 5, cacheBytes: 120, cacheCount: 2, byKind: { video: 11, photo: 20, cache: 120 }, newestModTime: "2026-05-05T00:00:00.000Z",
  });
  assert.ok(asked.every((q) => q.remote !== "m" || !q.recurse), "never the whole month in one reply");
});

test("never more than four listings at once, however the month is divided", async () => {
  for (const n of [0, 1, 2, 3, 4, 25, 130]) {
    files = Array.from({ length: n }, (_, i) => file(`m/${i}/x.mov`, 1));
    peak = 0;
    assert.equal((await scanFolder("db:", "m")).count, n);
    assert.ok(peak <= 4, `${n} folders: ${peak}`);
  }
});

test("a month that is one big folder is divided further down, each folder listed once", async () => {
  files = Array.from({ length: 300 }, (_, i) => file(`m/all/${i % 150}/${i}/x.mov`, 1));
  assert.equal((await scanFolder("db:", "m")).count, 300);
  const pieces = asked.filter((q) => q.recurse).map((q) => q.remote);
  assert.equal(pieces.length, 150);
  assert.equal(new Set(asked.map((q) => q.remote)).size, asked.length);
});

test("one unreadable piece fails the whole scan, and stops asking", async () => {
  files = Array.from({ length: 140 }, (_, i) => file(`m/${i}/x.mov`, 1));
  broken = "m/3";
  await assert.rejects(scanFolder("db:", "m"), /directory not found/);
  assert.ok(asked.length < 15, `${asked.length} calls`);
  assert.equal(load, 0, "nothing still running");
});
