// Publikacja na X (API v2, OAuth 1.0a). Token musi mieć uprawnienie „Read and write”.
import { readFile } from "node:fs/promises";
import { oauthHeader } from "../collectors/x.js";
import { ext, isVideo, mediaPath, MEDIA_TYPES } from "./queue.js";

export const platforms = ["x"];
const VARS = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"];
export const missing = env => VARS.filter(k => !env[k]);
const CHUNK = 4 * 1024 * 1024;

async function call(env, method, path, { query, json, form } = {}, fetchImpl) {
  const creds = { consumerKey: env.X_API_KEY, consumerSecret: env.X_API_SECRET, token: env.X_ACCESS_TOKEN, tokenSecret: env.X_ACCESS_SECRET };
  const base = "https://api.x.com/2/" + path;
  const url = new URL(base);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, v);
  const headers = { Authorization: oauthHeader(method, base, query || {}, creds) };
  if (json) headers["Content-Type"] = "application/json";
  const res = await fetchImpl(url, { method, headers, body: json ? JSON.stringify(json) : form, signal: AbortSignal.timeout(120000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = `X ${path}: HTTP ${res.status} ${body.detail || body.title || body.errors?.[0]?.message || ""}`.trim();
    if (res.status === 401 || res.status === 403) msg += " (czy token ma „Read and write”? Po zmianie uprawnień wygeneruj Access Token ponownie)";
    throw Object.assign(new Error(msg), { httpStatus: res.status });
  }
  return body;
}

const blobForm = (buf, type, fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, String(v));
  f.set("media", new Blob([buf], { type }), "media");
  return f;
};

async function upload(env, m, fetchImpl, sleep) {
  const buf = await readFile(mediaPath(m)), type = MEDIA_TYPES[ext(m.name)];
  if (!isVideo(m.name)) return (await call(env, "POST", "media/upload", { form: blobForm(buf, type, { media_category: "tweet_image" }) }, fetchImpl)).data.id;
  const id = (await call(env, "POST", "media/upload/initialize", { json: { media_type: type, total_bytes: buf.length, media_category: "tweet_video" } }, fetchImpl)).data.id;
  for (let i = 0; i * CHUNK < buf.length; i++)
    await call(env, "POST", `media/upload/${id}/append`, { form: blobForm(buf.subarray(i * CHUNK, (i + 1) * CHUNK), type, { segment_index: i }) }, fetchImpl);
  let info = (await call(env, "POST", `media/upload/${id}/finalize`, {}, fetchImpl)).data?.processing_info;
  for (let n = 0; info && info.state !== "succeeded"; n++) {
    if (info.state === "failed") throw new Error("X: przetwarzanie wideo nieudane: " + (info.error?.message || ""));
    if (n >= 60) throw new Error("X: przetwarzanie wideo trwa zbyt długo");
    await sleep((info.check_after_secs || 3) * 1000);
    info = (await call(env, "GET", "media/upload", { query: { command: "STATUS", media_id: id } }, fetchImpl)).data?.processing_info;
  }
  return id;
}

export async function publish(env, job, _urls, fetchImpl = globalThis.fetch, sleep = ms => new Promise(r => setTimeout(r, ms))) {
  const ids = [];
  for (const m of job.media) ids.push(await upload(env, m, fetchImpl, sleep)); // błąd tutaj = nic nie opublikowano
  let body;
  try {
    body = await call(env, "POST", "tweets", { json: { text: job.text, ...(ids.length && { media: { media_ids: ids } }) } }, fetchImpl);
  } catch (e) {
    e.uncertain = !e.httpStatus || e.httpStatus >= 500;
    throw e;
  }
  if (!body.data?.id) throw Object.assign(new Error("X: odpowiedź bez identyfikatora posta"), { uncertain: true });
  return { status: "published", id: body.data.id, url: `https://x.com/portresgame/status/${body.data.id}` };
}
