// Harmonogram: wysyła zatwierdzone wpisy o czasie, sprawdza statusy, pilnuje błędów.
import { db, getMeta } from "../db.js";
import * as buffer from "./buffer.js";
import * as xpost from "./xpost.js";

export const ADAPTERS = { ig: buffer, tt: buffer, yt: buffer, x: xpost };
export const LEAD = { ig: 10 * 60000, tt: 10 * 60000, yt: 10 * 60000, x: 0 }; // Buffer dostaje wpis chwilę przed czasem
export const LATE_LIMIT = 3 * 3600000;
const NAMES = { ig: "Instagram", tt: "TikTok", yt: "YouTube", x: "X" };

export const isPaused = () => getMeta("publish_paused") === "1";
export const parseJob = r => r && { ...r, media: JSON.parse(r.media) };
export const mediaUrls = (env, job) => job.media.map(m => `${(env.PUBLIC_URL || "https://hq.portresgame.com").replace(/\/$/, "")}/m/${m.token}/${encodeURIComponent(m.name)}`);

export function setStatus(job, status, fields = {}) {
  db.prepare("UPDATE publish_jobs SET status = ?, external_id = COALESCE(?, external_id), url = COALESCE(?, url), error = ?, updated_at = ? WHERE entry = ? AND platform = ?")
    .run(status, fields.id ?? null, fields.url ?? null, fields.error ? String(fields.error).slice(0, 500) : null, Date.now(), job.entry, job.platform);
}

export async function notify(env, text, fetchImpl = globalThis.fetch) {
  if (!env.NTFY_TOPIC) return;
  try {
    await fetchImpl(`${env.NTFY_URL || "https://ntfy.sh"}/${encodeURIComponent(env.NTFY_TOPIC)}`, { method: "POST", body: text, headers: { Title: "PorTres HQ" }, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    console.error("ntfy:", e.message);
  }
}

// Po restarcie w trakcie wysyłki nie wiadomo, co wyszło.
export function recover() {
  db.prepare("UPDATE publish_jobs SET status = 'check', error = 'Restart w trakcie wysyłki. Sprawdź profil.', updated_at = ? WHERE status = 'sending'").run(Date.now());
}

export async function sendJob(env, job, { fetchImpl, adapters = ADAPTERS } = {}) {
  // zajęcie wpisu: tylko jeden wywołujący przejdzie
  const claimed = db.prepare("UPDATE publish_jobs SET status = 'sending', error = NULL, updated_at = ? WHERE entry = ? AND platform = ? AND status = 'approved' AND hash = ?")
    .run(Date.now(), job.entry, job.platform, job.hash).changes;
  if (!claimed) return;
  const name = `${NAMES[job.platform]} · ${job.entry}`;
  try {
    const r = await adapters[job.platform].publish(env, job, mediaUrls(env, job), fetchImpl);
    setStatus(job, r.status, r);
    console.log(`[publikacja] ${name}: ${r.status}`);
    if (r.status === "published") await notify(env, `Opublikowano: ${name}`, fetchImpl);
  } catch (e) {
    setStatus(job, e.uncertain ? "check" : "error", { error: e.message });
    console.error(`[publikacja] ${name}: ${e.message}`);
    await notify(env, `${e.uncertain ? "Sprawdź profil" : "Błąd"}: ${name}. ${e.message}`, fetchImpl);
  }
}

export async function tick(env, { now = Date.now(), fetchImpl, adapters = ADAPTERS } = {}) {
  // 1. Spóźnione (np. serwer stał): nie wychodzą same.
  for (const r of db.prepare("SELECT * FROM publish_jobs WHERE status = 'approved' AND due_at < ?").all(now - LATE_LIMIT)) {
    setStatus(r, "missed", { error: "Minął termin o ponad 3 h." });
    await notify(env, `Pominięty termin: ${NAMES[r.platform]} · ${r.entry}`, fetchImpl);
  }
  // 2. Te, na które przyszła pora.
  if (!isPaused()) {
    for (const r of db.prepare("SELECT * FROM publish_jobs WHERE status = 'approved' ORDER BY due_at").all()) {
      if (r.due_at - LEAD[r.platform] <= now && !adapters[r.platform].missing?.(env).length) await sendJob(env, parseJob(r), { fetchImpl, adapters });
    }
  }
  // 3. Wpisy przekazane do Buffera: czy już wyszły?
  for (const r of db.prepare("SELECT * FROM publish_jobs WHERE status = 'submitted' AND due_at <= ?").all(now)) {
    const name = `${NAMES[r.platform]} · ${r.entry}`;
    try {
      const res = await adapters[r.platform].check(env, parseJob(r), fetchImpl);
      if (res) {
        setStatus(r, res.status, res);
        await notify(env, res.status === "published" ? `Opublikowano: ${name}` : `Błąd: ${name}. ${res.error}`, fetchImpl);
      } else if (now - r.due_at > 3600000) {
        setStatus(r, "check", { error: "Buffer nie potwierdził publikacji przez godzinę." });
        await notify(env, `Sprawdź profil: ${name}`, fetchImpl);
      }
    } catch (e) {
      console.error(`[publikacja] status ${name}: ${e.message}`);
    }
  }
}
