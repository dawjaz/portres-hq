// PorTres HQ: serwer HTTP bez zależności (node:http + node:sqlite).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { extname, join, normalize, sep } from "node:path";
import { db, migrate, PLATFORMS } from "./db.js";
import { ensureDemoFresh, clearDemo } from "./demo.js";
import { runCollectors, collectorStatus } from "./runner.js";
import { startPublisher, handlePublish, serveMedia } from "./publish/index.js";
import { AUTH_ENABLED, isLoggedIn, sessionCookie, logoutCookie, checkCredentials, clientIp, tooManyAttempts, recordFail, clearFails, loginPage } from "./auth.js";

const PORT = Number(process.env.PORT || 3000);
const DEMO = process.env.DEMO_DATA === "1";
const PUBLIC_DIR = new URL("../public/", import.meta.url).pathname;

migrate();
if (DEMO) ensureDemoFresh();
else if (clearDemo()) console.log("Usunięto dane przykładowe (DEMO_DATA wyłączone).");

// Kolektory w tle: 20 s po starcie, potem co COLLECT_EVERY_HOURS (domyślnie 6, 0 = wyłączone).
const EVERY_H = Number(process.env.COLLECT_EVERY_HOURS ?? 6);
let COLLECTORS = await collectorStatus();
console.log("Kolektory:", COLLECTORS.map(c => `${c.platform}=${c.configured ? "OK" : "brak " + c.missing.join(", ")}`).join("; ") || "brak");
if (!DEMO && EVERY_H > 0) {
  const tick = () => runCollectors().catch(e => console.error("Kolektory:", e));
  setTimeout(tick, 20000).unref();
  setInterval(tick, EVERY_H * 3600000).unref();
}

if (!DEMO) startPublisher(process.env);

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json" };
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...SECURITY_HEADERS, ...extra });
  res.end(data);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", c => { data += c; if (data.length > limit) { reject(new Error("too large")); req.destroy(); } });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}
const redirect = (res, to, extra = {}) => { res.writeHead(303, { Location: to, "Cache-Control": "no-store", ...SECURITY_HEADERS, ...extra }); res.end(); };

const cookie = (req, name) => (req.headers.cookie || "").split(/;\s*/).map(c => c.split("=")).find(([k]) => k === name)?.[1];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const infoPage = (title, text) => `<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 20px;color:#1a1a1a}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}a{color:#7ab}}a{font-weight:600}</style></head>
<body><h1 style="font-size:20px">${esc(title)}</h1><p>${esc(text)}</p><p><a href="/">← Wróć do HQ</a></p></body></html>`;

// TikTok: połączenie konta przez Login Kit (OAuth). Wymaga zalogowania do HQ, jeśli logowanie jest włączone.
async function tiktokConnect(req, res, url) {
  const tt = await import("./collectors/tiktok.js");
  const html = (status, title, text, extra) => send(res, status, infoPage(title, text), "text/html; charset=utf-8", extra);
  if (!process.env.TT_CLIENT_KEY || !process.env.TT_CLIENT_SECRET) return html(400, "TikTok", "Brak TT_CLIENT_KEY lub TT_CLIENT_SECRET w zmiennych Coolify.");
  const STATE_COOKIE = "hq_tt_state";
  if (url.pathname === "/connect/tiktok") {
    const state = randomBytes(16).toString("hex");
    return redirect(res, tt.authorizeUrl(process.env, state), { "Set-Cookie": `${STATE_COOKIE}=${state}; Path=/connect/tiktok; Max-Age=600; HttpOnly; Secure; SameSite=Lax` });
  }
  const clear = { "Set-Cookie": `${STATE_COOKIE}=; Path=/connect/tiktok; Max-Age=0; HttpOnly; Secure; SameSite=Lax` };
  if (url.searchParams.get("error")) return html(400, "TikTok: anulowano", `${url.searchParams.get("error")}: ${url.searchParams.get("error_description") || ""}`, clear);
  const state = url.searchParams.get("state"), code = url.searchParams.get("code");
  if (!code || !state || state !== cookie(req, STATE_COOKIE)) return html(400, "TikTok: błąd", "Nieprawidłowy lub przeterminowany link. Zacznij jeszcze raz od /connect/tiktok.", clear);
  try {
    const r = await tt.connect(process.env, code);
    COLLECTORS = await collectorStatus();
    if (!DEMO) runCollectors().catch(e => console.error("Kolektory:", e));
    console.log("TikTok połączony, zakresy:", r.scope);
    return html(200, "TikTok połączony ✔", `Zakresy: ${r.scope || "?"}. Pierwsze dane pojawią się w HQ za chwilę.`, clear);
  } catch (e) {
    return html(400, "TikTok: błąd", e.message, clear);
  }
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
    return { demo: DEMO, auth: AUTH_ENABLED, platforms: PLATFORMS, active, lastSync, collectors: COLLECTORS, runs, errors };
  },
  "GET /api/stats": (q) => db.prepare(`SELECT platform, day, followers, views, likes, comments, shares FROM daily_stats WHERE day >= ? ORDER BY day`).all(sinceDay(clampDays(q.get("days")))),
  "GET /api/posts": (q) => db.prepare(`SELECT id, platform, title, published_at, url, views, likes, comments, shares FROM posts WHERE published_at >= ? ORDER BY published_at`).all(Date.now() - clampDays(q.get("days")) * 86400000),
  "GET /api/activity": (q) => db.prepare(`SELECT id, platform, type, author, text, post_title, ts, url, status, draft FROM activity ORDER BY ts DESC LIMIT ?`).all(Math.min(500, Number.parseInt(q.get("limit"), 10) || 200)),
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/healthz") return send(res, 200, "ok", "text/plain");
    // Instagram czyta robots.txt przed pobraniem pliku: wolno tylko /m/.
    if (url.pathname === "/robots.txt") return send(res, 200, "User-agent: *\nAllow: /m/\nDisallow: /\n", "text/plain; charset=utf-8");
    // Media dla Buffera: bez logowania, ale pod losowym adresem i tylko dla zatwierdzonych wpisów.
    if (url.pathname.startsWith("/m/")) return await serveMedia(req, res, url);

    // Logowanie (formularz + ciasteczko sesji); wyłączone, gdy brak HQ_USER/HQ_PASSWORD.
    if (url.pathname === "/login") {
      if (!AUTH_ENABLED || (req.method === "GET" && isLoggedIn(req))) return redirect(res, "/");
      if (req.method === "GET") return send(res, 200, loginPage(), "text/html; charset=utf-8");
      if (req.method !== "POST") return send(res, 405, "Method not allowed", "text/plain");
      const ip = clientIp(req);
      if (tooManyAttempts(ip)) return send(res, 429, loginPage("Za dużo prób. Spróbuj za 15 minut."), "text/html; charset=utf-8");
      const form = new URLSearchParams(await readBody(req).catch(() => ""));
      if (!checkCredentials(form.get("username") || "", form.get("password") || "")) {
        recordFail(ip);
        return send(res, 401, loginPage("Zły login lub hasło."), "text/html; charset=utf-8");
      }
      clearFails(ip);
      return redirect(res, "/", { "Set-Cookie": sessionCookie() });
    }
    if (url.pathname === "/logout") return redirect(res, AUTH_ENABLED ? "/login" : "/", { "Set-Cookie": logoutCookie() });
    if (!isLoggedIn(req)) {
      if (url.pathname.startsWith("/api/")) return send(res, 401, { error: "login required" });
      return redirect(res, "/login");
    }

    if (url.pathname === "/connect/tiktok" || url.pathname === "/connect/tiktok/callback") return await tiktokConnect(req, res, url);
    if (url.pathname === "/api/queue" || url.pathname.startsWith("/api/queue/")) return await handlePublish(req, res, url, { send, readBody, authEnabled: AUTH_ENABLED, demo: DEMO });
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
    const rel = url.pathname === "/" ? "index.html" : url.pathname === "/queue" ? "queue.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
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

server.listen(PORT, () => console.log(`PorTres HQ na porcie ${PORT}${DEMO ? " (DEMO_DATA)" : ""}${AUTH_ENABLED ? " (logowanie włączone)" : ""}`));
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => server.close(() => { db.close(); process.exit(0); }));
