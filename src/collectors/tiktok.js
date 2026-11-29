// Kolektor TikToka: Login Kit (OAuth v2) + Display API (open.tiktokapis.com).
// Zmienne: TT_CLIENT_KEY, TT_CLIENT_SECRET (z aplikacji / sandboxa w TikTok for Developers).
// Połączenie konta: w HQ wejdź na /connect/tiktok (przycisk „Połącz TikTok”). TikTok wraca na
// /connect/tiktok/callback — ten adres musi być wpisany jako Redirect URI w Login Kit.
// Tokeny trzymamy w stanie kolektora w bazie: access token ważny ok. 24 h, refresh token 365 dni;
// kolektor odświeża access token sam (TikTok może przy tym zwrócić nowy refresh token).
// Zakresy: user.info.basic, user.info.profile, user.info.stats, video.list.
// Komentarzy Display API nie udostępnia — aktywność z TikToka pozostaje pusta.
import { getMeta, setMeta } from "../db.js";

export const platform = "tt";
export const SCOPES = "user.info.basic,user.info.profile,user.info.stats,video.list";
const AUTH_URL = "https://www.tiktok.com/v2/auth/authorize/";
const API = "https://open.tiktokapis.com/v2/";
const STATE_KEY = "state:tt";

const readState = () => { try { return JSON.parse(getMeta(STATE_KEY) || "{}"); } catch { return {}; } };

export function missing(env) {
  const m = [];
  if (!env.TT_CLIENT_KEY) m.push("TT_CLIENT_KEY");
  if (!env.TT_CLIENT_SECRET) m.push("TT_CLIENT_SECRET");
  if (!m.length && !readState().refresh_token) m.push("połączenie konta (/connect/tiktok)");
  return m;
}
export const enabled = env => missing(env).length === 0;

export function redirectUri(env) {
  return env.TT_REDIRECT_URI || "https://hq.portresgame.com/connect/tiktok/callback";
}

export function authorizeUrl(env, state) {
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_key", env.TT_CLIENT_KEY);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", SCOPES);
  u.searchParams.set("redirect_uri", redirectUri(env));
  u.searchParams.set("state", state);
  return u.toString();
}

class TtError extends Error {}

async function tokenRequest(params, fetchImpl) {
  const res = await fetchImpl(API + "oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error || !body.access_token) {
    throw new TtError(`TikTok token: HTTP ${res.status} ${body.error_description || body.error || ""}`.trim());
  }
  return body;
}

function tokensToState(t, now, prev = {}) {
  return {
    ...prev,
    open_id: t.open_id || prev.open_id,
    scope: t.scope || prev.scope,
    access_token: t.access_token,
    expires_at: now + (Number(t.expires_in) || 86400) * 1000,
    refresh_token: t.refresh_token || prev.refresh_token,
    refresh_expires_at: t.refresh_expires_in ? now + Number(t.refresh_expires_in) * 1000 : prev.refresh_expires_at,
  };
}

// Wymiana kodu z callbacku na tokeny. Zwraca zapisany stan (bez tokenów do logów).
export async function connect(env, code, fetchImpl = globalThis.fetch, now = Date.now()) {
  const t = await tokenRequest({
    client_key: env.TT_CLIENT_KEY, client_secret: env.TT_CLIENT_SECRET,
    code, grant_type: "authorization_code", redirect_uri: redirectUri(env),
  }, fetchImpl);
  const prev = readState();
  if (prev.open_id && t.open_id && prev.open_id !== t.open_id && env.TT_ALLOW_ACCOUNT_CHANGE !== "1") {
    throw new TtError("To inne konto TikTok niż połączone wcześniej. Ustaw TT_ALLOW_ACCOUNT_CHANGE=1, jeśli to zamierzone.");
  }
  const st = tokensToState(t, now, prev.open_id === t.open_id ? prev : {});
  st.connected_at = now;
  setMeta(STATE_KEY, JSON.stringify(st));
  return { open_id: st.open_id, scope: st.scope };
}

async function accessToken(env, ctx, fetchImpl) {
  let st = ctx.getState();
  if (!st.refresh_token) throw new TtError("TikTok nie jest połączony. Wejdź w HQ na /connect/tiktok.");
  if (!st.access_token || st.expires_at - ctx.now < 10 * 60000) {
    try {
      const t = await tokenRequest({
        client_key: env.TT_CLIENT_KEY, client_secret: env.TT_CLIENT_SECRET,
        grant_type: "refresh_token", refresh_token: st.refresh_token,
      }, fetchImpl);
      st = tokensToState(t, ctx.now, st);
      ctx.setState(st);
    } catch (e) {
      throw new TtError(e.message + " — połącz TikTok ponownie (/connect/tiktok).");
    }
  }
  return st;
}

async function call(method, path, token, fetchImpl, { fields, body } = {}) {
  const url = new URL(path, API);
  if (fields) url.searchParams.set("fields", fields);
  const res = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  const code = json.error?.code;
  if (!res.ok || (code && code !== "ok")) {
    const err = new TtError(`TikTok ${path}: HTTP ${res.status} ${code || ""} ${json.error?.message || ""}`.trim());
    err.code = code;
    throw err;
  }
  return json.data || {};
}

export async function collect(env, ctx, fetchImpl = globalThis.fetch) {
  const warnings = [];
  const st = await accessToken(env, ctx, fetchImpl);
  const token = st.access_token;
  if (st.refresh_expires_at && st.refresh_expires_at - ctx.now < 14 * 86400000) {
    warnings.push("połączenie z TikTokiem wygasa za mniej niż 14 dni, połącz ponownie (/connect/tiktok)");
  }
  const maxVideos = Math.min(500, Number(env.TT_MAX_VIDEOS) || 100);

  const { user = {} } = await call("GET", "user/info/", token, fetchImpl, {
    fields: "open_id,display_name,username,follower_count,following_count,likes_count,video_count",
  });
  const profileUrl = user.username ? `https://www.tiktok.com/@${user.username}` : "https://www.tiktok.com/";

  const videos = [];
  let cursor;
  try {
    while (videos.length < maxVideos) {
      const d = await call("POST", "video/list/", token, fetchImpl, {
        fields: "id,title,video_description,create_time,share_url,view_count,like_count,comment_count,share_count",
        body: { max_count: 20, ...(cursor ? { cursor } : {}) },
      });
      videos.push(...(d.videos || []));
      if (!d.has_more || !d.cursor) break;
      cursor = d.cursor;
    }
  } catch (e) {
    if (e.code === "scope_not_authorized") warnings.push("brak zakresu video.list — połącz TikTok ponownie i zaznacz dostęp do filmów");
    else throw e;
  }
  videos.length = Math.min(videos.length, maxVideos);

  const posts = videos.map(v => ({
    id: v.id,
    title: (v.title || v.video_description || "").split("\n")[0].trim().slice(0, 90) || "(film)",
    published_at: (Number(v.create_time) || 0) * 1000 || ctx.now,
    url: v.share_url || profileUrl,
    views: Number(v.view_count) || 0,
    likes: Number(v.like_count) || 0,
    comments: Number(v.comment_count) || 0,
    shares: Number(v.share_count) || 0,
  }));

  const totals = ["views", "likes", "comments", "shares"].reduce((o, k) => (o[k] = posts.reduce((a, p) => a + p[k], 0), o), {});
  const base = ctx.lastRawBefore(ctx.dayStart) || ctx.firstRawSince(ctx.dayStart);
  const delta = k => (base?.totals ? Math.max(0, totals[k] - (base.totals[k] ?? totals[k])) : 0);
  if (!base) warnings.push("pierwszy odczyt: przyrosty dnia od następnego uruchomienia");
  if (user.follower_count == null) warnings.push("brak liczby obserwujących (zakres user.info.stats?)");

  return {
    followers: user.follower_count != null ? Number(user.follower_count) : null,
    day: { views: delta("views"), likes: delta("likes"), comments: delta("comments"), shares: delta("shares") },
    posts,
    activity: [],
    warnings,
    raw: {
      username: user.username, followers: user.follower_count, following: user.following_count,
      likes_total: user.likes_count, video_count: user.video_count, totals,
    },
  };
}
