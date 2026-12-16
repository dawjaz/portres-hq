// Kolejka publikacji: czytanie wpisów (repo GitHub albo katalog) i zapis do bazy.
//
// Układ źródła:
//   queue/<wpis>/post.json
//   queue/<wpis>/<pliki mediów>
// post.json:
//   { "date": "2026-12-22", "time": "18:00", "media": ["klip.mp4"],
//     "targets": { "ig": {"text": "..."}, "tt": {"text": "..."},
//                  "yt": {"title": "...", "text": "..."}, "x": {"text": "..."} } }
// Data i godzina są w strefie Europe/Warsaw.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { db, PLATFORMS, warsawDay, warsawDayStart } from "../db.js";

const DATA_DIR = process.env.DATA_DIR || "./data";
export const MEDIA_DIR = join(DATA_DIR, "media");
export const MEDIA_TYPES = { mp4: "video/mp4", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
export const ext = name => name.split(".").pop().toLowerCase();
export const isVideo = name => ext(name) === "mp4";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_FILE = 100 * 1024 * 1024;

// "2026-12-22" + "18:00" w Europe/Warsaw → ms od epoki.
export function warsawTime(date, time) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || ""), t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time || "");
  if (!d || !t) throw new Error("zła data lub godzina (RRRR-MM-DD, GG:MM)");
  const noon = Date.parse(`${date}T12:00:00Z`);
  if (Number.isNaN(noon) || new Date(noon).toISOString().slice(0, 10) !== date) throw new Error("nie ma takiej daty: " + date);
  const ts = warsawDayStart(noon) + (Number(t[1]) * 60 + Number(t[2])) * 60000;
  if (warsawDay(ts) !== date) throw new Error("zła data");
  return ts;
}

// Długość tekstu tak, jak liczy X (emoji i znaki spoza łacinki = 2).
export const xLength = s => [...new Intl.Segmenter().segment(s)].reduce((n, { segment }) => n + (/[^\u0000-ჿ -‍‐-‟′-‷]/u.test(segment) ? 2 : 1), 0);

export function validate(post) {
  const media = post.media || [];
  if (!Array.isArray(media) || media.length > 10) throw new Error("media: lista do 10 plików");
  for (const m of media) if (!NAME.test(m) || !MEDIA_TYPES[ext(m)]) throw new Error("niedozwolony plik: " + m);
  const videos = media.filter(isVideo).length;
  if (videos && media.length > 1) throw new Error("wideo musi być jedynym plikiem");
  const targets = Object.entries(post.targets || {});
  if (!targets.length) throw new Error("brak targets");
  for (const [p, t] of targets) {
    if (!PLATFORMS.includes(p)) throw new Error("nieznany serwis: " + p);
    if (typeof t.text !== "string" || !t.text.trim()) throw new Error(p + ": brak tekstu");
    if ((p === "tt" || p === "yt") && videos !== 1) throw new Error(p + ": potrzebny plik mp4");
    if (p === "ig" && !media.length) throw new Error("ig: potrzebny plik");
    if (p === "yt" && !(t.title && t.title.length <= 100)) throw new Error("yt: tytuł (do 100 znaków)");
    if (p === "x" && xLength(t.text) > 280) throw new Error("x: tekst dłuższy niż 280 znaków");
    if (p === "x" && media.length > 4) throw new Error("x: najwyżej 4 obrazy");
  }
  return { dueAt: warsawTime(post.date, post.time || "18:00"), media, targets };
}

// Źródło: katalog lokalny (QUEUE_DIR, do testów) albo prywatne repo GitHub.
export function makeSource(env, fetchImpl = globalThis.fetch) {
  if (env.QUEUE_DIR) return dirSource(env.QUEUE_DIR);
  if (env.QUEUE_REPO && env.QUEUE_TOKEN) return githubSource(env, fetchImpl);
  return null;
}

function dirSource(root) {
  return {
    async list() {
      const out = [];
      for (const d of await readdir(join(root, "queue"), { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        for (const name of await readdir(join(root, "queue", d.name))) {
          const path = join(root, "queue", d.name, name);
          const buf = await readFile(path);
          out.push({ entry: d.name, name, size: (await stat(path)).size, sha: createHash("sha1").update(buf).digest("hex"), read: async () => buf });
        }
      }
      return out;
    },
  };
}

function githubSource(env, fetchImpl) {
  const base = `https://api.github.com/repos/${env.QUEUE_REPO}`;
  const get = async (path, accept = "application/vnd.github+json") => {
    const res = await fetchImpl(base + path, {
      headers: { Authorization: `Bearer ${env.QUEUE_TOKEN}`, Accept: accept, "User-Agent": "portres-hq", "X-GitHub-Api-Version": "2022-11-28" },
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`GitHub ${res.status}: sprawdź QUEUE_REPO i QUEUE_TOKEN`);
    return res;
  };
  return {
    async list() {
      const tree = await (await get(`/git/trees/${encodeURIComponent(env.QUEUE_BRANCH || "main")}?recursive=1`)).json();
      if (tree.truncated) throw new Error("GitHub: lista plików ucięta, przenieś stare wpisy poza queue/");
      return (tree.tree || []).flatMap(f => {
        const m = /^queue\/([^/]+)\/([^/]+)$/.exec(f.path);
        if (!m || f.type !== "blob") return [];
        return [{ entry: m[1], name: m[2], sha: f.sha, size: f.size, read: async () => Buffer.from(await (await get(`/git/blobs/${f.sha}`, "application/vnd.github.raw+json")).arrayBuffer()) }];
      });
    },
  };
}

export const mediaPath = m => join(MEDIA_DIR, `${m.sha}.${ext(m.name)}`);

// Pobiera kolejkę i aktualizuje publish_jobs. Zwraca listę błędów do pokazania w HQ.
export async function syncQueue(source, now = Date.now()) {
  const files = await source.list();
  const entries = Map.groupBy(files, f => f.entry);
  const errors = [], seen = new Set();
  await mkdir(MEDIA_DIR, { recursive: true });
  for (const [entry, list] of entries) {
    const manifest = list.find(f => f.name === "post.json");
    if (!manifest) continue;
    try {
      if (!NAME.test(entry)) throw new Error("zła nazwa folderu");
      const post = JSON.parse((await manifest.read()).toString("utf8"));
      const { dueAt, media, targets } = validate(post);
      const assets = [];
      for (const name of media) {
        const f = list.find(x => x.name === name);
        if (!f) throw new Error("brak pliku " + name);
        if (f.size > MAX_FILE) throw new Error("plik większy niż 100 MB: " + name);
        const asset = { name, sha: f.sha, size: f.size };
        if (!existsSync(mediaPath(asset))) {
          const tmp = mediaPath(asset) + ".tmp";
          await writeFile(tmp, await f.read());
          await rename(tmp, mediaPath(asset));
        }
        assets.push(asset);
      }
      for (const [platform, t] of targets) {
        seen.add(`${entry}/${platform}`);
        upsert({ entry, platform, dueAt, title: t.title || null, text: t.text, assets, now });
      }
    } catch (e) {
      errors.push(`${entry}: ${e.message}`);
      // błędny wpis nie może wyjść w starej wersji
      db.prepare("UPDATE publish_jobs SET status = 'draft', updated_at = ? WHERE entry = ? AND status IN ('approved','missed')").run(now, entry);
      for (const r of db.prepare("SELECT platform FROM publish_jobs WHERE entry = ?").all(entry)) seen.add(`${entry}/${r.platform}`);
    }
  }
  // Usunięte z repo i jeszcze niewysłane znikają z kalendarza.
  for (const r of db.prepare("SELECT entry, platform FROM publish_jobs WHERE status IN ('draft','approved','missed','error')").all()) {
    if (!seen.has(`${r.entry}/${r.platform}`)) db.prepare("DELETE FROM publish_jobs WHERE entry = ? AND platform = ?").run(r.entry, r.platform);
  }
  return errors;
}

function upsert({ entry, platform, dueAt, title, text, assets, now }) {
  const hash = createHash("sha256").update(JSON.stringify([dueAt, title, text, assets.map(a => [a.name, a.sha])])).digest("hex");
  const old = db.prepare("SELECT hash, status, media FROM publish_jobs WHERE entry = ? AND platform = ?").get(entry, platform);
  if (old && (old.hash === hash || ["sending", "submitted", "published", "check"].includes(old.status))) return;
  const media = JSON.stringify(assets.map(a => ({ ...a, token: randomBytes(18).toString("base64url") })));
  db.prepare(`INSERT INTO publish_jobs (entry, platform, due_at, title, text, media, hash, status, updated_at) VALUES (?,?,?,?,?,?,?, 'draft', ?)
    ON CONFLICT(entry, platform) DO UPDATE SET due_at = excluded.due_at, title = excluded.title, text = excluded.text, media = excluded.media,
      hash = excluded.hash, status = 'draft', error = NULL, external_id = NULL, url = NULL, updated_at = excluded.updated_at`)
    .run(entry, platform, dueAt, title, text, media, hash, now);
}
