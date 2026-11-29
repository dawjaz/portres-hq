// Test kolektora X na udawanych odpowiedziach API: `npm test`
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "hq-x-"));
const x = await import("../src/collectors/x.js");

test("podpis OAuth 1.0a zgodny z przykładem z dokumentacji", () => {
  const h = x.oauthHeader("POST", "https://api.twitter.com/1.1/statuses/update.json",
    { include_entities: "true", status: "Hello Ladies + Gentlemen, a signed OAuth request!" },
    { consumerKey: "xvz1evFS4wEEPTGEFPHBog", consumerSecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
      token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb", tokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE" },
    "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg", 1318622958);
  assert.match(h, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});

const env = { X_API_KEY: "k", X_API_SECRET: "s", X_ACCESS_TOKEN: "t", X_ACCESS_SECRET: "ts" };
let state = {};
const ctx = { now: Date.parse("2026-11-29T12:00:00Z"), dayStart: Date.parse("2026-11-29T00:00:00Z"),
  lastRawBefore: () => null, firstRawSince: () => null, getState: () => state, setState: s => { state = s; } };

function fakeApi() {
  const seen = [];
  const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b });
  const f = async (url, init) => {
    const u = new URL(url); seen.push({ p: u.pathname, q: Object.fromEntries(u.searchParams), auth: init.headers.Authorization });
    if (u.pathname === "/2/users/me") return json({ data: { id: "99", username: "portresgame", public_metrics: { followers_count: 12, following_count: 3, tweet_count: 2 } } });
    if (u.pathname === "/2/users/99/tweets") return json({ data: [
      { id: "t1", text: "Nowa arena!\nhttps://t.co/x", created_at: "2026-11-28T10:00:00.000Z", public_metrics: { impression_count: 500, like_count: 9, reply_count: 2, retweet_count: 3, quote_count: 1 } },
    ] });
    if (u.pathname === "/2/users/99/mentions") return json({ data: [
      { id: "m1", text: "@portresgame kiedy premiera?", author_id: "5", conversation_id: "t1", in_reply_to_user_id: "99", created_at: "2026-11-28T11:00:00.000Z" },
      { id: "m2", text: "polecam @portresgame", author_id: "6", conversation_id: "m2", created_at: "2026-11-28T12:00:00.000Z" },
    ], includes: { users: [{ id: "5", username: "ana_padel" }, { id: "6", username: "kuba" }] }, meta: { newest_id: "m2" } });
    return json({ title: "Not Found" }, 404);
  };
  f.seen = seen;
  return f;
}

test("odczyt profilu, postów i wzmianek", async () => {
  const api = fakeApi();
  const out = await x.collect(env, ctx, api);
  assert.equal(out.followers, 12);
  assert.deepEqual(out.posts[0], { id: "t1", title: "Nowa arena!", published_at: Date.parse("2026-11-28T10:00:00Z"), url: "https://x.com/portresgame/status/t1", views: 500, likes: 9, comments: 2, shares: 4 });
  assert.equal(out.activity.length, 2);
  assert.equal(out.activity[0].type, "reply"); assert.equal(out.activity[0].author, "ana_padel"); assert.equal(out.activity[0].post_title, "Nowa arena!");
  assert.equal(out.activity[1].type, "mention"); assert.equal(out.activity[1].url, "https://x.com/kuba/status/m2");
  assert.equal(state.mentionsSinceId, "m2");
  assert.ok(api.seen.every(s => s.auth.startsWith("OAuth ") && s.auth.includes('oauth_token="t"')));
  assert.equal(api.seen.find(s => s.p.endsWith("/tweets")).q.exclude, "retweets,replies");
});

test("kolejny odczyt pyta o wzmianki od since_id", async () => {
  const api = fakeApi();
  await x.collect(env, ctx, api);
  assert.equal(api.seen.find(s => s.p.endsWith("/mentions")).q.since_id, "m2");
});

test("missing() wymienia brakujące klucze", () => {
  assert.deepEqual(x.missing({ X_API_KEY: "k" }), ["X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"]);
});
