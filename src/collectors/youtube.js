// Kolektor YouTube (YouTube Data API v3, klucz API, tylko dane publiczne).
// Zmienne: YT_API_KEY oraz YT_HANDLE (np. @portresgame) albo YT_CHANNEL_ID (UC...).
// Koszt na jedno uruchomienie: ok. 4–10 jednostek z 10 000 dziennie.
//
// Ograniczenia klucza API (bez OAuth):
// - subscriberCount jest przez YouTube zaokrąglany do 3 cyfr znaczących (np. 1234 -> 1230);
// - wyświetlenia dnia liczymy jako przyrost łącznych wyświetleń kanału od północy;
// - polubienia i komentarze dnia: przyrost sum z ostatnich filmów (do YT_MAX_VIDEOS).
// Dokładne liczby (subskrypcje zdobyte/utracone, czas oglądania) da dopiero Analytics API z OAuth.

export const platform = "yt";

const API = "https://www.googleapis.com/youtube/v3/";

export function enabled(env) {
  return missing(env).length === 0;
}
// Których zmiennych brakuje (do diagnostyki w /api/meta; bez wartości).
export function missing(env) {
  const m = [];
  if (!env.YT_API_KEY) m.push("YT_API_KEY");
  if (!env.YT_HANDLE && !env.YT_CHANNEL_ID) m.push("YT_HANDLE");
  return m;
}

async function call(endpoint, params, key, fetchImpl) {
  const url = new URL(endpoint, API);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, String(v));
  url.searchParams.set("key", key);
  const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = body?.error?.errors?.[0]?.reason || "";
    const err = new Error(`YouTube ${endpoint}: HTTP ${res.status} ${body?.error?.message || ""}`.trim());
    err.reason = reason;
    err.status = res.status;
    throw err;
  }
  return body;
}

const num = v => (v == null ? null : Number(v));

export async function collect(env, ctx, fetchImpl = globalThis.fetch) {
  const key = env.YT_API_KEY;
  const maxVideos = Math.min(500, Number(env.YT_MAX_VIDEOS) || 200);
  const warnings = [];

  // 1. Kanał
  const handle = env.YT_HANDLE ? (env.YT_HANDLE.startsWith("@") ? env.YT_HANDLE : "@" + env.YT_HANDLE) : null;
  const ch = await call("channels", { part: "snippet,statistics,contentDetails", ...(env.YT_CHANNEL_ID ? { id: env.YT_CHANNEL_ID } : { forHandle: handle }) }, key, fetchImpl);
  const channel = ch.items?.[0];
  if (!channel) throw new Error(`Nie znaleziono kanału ${env.YT_CHANNEL_ID || handle}. Sprawdź YT_HANDLE / YT_CHANNEL_ID.`);
  const channelId = channel.id;
  const st = channel.statistics || {};
  const uploads = channel.contentDetails?.relatedPlaylists?.uploads;

  // 2. Lista filmów (playlista „uploads”)
  const ids = [];
  let pageToken;
  while (uploads && ids.length < maxVideos) {
    let pl;
    try {
      pl = await call("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: 50, pageToken }, key, fetchImpl);
    } catch (e) {
      // Kanał bez żadnego filmu nie ma jeszcze playlisty „uploads” (YouTube zwraca 404).
      if (e.status === 404 || e.reason === "playlistNotFound") { warnings.push("kanał nie ma jeszcze filmów"); break; }
      throw e;
    }
    for (const it of pl.items || []) ids.push(it.contentDetails.videoId);
    pageToken = pl.nextPageToken;
    if (!pageToken) break;
  }

  // 3. Statystyki filmów (po 50 naraz)
  const posts = [];
  for (let i = 0; i < ids.length; i += 50) {
    const vs = await call("videos", { part: "snippet,statistics", id: ids.slice(i, i + 50).join(","), maxResults: 50 }, key, fetchImpl);
    for (const v of vs.items || []) {
      posts.push({
        id: v.id,
        title: v.snippet?.title || "(bez tytułu)",
        published_at: Date.parse(v.snippet?.publishedAt) || ctx.now,
        url: `https://www.youtube.com/watch?v=${v.id}`,
        views: num(v.statistics?.viewCount) ?? 0,
        likes: num(v.statistics?.likeCount) ?? 0,      // brak, gdy autor ukrył polubienia
        comments: num(v.statistics?.commentCount) ?? 0, // brak, gdy komentarze wyłączone
        shares: null,                                   // YouTube nie podaje udostępnień w Data API
      });
    }
  }
  const titleById = new Map(posts.map(p => [p.id, p.title]));

  // 4. Najnowsze komentarze pod filmami kanału
  const activity = [];
  try {
    const ct = await call("commentThreads", { part: "snippet", allThreadsRelatedToChannelId: channelId, order: "time", maxResults: 50, textFormat: "plainText" }, key, fetchImpl);
    for (const t of ct.items || []) {
      const top = t.snippet?.topLevelComment;
      const s = top?.snippet;
      if (!s || s.authorChannelId?.value === channelId) continue; // własne komentarze pomijamy
      const videoId = s.videoId || t.snippet?.videoId;
      activity.push({
        id: top.id,
        type: "comment",
        author: s.authorDisplayName || "?",
        text: s.textOriginal ?? s.textDisplay ?? "",
        post_title: videoId ? titleById.get(videoId) ?? null : null,
        ts: Date.parse(s.publishedAt) || ctx.now,
        url: videoId ? `https://www.youtube.com/watch?v=${videoId}&lc=${top.id}` : `https://www.youtube.com/channel/${channelId}`,
      });
    }
  } catch (e) {
    warnings.push("komentarze: " + (e.reason || e.message));
  }

  // 5. Sumy dnia = przyrost od północy (Europe/Warsaw)
  const totals = {
    views: num(st.viewCount) ?? 0,
    likes: posts.reduce((a, p) => a + p.likes, 0),
    comments: posts.reduce((a, p) => a + p.comments, 0),
  };
  const base = ctx.lastRawBefore(ctx.dayStart) || ctx.firstRawSince(ctx.dayStart);
  const delta = k => (base?.totals ? Math.max(0, totals[k] - (base.totals[k] ?? totals[k])) : 0);
  if (!base) warnings.push("pierwszy odczyt: przyrosty dnia od następnego uruchomienia");

  return {
    followers: st.hiddenSubscriberCount ? null : num(st.subscriberCount),
    day: { views: delta("views"), likes: delta("likes"), comments: delta("comments"), shares: null },
    posts,
    activity,
    warnings,
    raw: { channelId, title: channel.snippet?.title, statistics: st, totals, videos: posts.length },
  };
}
