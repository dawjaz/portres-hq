// Test kolektora Instagrama na udawanych odpowiedziach API: `npm test`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "hq-ig-"));
const { db, migrate, getMeta } = await import("../src/db.js");
const ig = await import("../src/collectors/instagram.js");
migrate();

const DAY = 86400000;
let state = {};
const ctxFor = (now) => ({
  now, dayStart: now - (now % DAY),
  lastRawBefore: () => null, firstRawSince: () => null,
  getState: () => state, setState: s => { state = JSON.parse(JSON.stringify(s)); },
});

function fakeApi(opts = {}) {
  const seen = [];
  const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
  const f = async (url) => {
    const u = new URL(url); const p = u.pathname; seen.push({ p, token: u.searchParams.get("access_token"), q: Object.fromEntries(u.searchParams) });
    if (opts.badToken) return json({ error: { message: "Invalid OAuth access token", code: 190 } }, 400);
    if (p === "/refresh_access_token") return json({ access_token: "TOKEN-2", token_type: "bearer", expires_in: 5184000 });
    if (p.endsWith("/me")) return json({ user_id: "17841", username: "portresgame", followers_count: 42, follows_count: 3, media_count: 2 });
    if (p.endsWith("/me/media")) return json({ data: [
      { id: "m1", caption: "Desert arena reveal 🏜️\n#padel", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/abc/", timestamp: "2026-11-27T18:00:00+0000", like_count: 30, comments_count: 2 },
      { id: "m2", caption: "", media_type: "IMAGE", media_product_type: "FEED", permalink: "https://www.instagram.com/p/def/", timestamp: "2026-11-20T18:00:00+0000", like_count: 10, comments_count: 0 },
    ], paging: { cursors: { after: "x" } } });
    if (p.endsWith("/m1/insights")) return json({ data: [{ name: "views", period: "lifetime", values: [{ value: 900 }] }, { name: "shares", period: "lifetime", values: [{ value: 7 }] }] });
    if (p.endsWith("/m2/insights")) return json({ data: [{ name: "views", period: "lifetime", values: [{ value: 150 }] }, { name: "shares", period: "lifetime", values: [{ value: 1 }] }] });
    if (p.endsWith("/m1/comments")) return json({ data: [
      { id: "c1", text: "Cuando sale?? 🔥", username: "padel.marta", timestamp: "2026-11-28T09:00:00+0000" },
      { id: "c2", text: "Soon!", username: "portresgame", timestamp: "2026-11-28T10:00:00+0000" },
    ] });
    if (p.endsWith("/me/insights")) return json({ data: [{ name: "views", period: "day", total_value: { value: 321 } }] });
    return json({ error: { message: "unknown " + p } }, 404);
  };
  f.seen = seen;
  return f;
}

const env = { IG_ACCESS_TOKEN: "TOKEN-1" };

test("odczyt profilu, postów, insights i komentarzy", async () => {
  const api = fakeApi();
  const out = await ig.collect(env, ctxFor(Date.parse("2026-11-28T12:00:00Z")), api);
  assert.equal(out.followers, 42);
  assert.equal(out.posts.length, 2);
  const m1 = out.posts.find(p => p.id === "m1");
  assert.equal(m1.title, "Desert arena reveal 🏜️"); assert.equal(m1.views, 900); assert.equal(m1.shares, 7); assert.equal(m1.likes, 30);
  assert.equal(out.posts.find(p => p.id === "m2").title, "(feed)");
  assert.equal(out.activity.length, 1, "własny komentarz pominięty");
  assert.equal(out.activity[0].author, "padel.marta"); assert.equal(out.activity[0].post_title, "Desert arena reveal 🏜️");
  assert.equal(out.day.views, 321, "wyświetlenia konta od północy z /me/insights");
  assert.ok(!api.seen.some(s => s.p === "/refresh_access_token"), "świeży token nie jest od razu odświeżany");
  assert.ok(api.seen.every(s => s.token === "TOKEN-1"));
  const ins = api.seen.find(s => s.p.endsWith("/me/insights"));
  assert.equal(ins.q.metric_type, "total_value");
});

test("po 3 dniach token jest odświeżany i zapamiętany", async () => {
  const api = fakeApi();
  await ig.collect(env, ctxFor(Date.parse("2026-12-01T13:00:00Z")), api);
  assert.ok(api.seen.some(s => s.p === "/refresh_access_token"));
  assert.equal(state.token, "TOKEN-2");
  const api2 = fakeApi();
  await ig.collect(env, ctxFor(Date.parse("2026-12-01T19:00:00Z")), api2);
  assert.ok(api2.seen.every(s => s.token === "TOKEN-2"), "kolejne zapytania nowym tokenem");
  assert.ok(!api2.seen.some(s => s.p === "/refresh_access_token"));
});

test("nowy token w Coolify zastępuje zapisany", async () => {
  const api = fakeApi();
  await ig.collect({ IG_ACCESS_TOKEN: "TOKEN-NEW" }, ctxFor(Date.parse("2026-12-02T12:00:00Z")), api);
  assert.ok(api.seen.every(s => s.token === "TOKEN-NEW"));
});

test("nieważny token: czytelny błąd", async () => {
  state = {};
  await assert.rejects(ig.collect(env, ctxFor(Date.now()), fakeApi({ badToken: true })), /nieważny lub wygasł/);
});

test("missing() zgłasza brak tokenu", () => {
  assert.deepEqual(ig.missing({}), ["IG_ACCESS_TOKEN"]);
  assert.equal(ig.enabled(env), true);
});

test("runner zapisuje stan kolektora w bazie", async () => {
  const { runCollectors } = await import("../src/runner.js");
  globalThis.fetch = fakeApi();
  const r = await runCollectors({ IG_ACCESS_TOKEN: "TOKEN-1" }, { log() {}, error() {} });
  assert.ok(r.find(x => x.platform === "ig").ok);
  assert.match(getMeta("state:ig"), /TOKEN-1/);
  assert.equal(db.prepare("SELECT followers FROM daily_stats WHERE platform = 'ig'").get().followers, 42);
});

test("Unified Login: token EAA → graph.facebook.com, konto z assigned_instagram_accounts, bez odświeżania", async () => {
  state = {};
  const seen = [];
  const json = b => ({ ok: true, status: 200, json: async () => b });
  const api = async (url) => {
    const u = new URL(url); const p = u.pathname; seen.push({ host: u.host, p });
    if (p === "/v26.0/me/assigned_instagram_accounts") return json({ data: [{ id: "1784100", username: "portresgame" }] });
    if (p === "/v26.0/1784100") return json({ id: "1784100", username: "portresgame", followers_count: 5, media_count: 0 });
    if (p === "/v26.0/1784100/media") return json({ data: [] });
    if (p === "/v26.0/1784100/insights") return json({ data: [{ name: "views", total_value: { value: 12 } }] });
    return { ok: false, status: 404, json: async () => ({ error: { message: "unknown " + p } }) };
  };
  const fbEnv = { IG_ACCESS_TOKEN: "EAAtest" };
  const out = await ig.collect(fbEnv, ctxFor(Date.parse("2026-12-10T12:00:00Z")), api);
  assert.equal(out.followers, 5); assert.equal(out.day.views, 12); assert.equal(out.raw.mode, "facebook");
  assert.ok(seen.every(s => s.host === "graph.facebook.com"));
  assert.equal(state.igId, "1784100");
  seen.length = 0;
  await ig.collect(fbEnv, ctxFor(Date.parse("2026-12-20T12:00:00Z")), api);
  assert.ok(!seen.some(s => s.p.includes("assigned_instagram_accounts")), "id konta zapamiętane");
  assert.ok(!seen.some(s => s.p.includes("refresh_access_token")), "token Unified nie jest odświeżany");
});
