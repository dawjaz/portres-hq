// Uruchamianie kolektorów i zapis wyników do bazy.
// Wywołuje to serwer (co COLLECT_EVERY_HOURS, domyślnie 6 h) oraz `npm run collect` (ręcznie).
//
// Kolektor to plik w src/collectors/<serwis>.js:
//   export const platform = "yt";
//   export function enabled(env) { ... }            // true, gdy są potrzebne zmienne
//   export async function collect(env, ctx) {
//     return {
//       followers: 715,                              // stan teraz (null = nieznany)
//       day: { views, likes, comments, shares },     // sumy z dzisiejszego dnia (Europe/Warsaw)
//       posts: [{ id, title, published_at, url, views, likes, comments, shares }],
//       activity: [{ id, type, author, text, post_title, ts, url }],
//       raw: { ... }                                 // zapisywane w raw_snapshots
//     };
//   }
// ctx: { now, dayStart, lastRawBefore(ts), firstRawSince(ts), getState(), setState(obj) }
//   lastRawBefore/firstRawSince — poprzednie odczyty tego serwisu (raw);
//   getState/setState — trwały stan kolektora w bazie (np. odświeżony token), JSON.
import { readdirSync } from "node:fs";
import { db, warsawDay, warsawDayStart, getMeta, setMeta } from "./db.js";

let running = false;

// Stan konfiguracji kolektorów (bez wartości zmiennych) do /api/meta.
export async function collectorStatus(env = process.env) {
  const dir = new URL("./collectors/", import.meta.url);
  const out = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith(".js") && !f.startsWith("_")).sort()) {
    const mod = await import(new URL(f, dir));
    out.push({ platform: mod.platform, configured: Boolean(mod.enabled?.(env)), missing: mod.missing ? mod.missing(env) : [] });
  }
  return out;
}

export async function runCollectors(env = process.env, log = console) {
  if (running) { log.log("Kolektory już działają, pomijam."); return []; }
  running = true;
  const results = [];
  try {
    const dir = new URL("./collectors/", import.meta.url);
    const files = readdirSync(dir).filter(f => f.endsWith(".js") && !f.startsWith("_")).sort();
    for (const f of files) {
      const mod = await import(new URL(f, dir));
      if (!mod.enabled?.(env)) continue;
      const started = Date.now();
      const run = db.prepare("INSERT INTO collector_runs (platform, started_at) VALUES (?, ?)").run(mod.platform, started);
      try {
        const out = await mod.collect(env, makeCtx(mod.platform, started));
        store(mod.platform, out, started);
        const msg = `posts: ${out.posts?.length ?? 0}, activity: ${out.activity?.length ?? 0}${out.warnings?.length ? "; " + out.warnings.join("; ") : ""}`;
        db.prepare("UPDATE collector_runs SET finished_at = ?, ok = 1, message = ? WHERE id = ?").run(Date.now(), msg.slice(0, 500), run.lastInsertRowid);
        log.log(`[${mod.platform}] OK (${msg})`);
        results.push({ platform: mod.platform, ok: true, message: msg });
      } catch (e) {
        const msg = String(e?.message || e).slice(0, 500);
        db.prepare("UPDATE collector_runs SET finished_at = ?, ok = 0, message = ? WHERE id = ?").run(Date.now(), msg, run.lastInsertRowid);
        log.error(`[${mod.platform}] BŁĄD: ${msg}`);
        results.push({ platform: mod.platform, ok: false, message: msg });
      }
    }
    if (!results.length) log.log("Żaden kolektor nie jest skonfigurowany (brak kluczy w zmiennych środowiskowych).");
  } finally {
    running = false;
  }
  return results;
}

function makeCtx(platform, now) {
  const parse = r => (r ? { ts: r.ts, ...JSON.parse(r.payload) } : null);
  return {
    now,
    dayStart: warsawDayStart(now),
    lastRawBefore: ts => parse(db.prepare("SELECT ts, payload FROM raw_snapshots WHERE platform = ? AND ts < ? ORDER BY ts DESC LIMIT 1").get(platform, ts)),
    firstRawSince: ts => parse(db.prepare("SELECT ts, payload FROM raw_snapshots WHERE platform = ? AND ts >= ? ORDER BY ts ASC LIMIT 1").get(platform, ts)),
    getState: () => { try { return JSON.parse(getMeta("state:" + platform) || "{}"); } catch { return {}; } },
    setState: obj => setMeta("state:" + platform, JSON.stringify(obj)),
  };
}

function store(platform, out, ts) {
  const now = Date.now(), day = warsawDay(ts);
  db.exec("BEGIN");
  try {
    if (out.raw) db.prepare("INSERT OR REPLACE INTO raw_snapshots (platform, ts, payload) VALUES (?,?,?)").run(platform, ts, JSON.stringify(out.raw));
    const d = out.day || {};
    db.prepare(`INSERT INTO daily_stats (platform, day, followers, views, likes, comments, shares, updated_at)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(platform, day) DO UPDATE SET
        followers = COALESCE(excluded.followers, followers),
        views = excluded.views, likes = excluded.likes, comments = excluded.comments,
        shares = excluded.shares, updated_at = excluded.updated_at`)
      .run(platform, day, out.followers ?? null, d.views ?? 0, d.likes ?? 0, d.comments ?? 0, d.shares ?? null, now);
    const sp = db.prepare(`INSERT INTO posts (id, platform, title, published_at, url, views, likes, comments, shares, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, url = excluded.url, views = excluded.views, likes = excluded.likes,
        comments = excluded.comments, shares = excluded.shares, updated_at = excluded.updated_at`);
    for (const p of out.posts || []) sp.run(`${platform}:${p.id}`, platform, p.title, p.published_at, p.url ?? null, p.views ?? 0, p.likes ?? 0, p.comments ?? 0, p.shares ?? null, now);
    // Nowa aktywność trafia jako 'new'; już znana zachowuje status i szkic.
    const sa = db.prepare(`INSERT INTO activity (id, platform, type, author, text, post_title, ts, url)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`);
    for (const a of out.activity || []) sa.run(`${platform}:${a.id}`, platform, a.type, a.author, a.text, a.post_title ?? null, a.ts, a.url ?? null);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
