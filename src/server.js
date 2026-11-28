// PorTres HQ: serwer HTTP bez zależności (node:http + node:sqlite).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { db, migrate, PLATFORMS } from "./db.js";
import { ensureDemoFresh, clearDemo } from "./demo.js";
import { runCollectors } from "./runner.js";

const PORT = Number(process.env.PORT || 3000);
const DEMO = process.env.DEMO_DATA === "1";
const USER = process.env.HQ_USER || "";
const PASS = process.env.HQ_PASSWORD || "";
const PUBLIC_DIR = new URL("../public/", import.meta.url).pathname;

migrate();
if (DEMO) ensureDemoFresh();
else if (clearDemo()) console.log("Usunięto dane przykładowe (DEMO_DATA wyłączone).");

// Kolektory w tle: 20 s po starcie, potem co COLLECT_EVERY_HOURS (domyślnie 6, 0 = wyłączone).
const EVERY_H = Number(process.env.COLLECT_EVERY_HOURS ?? 6);
if (!DEMO && EVERY_H > 0) {
  const tick = () => runCollectors().catch(e => console.error("Kolektory:", e));
  setTimeout(tick, 20000).unref();
  setInterval(tick, EVERY_H * 3600000).unref();
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json" };
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...SECURITY_HEADERS, ...extra });
  res.end(data);
}

function safeEqual(a, b) {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
// Opcjonalna dodatkowa bramka (HQ_USER + HQ_PASSWORD), zanim stanie Cloudflare Access.
function authorized(req) {
  if (!USER || !PASS) return true;
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  const [u, ...rest] = Buffer.from(h.slice(6), "base64").toString().split(":");
  return safeEqual(u, USER) & safeEqual(rest.join(":"), PASS) ? true : false;
}

const clampDays = v => Math.min(400, Math.max(1, Number.parseInt(v, 10) || 90));
const sinceDay = days => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw" }).format(new Date(Date.now() - (days - 1) * 86400000));

const api = {
  "GET /api/meta": () => {
    const runs = db.prepare(`SELECT platform, MAX(finished_at) AS last_ok FROM collector_runs WHERE ok = 1 GROUP BY platform`).all();
    const errors = db.prepare(`SELECT platform, finished_at, message FROM collector_runs WHERE ok = 0 AND id IN (SELECT MAX(id) FROM collector_runs GROUP BY platform)`).all();
    const lastSync = runs.reduce((m, r) => Math.max(m, r.last_ok || 0), 0) || null;
    // serwisy, dla których są już jakiekolwiek dane (front pokazuje tylko je)
    const active = db.prepare("SELECT DISTINCT platform FROM daily_stats").all().map(r => r.platform);
    return { demo: DEMO, platforms: PLATFORMS, active, lastSync, runs, errors };
  },
  "GET /api/stats": (q) => db.prepare(`SELECT platform, day, followers, views, likes, comments, shares FROM daily_stats WHERE day >= ? ORDER BY day`).all(sinceDay(clampDays(q.get("days")))),
  "GET /api/posts": (q) => db.prepare(`SELECT id, platform, title, published_at, url, views, likes, comments, shares FROM posts WHERE published_at >= ? ORDER BY published_at`).all(Date.now() - clampDays(q.get("days")) * 86400000),
  "GET /api/activity": (q) => db.prepare(`SELECT id, platform, type, author, text, post_title, ts, url, status, draft FROM activity ORDER BY ts DESC LIMIT ?`).all(Math.min(500, Number.parseInt(q.get("limit"), 10) || 200)),
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/healthz") return send(res, 200, "ok", "text/plain");
    if (!authorized(req)) return send(res, 401, "Wymagane logowanie", "text/plain; charset=utf-8", { "WWW-Authenticate": 'Basic realm="PorTres HQ", charset="UTF-8"' });

    if (url.pathname.startsWith("/api/")) {
      if (DEMO) ensureDemoFresh();
      const m = url.pathname.match(/^\/api\/activity\/([^/]+)\/seen$/);
      if (m && req.method === "POST") {
        const r = db.prepare("UPDATE activity SET status = 'seen' WHERE id = ?").run(decodeURIComponent(m[1]));
        return send(res, r.changes ? 200 : 404, { ok: r.changes > 0 });
      }
      const h = api[`${req.method} ${url.pathname}`];
      return h ? send(res, 200, h(url.searchParams)) : send(res, 404, { error: "not found" });
    }

    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain");
    const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = normalize(join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep)) return send(res, 404, "Not found", "text/plain");
    try {
      const body = await readFile(file);
      return send(res, 200, body, TYPES[extname(file)] || "application/octet-stream");
    } catch {
      return send(res, 404, "Not found", "text/plain");
    }
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: "internal" });
  }
});

server.listen(PORT, () => console.log(`PorTres HQ na porcie ${PORT}${DEMO ? " (DEMO_DATA)" : ""}${USER && PASS ? " (hasło włączone)" : ""}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => { db.close(); process.exit(0); }));
