// Kolektor X (Twitter): X API v2 (api.x.com), pay-per-use, uwierzytelnienie OAuth 1.0a w imieniu właściciela aplikacji.
// Zmienne (console.x.com → aplikacja → Keys and tokens):
//   X_API_KEY, X_API_SECRET           — Consumer Keys (API Key i Secret)
//   X_ACCESS_TOKEN, X_ACCESS_SECRET   — Access Token i Secret konta portresgame (właściciela aplikacji)
// Dzięki temu odczyt własnych postów i wzmianek liczy się jako „Owned Reads” (0,001 USD za zasób).
// Koszty: /users/me raz na odczyt (User: Read, deduplikowany w dobie UTC), posty i wzmianki po 0,001 USD,
// ten sam zasób w tej samej dobie UTC liczony raz. Ustaw limit wydatków w konsoli X.
// Dane: obserwujący (/2/users/me), ostatnie posty z public_metrics (wyświetlenia, polubienia, odpowiedzi,
// reposty+cytaty), wzmianki jako aktywność (tylko nowe, od since_id). X_MENTIONS=0 wyłącza wzmianki.
import { createHmac, randomBytes } from "node:crypto";

export const platform = "x";
const API = "https://api.x.com/2/";
const VARS = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"];

export const missing = env => VARS.filter(k => !env[k]);
export const enabled = env => missing(env).length === 0;

// RFC 3986 (OAuth 1.0a wymaga kodowania także !*'())
const enc = s => encodeURIComponent(String(s)).replace(/[!*'()]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());

// Podpis HMAC-SHA1. params = parametry zapytania (i formularza), bez oauth_*.
export function oauthHeader(method, baseUrl, params, creds, nonce = randomBytes(16).toString("hex"), ts = Math.floor(Date.now() / 1000)) {
  const oauth = {
    oauth_consumer_key: creds.consumerKey,
    oauth_nonce: nonce,
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(ts),
    oauth_token: creds.token,
    oauth_version: "1.0",
  };
  const all = { ...params, ...oauth };
  const paramStr = Object.keys(all).map(k => [enc(k), enc(all[k])]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const base = [method.toUpperCase(), enc(baseUrl), enc(paramStr)].join("&");
  const key = `${enc(creds.consumerSecret)}&${enc(creds.tokenSecret)}`;
  oauth.oauth_signature = createHmac("sha1", key).update(base).digest("base64");
  return "OAuth " + Object.keys(oauth).sort().map(k => `${enc(k)}="${enc(oauth[k])}"`).join(", ");
}

class XError extends Error {}

async function get(path, params, creds, fetchImpl) {
  const clean = Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
  const baseUrl = API + path;
  const url = new URL(baseUrl);
  for (const [k, v] of Object.entries(clean)) url.searchParams.set(k, v);
  const res = await fetchImpl(url, {
    headers: { Authorization: oauthHeader("GET", baseUrl, clean, creds), Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body.detail || body.title || body.errors?.[0]?.message || "";
    const err = new XError(`X ${path}: HTTP ${res.status} ${msg}`.trim());
    err.status = res.status;
    if (res.status === 401) err.message += " — sprawdź 4 klucze X w Coolify (po zmianie uprawnień aplikacji trzeba wygenerować Access Token ponownie).";
    if (res.status === 402 || /credit|payment|spend/i.test(msg)) err.message += " — brak środków lub osiągnięty limit wydatków w konsoli X.";
    throw err;
  }
  return body;
}

export async function collect(env, ctx, fetchImpl = globalThis.fetch) {
  const warnings = [];
  const creds = { consumerKey: env.X_API_KEY, consumerSecret: env.X_API_SECRET, token: env.X_ACCESS_TOKEN, tokenSecret: env.X_ACCESS_SECRET };
  const maxPosts = Math.min(100, Math.max(5, Number(env.X_MAX_POSTS) || 50));

  // 1. Profil (User: Read)
  const me = (await get("users/me", { "user.fields": "public_metrics,username,name" }, creds, fetchImpl)).data || {};
  const pm = me.public_metrics || {};
  const profileUrl = me.username ? `https://x.com/${me.username}` : "https://x.com/";

  // 2. Ostatnie posty (Owned Read). Bez odpowiedzi do innych i bez repostów cudzych postów.
  let tweets = [];
  if (pm.tweet_count !== 0) {
    const t = await get(`users/${me.id}/tweets`, {
      max_results: maxPosts, exclude: "retweets,replies",
      "tweet.fields": "created_at,public_metrics",
    }, creds, fetchImpl);
    tweets = t.data || [];
  }
  const posts = tweets.map(t => {
    const m = t.public_metrics || {};
    return {
      id: t.id,
      title: (t.text || "").split("\n")[0].trim().slice(0, 90) || "(post)",
      published_at: Date.parse(t.created_at) || ctx.now,
      url: `${profileUrl}/status/${t.id}`,
      views: Number(m.impression_count) || 0,
      likes: Number(m.like_count) || 0,
      comments: Number(m.reply_count) || 0,
      shares: (Number(m.retweet_count) || 0) + (Number(m.quote_count) || 0),
    };
  });

  // 3. Wzmianki → aktywność (tylko nowe od ostatniego odczytu)
  const activity = [];
  if (env.X_MENTIONS !== "0") {
    const st = ctx.getState();
    try {
      const m = await get(`users/${me.id}/mentions`, {
        max_results: st.mentionsSinceId ? 100 : 20,
        since_id: st.mentionsSinceId,
        "tweet.fields": "created_at,author_id,conversation_id,in_reply_to_user_id",
        expansions: "author_id",
        "user.fields": "username",
      }, creds, fetchImpl);
      const users = new Map((m.includes?.users || []).map(u => [u.id, u.username]));
      const titleById = new Map(posts.map(p => [p.id, p.title]));
      for (const t of m.data || []) {
        if (t.author_id === me.id) continue;
        const author = users.get(t.author_id) || t.author_id;
        activity.push({
          id: t.id,
          type: t.in_reply_to_user_id === me.id ? "reply" : "mention",
          author,
          text: t.text || "",
          post_title: titleById.get(t.conversation_id) ?? null,
          ts: Date.parse(t.created_at) || ctx.now,
          url: `https://x.com/${users.get(t.author_id) || "i"}/status/${t.id}`,
        });
      }
      if (m.meta?.newest_id) ctx.setState({ ...st, mentionsSinceId: m.meta.newest_id });
    } catch (e) {
      warnings.push("wzmianki: " + e.message);
    }
  }

  // 4. Przyrosty dnia z sum postów
  const totals = ["views", "likes", "comments", "shares"].reduce((o, k) => (o[k] = posts.reduce((a, p) => a + p[k], 0), o), {});
  const base = ctx.lastRawBefore(ctx.dayStart) || ctx.firstRawSince(ctx.dayStart);
  const delta = k => (base?.totals ? Math.max(0, totals[k] - (base.totals[k] ?? totals[k])) : 0);
  if (!base) warnings.push("pierwszy odczyt: przyrosty dnia od następnego uruchomienia");

  return {
    followers: pm.followers_count != null ? Number(pm.followers_count) : null,
    day: { views: delta("views"), likes: delta("likes"), comments: delta("comments"), shares: delta("shares") },
    posts,
    activity,
    warnings,
    raw: { username: me.username, followers: pm.followers_count, following: pm.following_count, tweet_count: pm.tweet_count, totals },
  };
}
