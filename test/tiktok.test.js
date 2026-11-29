// Test kolektora TikToka na udawanych odpowiedziach API: `npm test`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "hq-tt-"));
const { migrate, getMeta, setMeta } = await import("../src/db.js");
const tt = await import("../src/collectors/tiktok.js");
migrate();

const env = { TT_CLIENT_KEY: "ck", TT_CLIENT_SECRET: "cs" };
const DAY = 86400000;
const ctxFor = now => ({
  now, dayStart: now - (now % DAY), lastRawBefore: () => null, firstRawSince: () => null,
  getState: () => JSON.parse(getMeta("state:tt") || "{}"), setState: s => setMeta("state:tt", JSON.stringify(s)),
});

function fakeApi({ openId = "OPEN1" } = {}) {
  const seen = [];
  let n = 0;
  const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
  const f = async (url, init = {}) => {
    const u = new URL(url); const p = u.pathname;
    const form = init.body && init.headers?.["Content-Type"]?.includes("urlencoded") ? Object.fromEntries(new URLSearchParams(init.body)) : null;
    seen.push({ p, form, auth: init.headers?.Authorization, body: init.body });
    if (p === "/v2/oauth/token/") {
      n++;
      return json({ open_id: openId, scope: tt.SCOPES, access_token: "act." + form.grant_type + n, expires_in: 86400, refresh_token: "rft." + n, refresh_expires_in: 31536000, token_type: "Bearer" });
    }
    if (p === "/v2/user/info/") return json({ data: { user: { open_id: openId, username: "portresgame", display_name: "PorTres", follower_count: 77, following_count: 2, likes_count: 300, video_count: 2 } }, error: { code: "ok" } });
    if (p === "/v2/video/list/") return json({ data: { videos: [
      { id: "v1", title: "Smash na pustyni", create_time: 1764400000, share_url: "https://www.tiktok.com/@portresgame/video/v1", view_count: 1200, like_count: 90, comment_count: 4, share_count: 6 },
      { id: "v2", video_description: "Trailer\n#padel", create_time: 1764300000, view_count: 300, like_count: 10, comment_count: 0, share_count: 1 },
    ], cursor: 0, has_more: false }, error: { code: "ok" } });
    return json({ error: { code: "not_found" } }, 404);
  };
  f.seen = seen;
  return f;
}

test("bez kluczy i bez połączenia: missing", () => {
  assert.deepEqual(tt.missing({}), ["TT_CLIENT_KEY", "TT_CLIENT_SECRET"]);
  assert.deepEqual(tt.missing(env), ["połączenie konta (/connect/tiktok)"]);
});

test("authorizeUrl zawiera klucz, zakresy, redirect i state", () => {
  const u = new URL(tt.authorizeUrl(env, "abc"));
  assert.equal(u.origin + u.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(u.searchParams.get("client_key"), "ck");
  assert.equal(u.searchParams.get("scope"), tt.SCOPES);
  assert.equal(u.searchParams.get("redirect_uri"), "https://hq.portresgame.com/connect/tiktok/callback");
  assert.equal(u.searchParams.get("state"), "abc");
});

test("connect wymienia kod na tokeny i zapisuje stan", async () => {
  const api = fakeApi();
  const r = await tt.connect(env, "CODE", api, Date.parse("2026-11-29T10:00:00Z"));
  assert.equal(r.open_id, "OPEN1");
  const form = api.seen[0].form;
  assert.equal(form.grant_type, "authorization_code"); assert.equal(form.code, "CODE"); assert.equal(form.client_secret, "cs");
  assert.equal(form.redirect_uri, "https://hq.portresgame.com/connect/tiktok/callback");
  assert.deepEqual(tt.missing(env), []);
});

test("odczyt profilu i filmów świeżym tokenem", async () => {
  const api = fakeApi();
  const out = await tt.collect(env, ctxFor(Date.parse("2026-11-29T12:00:00Z")), api);
  assert.equal(out.followers, 77);
  assert.equal(out.posts.length, 2);
  assert.equal(out.posts[0].title, "Smash na pustyni"); assert.equal(out.posts[0].views, 1200); assert.equal(out.posts[0].shares, 6);
  assert.equal(out.posts[1].title, "Trailer");
  assert.equal(out.posts[1].url, "https://www.tiktok.com/@portresgame");
  assert.deepEqual(out.activity, []);
  assert.ok(!api.seen.some(s => s.p === "/v2/oauth/token/"), "token jeszcze ważny");
  assert.ok(api.seen.every(s => s.auth === "Bearer act.authorization_code1"));
  assert.equal(JSON.parse(api.seen.find(s => s.p === "/v2/video/list/").body).max_count, 20);
});

test("po dobie access token jest odświeżany, nowy refresh token zapamiętany", async () => {
  const api = fakeApi();
  await tt.collect(env, ctxFor(Date.parse("2026-11-30T11:00:00Z")), api);
  const tok = api.seen.find(s => s.p === "/v2/oauth/token/");
  assert.equal(tok.form.grant_type, "refresh_token"); assert.equal(tok.form.refresh_token, "rft.1");
  const st = JSON.parse(getMeta("state:tt"));
  assert.equal(st.access_token, "act.refresh_token1"); assert.equal(st.refresh_token, "rft.1");
  assert.ok(api.seen.filter(s => s.auth).every(s => s.auth === "Bearer act.refresh_token1"));
});

test("połączenie innego konta jest blokowane", async () => {
  await assert.rejects(tt.connect(env, "CODE2", fakeApi({ openId: "OTHER" })), /inne konto/);
  assert.equal(JSON.parse(getMeta("state:tt")).open_id, "OPEN1");
});
