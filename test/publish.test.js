import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "hq-pub-"));
const { db, migrate, setMeta } = await import("../src/db.js");
const q = await import("../src/publish/queue.js");
const s = await import("../src/publish/scheduler.js");
const buffer = await import("../src/publish/buffer.js");
const xpost = await import("../src/publish/xpost.js");
migrate();

const root = mkdtempSync(join(tmpdir(), "hq-queue-"));
const dir = join(root, "queue", "2026-12-22-freeze");
const post = (extra = {}) => ({ date: "2026-12-22", time: "18:00", media: ["a.mp4"],
  targets: { ig: { text: "i" }, tt: { text: "t" }, yt: { title: "T", text: "y" }, x: { text: "x" } }, ...extra });
const write = p => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "a.mp4"), "video"); writeFileSync(join(dir, "post.json"), JSON.stringify(p)); };
const source = q.makeSource({ QUEUE_DIR: root });
const all = () => db.prepare("SELECT * FROM publish_jobs ORDER BY platform").all();
const one = p => s.parseJob(db.prepare("SELECT * FROM publish_jobs WHERE platform = ?").get(p));
const approve = () => db.prepare("UPDATE publish_jobs SET status = 'approved'").run();
const due = Date.parse("2026-12-22T17:00:00Z");
const ok = { missing: () => [], publish: async () => ({ status: "published", id: "1" }), check: async () => null };
const fake = a => ({ ig: a, tt: a, yt: a, x: a });
const res = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

beforeEach(async () => { db.exec("DELETE FROM publish_jobs"); setMeta("publish_paused", "0"); write(post()); await q.syncQueue(source); });

test("czas warszawski zimą i latem, złe daty odrzucone", () => {
  assert.equal(q.warsawTime("2026-12-22", "18:00"), due);
  assert.equal(q.warsawTime("2027-07-01", "18:00"), Date.parse("2027-07-01T16:00:00Z"));
  assert.throws(() => q.warsawTime("2026-02-30", "18:00"));
  assert.throws(() => q.warsawTime("2026-12-22", "24:00"));
});

test("walidacja: za długi X, ścieżki w nazwach, brak wideo", () => {
  assert.throws(() => q.validate(post({ targets: { x: { text: "🎾".repeat(141) } } })), /280/);
  assert.throws(() => q.validate(post({ media: ["../x.mp4"] })), /niedozwolony/);
  assert.throws(() => q.validate(post({ media: [] , targets: { tt: { text: "a" } } })), /mp4/);
});

test("nic nie wychodzi bez zatwierdzenia", async () => {
  let n = 0;
  await s.tick({}, { now: due, adapters: fake({ ...ok, publish: async () => (n++, ok.publish()) }) });
  assert.equal(n, 0);
  assert.deepEqual(all().map(j => j.status), ["draft", "draft", "draft", "draft"]);
});

test("zatwierdzone wychodzą o czasie i tylko raz", async () => {
  let n = 0;
  const adapters = fake({ ...ok, publish: async () => (n++, ok.publish()) });
  approve();
  await s.tick({}, { now: due - 3600000, adapters });
  assert.equal(n, 0);
  await Promise.all([s.tick({}, { now: due, adapters }), s.tick({}, { now: due, adapters })]);
  await s.tick({}, { now: due + 60000, adapters });
  assert.equal(n, 4);
});

test("wstrzymanie i spóźnienie ponad 3 h", async () => {
  let n = 0;
  const adapters = fake({ ...ok, publish: async () => (n++, ok.publish()) });
  approve(); setMeta("publish_paused", "1");
  await s.tick({}, { now: due, adapters });
  setMeta("publish_paused", "0");
  await s.tick({}, { now: due + s.LATE_LIMIT + 1000, adapters });
  assert.equal(n, 0);
  assert.equal(one("x").status, "missed");
});

test("niepewny wynik → 'check' bez ponawiania; pewny błąd → 'error'", async () => {
  approve();
  const adapters = { ...fake(ok), x: { ...ok, publish: async () => { throw Object.assign(new Error("timeout"), { uncertain: true }); } },
    ig: { ...ok, publish: async () => { throw new Error("odrzucone"); } } };
  await s.tick({}, { now: due, adapters });
  await s.tick({}, { now: due + 60000, adapters });
  assert.equal(one("x").status, "check");
  assert.equal(one("ig").status, "error");
});

test("zmiana treści cofa zatwierdzenie, błędny wpis nie wyjdzie, usunięty znika", async () => {
  approve();
  write(post({ targets: { ...post().targets, x: { text: "nowy" } } })); await q.syncQueue(source);
  assert.equal(one("x").status, "draft");
  assert.equal(one("ig").status, "approved");
  write(post({ date: "źle" }));
  assert.equal((await q.syncQueue(source)).length, 1);
  assert.ok(all().every(j => j.status === "draft"));
  rmSync(dir, { recursive: true });
  await q.syncQueue(source);
  assert.equal(all().length, 0);
});

test("Buffer: reel, tytuł YouTube, adres mediów, potwierdzenie", async () => {
  const sent = [];
  const f = async (_u, o) => {
    const { query, variables } = JSON.parse(o.body);
    if (query.includes("organizations")) return res({ data: { account: { organizations: [{ id: "o" }] } } });
    if (query.includes("channels(")) return res({ data: { channels: ["instagram", "tiktok", "youtube"].map(v => ({ id: v, service: v, name: v })) } });
    if (query.includes("createPost")) { sent.push(variables.input); return res({ data: { createPost: { post: { id: "p1" } } } }); }
    return res({ data: { post: { status: "sent", externalLink: "https://e/1" } } });
  };
  for (const p of ["ig", "yt"]) assert.equal((await buffer.publish({ BUFFER_API_KEY: "k" }, one(p), s.mediaUrls({}, one(p)), f)).status, "submitted");
  assert.deepEqual(sent[0].metadata.instagram, { type: "reel", shouldShareToFeed: true });
  assert.equal(sent[1].metadata.youtube.title, "T");
  assert.match(sent[0].assets[0].video.url, /^https:\/\/hq\.portresgame\.com\/m\/[\w-]{24}\/a\.mp4$/);
  assert.equal((await buffer.check({ BUFFER_API_KEY: "k" }, { external_id: "p1" }, f)).status, "published");
});

test("X: upload wideo i post; 403 przy poście to pewny błąd, 500 niepewny", async () => {
  const env = { X_API_KEY: "a", X_API_SECRET: "b", X_ACCESS_TOKEN: "c", X_ACCESS_SECRET: "d" };
  const calls = [];
  const f = status => async url => {
    const p = url.pathname.slice(3); calls.push(p);
    if (p === "tweets") return res({ data: { id: "9" }, detail: "nie" }, status);
    return res({ data: { id: "m", processing_info: p.endsWith("finalize") ? { state: "pending" } : { state: "succeeded" } } });
  };
  const r = await xpost.publish(env, one("x"), [], f(201), async () => {});
  assert.equal(r.url, "https://x.com/portresgame/status/9");
  assert.deepEqual(calls, ["media/upload/initialize", "media/upload/m/append", "media/upload/m/finalize", "media/upload", "tweets"]);
  await assert.rejects(xpost.publish(env, one("x"), [], f(403), async () => {}), e => !e.uncertain && /Read and write/.test(e.message));
  await assert.rejects(xpost.publish(env, one("x"), [], f(500), async () => {}), e => e.uncertain === true);
});
