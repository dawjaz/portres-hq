// Uruchamianie kolektorów statystyk: `npm run collect` (w Coolify jako Scheduled Task co 6 h).
// Każdy kolektor to plik w src/collectors/<serwis>.js eksportujący:
//   export const platform = "yt";
//   export function enabled(env) { return Boolean(env.YT_API_KEY); }
//   export async function collect(env) {
//     return {
//       followers: 715,                       // stan teraz
//       day: { views, likes, comments, shares }, // sumy z dzisiejszego dnia (opcjonalnie)
//       posts: [{ id, title, published_at, url, views, likes, comments, shares }],
//       activity: [{ id, type, author, text, post_title, ts, url }],
//       raw: { ...dowolny JSON do raw_snapshots }
//     };
//   }
// Kolektory dojdą w Etapie 3 (najpierw YouTube i Instagram, potem X, na końcu TikTok).
import { readdirSync } from "node:fs";
import { db, migrate, warsawDay } from "./db.js";

migrate();

if (process.env.DEMO_DATA === "1") {
  console.log("DEMO_DATA=1: kolektory wyłączone (wyłącz demo, gdy podłączysz prawdziwe API).");
  process.exit(0);
}

const dir = new URL("./collectors/", import.meta.url);
const files = readdirSync(dir).filter(f => f.endsWith(".js") && !f.startsWith("_"));
if (!files.length) console.log("Brak kolektorów w src/collectors/ (Etap 3).");

for (const f of files) {
  const mod = await import(new URL(f, dir));
  if (!mod.enabled?.(process.env)) { console.log(`[${mod.platform}] pominięty (brak konfiguracji)`); continue; }
  const started = Date.now();
  const run = db.prepare("INSERT INTO collector_runs (platform, started_at) VALUES (?, ?)").run(mod.platform, started);
  try {
    const out = await mod.collect(process.env);
    store(mod.platform, out, started);
    db.prepare("UPDATE collector_runs SET finished_at = ?, ok = 1, message = ? WHERE id = ?")
      .run(Date.now(), `posts: ${out.posts?.length ?? 0}, activity: ${out.activity?.length ?? 0}`, run.lastInsertRowid);
    console.log(`[${mod.platform}] OK`);
  } catch (e) {
    db.prepare("UPDATE collector_runs SET finished_at = ?, ok = 0, message = ? WHERE id = ?")
      .run(Date.now(), String(e?.message || e).slice(0, 500), run.lastInsertRowid);
    console.error(`[${mod.platform}] BŁĄD:`, e);
    process.exitCode = 1;
  }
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
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, views = excluded.views, likes = excluded.likes,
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

