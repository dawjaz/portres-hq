// Publikacja: uruchomienie w serwerze, API strony /queue i podawanie mediów.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { db, setMeta } from "../db.js";
import { makeSource, syncQueue, mediaPath, MEDIA_TYPES, ext } from "./queue.js";
import * as buffer from "./buffer.js";
import * as xpost from "./xpost.js";
import { ADAPTERS, isPaused, parseJob, recover, sendJob, setStatus, tick } from "./scheduler.js";

const sync = { at: null, errors: [] };
let env_ = process.env, busy = Promise.resolve();
// synchronizacja i wysyłka nigdy nie biegną równocześnie
const serial = fn => (busy = busy.then(fn).catch(e => console.error("Publikacja:", e)));

async function doSync() {
  const source = makeSource(env_);
  if (!source) return;
  try {
    sync.errors = await syncQueue(source);
    sync.at = Date.now();
  } catch (e) {
    sync.errors = [e.message];
  }
}

export function startPublisher(env) {
  env_ = env;
  recover();
  const run = () => serial(() => tick(env_));
  setTimeout(() => { serial(doSync); run(); }, 5000).unref();
  setInterval(run, 60000).unref();
  setInterval(() => serial(doSync), 10 * 60000).unref();
}

export async function serveMedia(req, res, url) {
  const [, , token, name] = url.pathname.split("/");
  // Diagnostyka (bez tokenu w logu): kto pobiera media i z jakim skutkiem.
  res.on("close", () => console.log(`[media] ${req.method} ${name} → ${res.statusCode}${res.writableFinished ? "" : " (przerwane)"} range=${req.headers.range || "-"} ua=${String(req.headers["user-agent"] || "-").slice(0, 120)}`));
  const rows = db.prepare("SELECT media FROM publish_jobs WHERE status IN ('approved','sending','submitted','check') OR (status = 'published' AND updated_at > ?)").all(Date.now() - 86400000);
  const m = token && rows.flatMap(r => JSON.parse(r.media)).find(a => a.token === token && encodeURIComponent(a.name) === name);
  const size = m && (req.method === "GET" || req.method === "HEAD") ? (await stat(mediaPath(m)).catch(() => null))?.size : null;
  if (!size) { res.writeHead(404); return res.end("Not found"); }
  const headers = { "Content-Type": MEDIA_TYPES[ext(m.name)], "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" };
  let start = 0, end = size - 1, status = 200;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    end = range[1] && range[2] ? Math.min(Number(range[2]), end) : end;
    if (start > end) { res.writeHead(416, { "Content-Range": `bytes */${size}` }); return res.end(); }
    status = 206;
    headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(status, { ...headers, "Content-Length": end - start + 1 });
  if (req.method === "HEAD") return res.end();
  createReadStream(mediaPath(m), { start, end }).on("error", () => res.destroy()).pipe(res);
}

function state() {
  const jobs = db.prepare("SELECT * FROM publish_jobs WHERE status != 'published' OR due_at > ? ORDER BY due_at, entry, platform").all(Date.now() - 30 * 86400000)
    .map(parseJob).map(j => ({ entry: j.entry, platform: j.platform, due_at: j.due_at, title: j.title, text: j.text, status: j.status, url: j.url, error: j.error, hash: j.hash,
      media: j.media.map(m => ({ name: m.name, preview: `/api/queue/media/${m.sha}.${ext(m.name)}` })) }));
  return {
    paused: isPaused(), syncedAt: sync.at, syncErrors: sync.errors, sourceReady: Boolean(makeSource(env_)),
    missing: [...buffer.missing(env_), ...xpost.missing(env_)], notifications: Boolean(env_.NTFY_TOPIC), jobs,
  };
}

async function connections() {
  const out = {};
  if (buffer.missing(env_).length) out.buffer = "brak BUFFER_API_KEY";
  else {
    try { out.buffer = (await buffer.channels(env_)).map(c => `${c.service}: ${c.name}`).join(", ") || "brak kanałów"; }
    catch (e) { out.buffer = e.message; }
  }
  out.x = xpost.missing(env_).length ? "brak kluczy X" : "klucze są (zapis sprawdzi pierwsza publikacja)";
  return out;
}

// Wywoływane dopiero po sprawdzeniu logowania w server.js.
export async function handlePublish(req, res, url, { send, readBody, authEnabled, demo }) {
  const preview = /^\/api\/queue\/media\/([0-9a-f]{40})\.(mp4|png|jpe?g)$/.exec(url.pathname);
  if (preview && req.method === "GET") {
    const file = mediaPath({ sha: preview[1], name: "a." + preview[2] });
    if (!(await stat(file).catch(() => null))) return send(res, 404, { error: "not found" });
    res.writeHead(200, { "Content-Type": MEDIA_TYPES[preview[2]], "Cache-Control": "private, max-age=3600" });
    return createReadStream(file).pipe(res);
  }
  if (req.method === "GET" && url.pathname === "/api/queue") return send(res, 200, state());
  if (req.method !== "POST") return send(res, 404, { error: "not found" });
  // Bez hasła do HQ nie ma publikowania; żądania tylko z własnej strony.
  if (!authEnabled || demo) return send(res, 403, { error: "publikacja wymaga HQ_USER i HQ_PASSWORD (i wyłączonego DEMO_DATA)" });
  if (req.headers["x-hq"] !== "1") return send(res, 403, { error: "forbidden" });
  let body;
  try { body = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: "bad json" }); }
  const action = url.pathname.slice("/api/queue/".length);

  if (action === "pause") { setMeta("publish_paused", body.paused ? "1" : "0"); return send(res, 200, state()); }
  if (action === "sync") { await serial(doSync); return send(res, 200, state()); }
  if (action === "connections") return send(res, 200, await connections());

  const job = parseJob(db.prepare("SELECT * FROM publish_jobs WHERE entry = ? AND platform = ?").get(String(body.entry), String(body.platform)));
  if (!job) return send(res, 404, { error: "nie ma takiego wpisu" });
  if (body.hash !== job.hash) return send(res, 409, { error: "Treść się zmieniła. Odśwież stronę." });
  const from = (...s) => s.includes(job.status);
  if (action === "approve" && from("draft")) {
    if (job.due_at < Date.now()) return send(res, 409, { error: "Termin już minął. Użyj „Publikuj teraz”." });
    setStatus(job, "approved");
  } else if (action === "unapprove" && from("approved")) setStatus(job, "draft");
  else if ((action === "now" && from("draft", "approved", "missed", "error")) || (action === "resend" && from("check"))) {
    if (isPaused()) return send(res, 409, { error: "Publikacja jest wstrzymana." });
    const need = ADAPTERS[job.platform].missing(env_);
    if (need.length) return send(res, 409, { error: "Brak zmiennych: " + need.join(", ") });
    db.prepare("UPDATE publish_jobs SET status = 'approved', due_at = ?, external_id = NULL WHERE entry = ? AND platform = ?").run(Date.now(), job.entry, job.platform);
    serial(() => sendJob(env_, { ...job, due_at: Date.now() }));
    await busy;
  } else if (action === "done" && from("check", "missed", "error", "draft")) setStatus(job, "published");
  else return send(res, 409, { error: "Tej akcji nie można teraz wykonać." });
  return send(res, 200, state());
}
