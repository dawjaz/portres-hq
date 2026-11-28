// Test kolektora YouTube na udawanych odpowiedziach API: `npm test`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "hq-test-"));
const { db, migrate, warsawDay } = await import("../src/db.js");
const { runCollectors } = await import("../src/runner.js");
migrate();

let state = { views: 10000, likes: [40, 7], subs: 712 };
const calls = [];
globalThis.fetch = async (url) => {
  const u = new URL(url); calls.push(u.pathname.split("/").pop() + "?" + [...u.searchParams.keys()].join(","));
  const ep = u.pathname.split("/").pop();
  const json = b => ({ ok: true, status: 200, json: async () => b });
  if (ep === "channels") {
    assert.equal(u.searchParams.get("forHandle"), "@portresgame");
    return json({ items: [{ id: "UCxyz", snippet: { title: "PorTres" }, statistics: { viewCount: String(state.views), subscriberCount: String(state.subs), hiddenSubscriberCount: false, videoCount: "2" }, contentDetails: { relatedPlaylists: { uploads: "UUxyz" } } }] });
  }
  if (ep === "playlistItems") return json({ items: [{ contentDetails: { videoId: "v1" } }, { contentDetails: { videoId: "v2" } }] });
  if (ep === "videos") return json({ items: [
    { id: "v1", snippet: { title: "Career mode trailer", publishedAt: "2026-11-20T10:00:00Z" }, statistics: { viewCount: "8000", likeCount: String(state.likes[0]), commentCount: "5" } },
    { id: "v2", snippet: { title: "Devlog #13", publishedAt: "2026-11-27T10:00:00Z" }, statistics: { viewCount: "2000", likeCount: String(state.likes[1]) } },
  ] });
  if (ep === "commentThreads") return json({ items: [
    { snippet: { videoId: "v2", topLevelComment: { id: "c1", snippet: { videoId: "v2", authorDisplayName: "Carlos", authorChannelId: { value: "UCfan" }, textOriginal: "¿Modo online?", publishedAt: "2026-11-28T10:00:00Z" } } } },
    { snippet: { videoId: "v1", topLevelComment: { id: "c2", snippet: { videoId: "v1", authorDisplayName: "PorTres", authorChannelId: { value: "UCxyz" }, textOriginal: "Thanks!", publishedAt: "2026-11-28T11:00:00Z" } } } },
  ] });
  return { ok: false, status: 404, json: async () => ({ error: { message: "nope" } }) };
};

const env = { YT_API_KEY: "test", YT_HANDLE: "portresgame" };

test("pierwszy odczyt zapisuje kanał, filmy i komentarze", async () => {
  const r = await runCollectors(env, { log() {}, error: console.error });
  assert.equal(r.length, 1); assert.ok(r[0].ok, r[0].message);
  const day = db.prepare("SELECT * FROM daily_stats WHERE platform = 'yt'").get();
  assert.equal(day.day, warsawDay()); assert.equal(day.followers, 712); assert.equal(day.views, 0); assert.equal(day.shares, null);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM posts").get().n, 2);
  const acts = db.prepare("SELECT * FROM activity").all();
  assert.equal(acts.length, 1, "własny komentarz kanału pominięty");
  assert.equal(acts[0].post_title, "Devlog #13"); assert.equal(acts[0].status, "new");
  assert.match(acts[0].url, /watch\?v=v2&lc=c1/);
  assert.ok(calls.every(c => c.includes("key")), "każde zapytanie z kluczem");
});

test("kolejny odczyt tego samego dnia liczy przyrost od pierwszego", async () => {
  db.prepare("UPDATE activity SET status = 'seen'").run();
  state = { views: 10350, likes: [44, 9], subs: 715 };
  await new Promise(r => setTimeout(r, 5));
  const r = await runCollectors(env, { log() {}, error: console.error });
  assert.ok(r[0].ok);
  const day = db.prepare("SELECT * FROM daily_stats WHERE platform = 'yt'").get();
  assert.equal(day.followers, 715); assert.equal(day.views, 350); assert.equal(day.likes, 6); assert.equal(day.comments, 0);
  assert.equal(db.prepare("SELECT status FROM activity").get().status, "seen", "status przeczytania zachowany");
  assert.equal(db.prepare("SELECT likes FROM posts WHERE id = 'yt:v1'").get().likes, 44);
});

test("kanał bez filmów: 404 na playlistItems nie jest błędem", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const ep = new URL(url).pathname.split("/").pop();
    if (ep === "playlistItems") return { ok: false, status: 404, json: async () => ({ error: { message: "The playlist identified with the request's playlistId parameter cannot be found.", errors: [{ reason: "playlistNotFound" }] } }) };
    if (ep === "commentThreads") return { ok: true, status: 200, json: async () => ({ items: [] }) };
    return orig(url);
  };
  state.subs = 1;
  const r = await runCollectors(env, { log() {}, error() {} });
  globalThis.fetch = orig;
  assert.ok(r[0].ok, r[0].message);
  assert.match(r[0].message, /nie ma jeszcze filmów/);
  assert.equal(db.prepare("SELECT followers FROM daily_stats WHERE platform = 'yt'").get().followers, 1);
});

test("brak klucza = kolektor pominięty", async () => {
  const r = await runCollectors({}, { log() {}, error() {} });
  assert.equal(r.length, 0);
});
