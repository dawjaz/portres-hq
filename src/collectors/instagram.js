// Kolektor Instagrama: Instagram API with Instagram Login (graph.instagram.com), konto profesjonalne.
// Zmienna: IG_ACCESS_TOKEN — długoterminowy token z panelu Meta (Generate token), ważny 60 dni.
// Uprawnienia: instagram_business_basic, instagram_business_manage_insights, instagram_business_manage_comments.
//
// Token odświeżamy sami (co IG_REFRESH_DAYS, domyślnie 3 dni) i trzymamy w bazie (stan kolektora),
// więc zmienna w Coolify może zostać ta sama. Nowa wartość IG_ACCESS_TOKEN w Coolify zastępuje zapisany token.
//
// Dane:
// - obserwujący i liczba postów: /me?fields=followers_count,media_count,username
// - posty: /me/media (polubienia, komentarze) + /{media}/insights (views, shares) dla ostatnich IG_INSIGHTS_MEDIA
// - wyświetlenia dnia: /me/insights?metric=views&metric_type=total_value od północy (Europe/Warsaw)
// - polubienia/komentarze/udostępnienia dnia: przyrost sum z postów od północy (jak w YouTube)
// - aktywność: komentarze pod ostatnimi postami (bez własnych)
import { createHash } from "node:crypto";

export const platform = "ig";

const API = "https://graph.instagram.com/";
const VERSION = "v25.0";

export function enabled(env) {
  return missing(env).length === 0;
}
export function missing(env) {
  return env.IG_ACCESS_TOKEN ? [] : ["IG_ACCESS_TOKEN"];
}

class IgError extends Error {}

async function call(path, params, token, fetchImpl, { versioned = true } = {}) {
  const url = new URL((versioned ? VERSION + "/" : "") + path, API);
  for (const [k, v] of Object.entries(params || {})) if (v != null) url.searchParams.set(k, String(v));
  url.searchParams.set("access_token", token);
  const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error) {
    const e = body.error || {};
    const err = new IgError(`Instagram ${path}: HTTP ${res.status} ${e.message || ""}`.trim());
    err.status = res.status; err.code = e.code; err.subcode = e.error_subcode;
    throw err;
  }
  return body;
}

const hash = s => createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const DAY = 86400000;

// Zwraca aktualny token (z bazy albo ze zmiennej) i w razie potrzeby go odświeża.
async function currentToken(env, ctx, fetchImpl, warnings) {
  const envHash = hash(env.IG_ACCESS_TOKEN);
  let st = ctx.getState();
  if (st.envHash !== envHash || !st.token) {
    // Nowy token w Coolify: zaczynamy od niego. Odświeżenie najwcześniej po dobie (wymóg API).
    st = { envHash, token: env.IG_ACCESS_TOKEN, lastRefresh: ctx.now - DAY * 365, lastAttempt: ctx.now };
    ctx.setState(st);
  }
  const every = Math.max(1, Number(env.IG_REFRESH_DAYS) || 3) * DAY;
  if (ctx.now - Math.max(st.lastRefresh, st.lastAttempt) >= every) {
    st.lastAttempt = ctx.now;
    try {
      const r = await call("refresh_access_token", { grant_type: "ig_refresh_token" }, st.token, fetchImpl, { versioned: false });
      if (r.access_token) {
        st.token = r.access_token;
        st.lastRefresh = ctx.now;
        st.expiresAt = r.expires_in ? ctx.now + r.expires_in * 1000 : null;
      }
    } catch (e) {
      warnings.push("odświeżenie tokenu: " + e.message);
    }
    ctx.setState(st);
  }
  if (st.expiresAt && st.expiresAt - ctx.now < 7 * DAY) warnings.push("token wygasa za mniej niż 7 dni, wygeneruj nowy w panelu Meta");
  return st.token;
}

const metricValue = (data, name) => {
  const m = (data || []).find(d => d.name === name);
  if (!m) return null;
  if (m.total_value && m.total_value.value != null) return Number(m.total_value.value);
  if (m.values && m.values.length) return Number(m.values[m.values.length - 1].value);
  return null;
};

export async function collect(env, ctx, fetchImpl = globalThis.fetch) {
  const warnings = [];
  const token = await currentToken(env, ctx, fetchImpl, warnings);
  const maxMedia = Math.min(200, Number(env.IG_MAX_MEDIA) || 50);
  const insightsMedia = Math.min(maxMedia, Number(env.IG_INSIGHTS_MEDIA) || 25);
  const commentsMedia = Math.min(maxMedia, Number(env.IG_COMMENTS_MEDIA) || 10);

  // 1. Profil
  let me;
  try {
    me = await call("me", { fields: "user_id,username,followers_count,follows_count,media_count" }, token, fetchImpl);
  } catch (e) {
    if (e.code === 190) throw new IgError("Token Instagrama jest nieważny lub wygasł. Wygeneruj nowy w panelu Meta (Generate token) i wpisz w IG_ACCESS_TOKEN.");
    throw e;
  }
  const username = me.username;

  // 2. Posty
  const media = [];
  let after;
  while (media.length < maxMedia) {
    const page = await call("me/media", { fields: "id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count", limit: 50, after }, token, fetchImpl);
    media.push(...(page.data || []));
    after = page.paging?.cursors?.after;
    if (!page.paging?.next || !after) break;
  }
  media.length = Math.min(media.length, maxMedia);

  // 3. Insights postów (wyświetlenia, udostępnienia) dla najnowszych
  let insightErrors = 0;
  const posts = [];
  for (const [i, m] of media.entries()) {
    let views = 0, shares = null;
    if (i < insightsMedia) {
      try {
        const metrics = m.media_product_type === "STORY" ? "views" : "views,shares";
        const ins = await call(`${m.id}/insights`, { metric: metrics }, token, fetchImpl);
        views = metricValue(ins.data, "views") ?? 0;
        shares = metricValue(ins.data, "shares");
      } catch {
        insightErrors++;
      }
    }
    const title = (m.caption || "").split("\n")[0].trim().slice(0, 90) || `(${(m.media_product_type || m.media_type || "post").toLowerCase()})`;
    posts.push({
      id: m.id,
      title,
      published_at: Date.parse(m.timestamp) || ctx.now,
      url: m.permalink || `https://www.instagram.com/${username}/`,
      views,
      likes: Number(m.like_count) || 0,
      comments: Number(m.comments_count) || 0,
      shares,
    });
  }
  if (insightErrors) warnings.push(`insights niedostępne dla ${insightErrors} postów`);

  // 4. Komentarze pod ostatnimi postami
  const activity = [];
  const titleById = new Map(posts.map(p => [p.id, p.title]));
  let commentErrors = 0;
  for (const m of media.slice(0, commentsMedia)) {
    if (!Number(m.comments_count)) continue;
    try {
      const cs = await call(`${m.id}/comments`, { fields: "id,text,username,timestamp", limit: 50 }, token, fetchImpl);
      for (const c of cs.data || []) {
        if (c.username && username && c.username.toLowerCase() === username.toLowerCase()) continue;
        activity.push({
          id: c.id,
          type: "comment",
          author: c.username || "?",
          text: c.text || "",
          post_title: titleById.get(m.id) ?? null,
          ts: Date.parse(c.timestamp) || ctx.now,
          url: m.permalink || `https://www.instagram.com/${username}/`,
        });
      }
    } catch {
      commentErrors++;
    }
  }
  if (commentErrors) warnings.push(`komentarze niedostępne dla ${commentErrors} postów (uprawnienie instagram_business_manage_comments?)`);

  // 5. Wyświetlenia konta od północy
  let dayViews = null;
  try {
    const ins = await call("me/insights", {
      metric: "views", period: "day", metric_type: "total_value",
      since: Math.floor(ctx.dayStart / 1000), until: Math.floor(ctx.now / 1000),
    }, token, fetchImpl);
    dayViews = metricValue(ins.data, "views");
  } catch (e) {
    warnings.push("wyświetlenia konta: " + e.message);
  }

  // 6. Przyrosty dnia z sum postów
  const totals = {
    likes: posts.reduce((a, p) => a + p.likes, 0),
    comments: posts.reduce((a, p) => a + p.comments, 0),
    shares: posts.reduce((a, p) => a + (p.shares || 0), 0),
    views: posts.reduce((a, p) => a + p.views, 0),
  };
  const base = ctx.lastRawBefore(ctx.dayStart) || ctx.firstRawSince(ctx.dayStart);
  const delta = k => (base?.totals ? Math.max(0, totals[k] - (base.totals[k] ?? totals[k])) : 0);
  if (!base) warnings.push("pierwszy odczyt: przyrosty dnia od następnego uruchomienia");

  return {
    followers: me.followers_count != null ? Number(me.followers_count) : null,
    day: { views: dayViews ?? delta("views"), likes: delta("likes"), comments: delta("comments"), shares: delta("shares") },
    posts,
    activity,
    warnings,
    raw: { username, followers: me.followers_count, follows: me.follows_count, media_count: me.media_count, totals, dayViews },
  };
}
