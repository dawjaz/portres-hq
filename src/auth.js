// Logowanie do HQ: formularz + podpisane ciasteczko sesji (domyślnie 90 dni).
// Włączone, gdy ustawione HQ_USER i HQ_PASSWORD. Zmiana hasła unieważnia wszystkie sesje.
import { createHmac, timingSafeEqual } from "node:crypto";

const USER = process.env.HQ_USER || "";
const PASS = process.env.HQ_PASSWORD || "";
const DAYS = Math.max(1, Number(process.env.HQ_SESSION_DAYS) || 90);
const COOKIE = "hq_session";
export const AUTH_ENABLED = Boolean(USER && PASS);

// Klucz podpisu wyprowadzony z hasła (i opcjonalnie HQ_SESSION_SECRET).
const KEY = createHmac("sha256", "portres-hq-session").update(PASS + "\0" + (process.env.HQ_SESSION_SECRET || "")).digest();
const sign = v => createHmac("sha256", KEY).update(v).digest("base64url");

function safeEqual(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function isLoggedIn(req) {
  if (!AUTH_ENABLED) return true;
  const c = cookies(req)[COOKIE];
  if (!c) return false;
  const [exp, sig] = c.split(".");
  return Boolean(exp && sig && Number(exp) > Date.now() && safeEqual(sig, sign(exp)));
}

export function sessionCookie() {
  const exp = String(Date.now() + DAYS * 86400000);
  return `${COOKIE}=${exp}.${sign(exp)}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`;
}
export const logoutCookie = () => `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export function checkCredentials(user, pass) {
  // oba porównania zawsze wykonane (bez skrótu), odporne na pomiar czasu
  const u = safeEqual(user, USER), p = safeEqual(pass, PASS);
  return u && p;
}

// Proste ograniczenie prób: 10 nieudanych na 15 min z jednego IP.
const fails = new Map();
const WINDOW = 15 * 60000, LIMIT = 10;
export function clientIp(req) {
  return req.headers["cf-connecting-ip"] || (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "?";
}
export function tooManyAttempts(ip) {
  const f = fails.get(ip);
  if (f && Date.now() - f.first > WINDOW) { fails.delete(ip); return false; }
  return Boolean(f && f.n >= LIMIT);
}
export function recordFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > WINDOW) fails.set(ip, { n: 1, first: Date.now() });
  else f.n++;
}
export const clearFails = ip => fails.delete(ip);

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function loginPage(error = "") {
  return `<!DOCTYPE html>
<html lang="pl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Logowanie · PorTres HQ</title>
<style>
:root{color-scheme:light dark;--page:#f9f9f9;--surface:#fff;--ink:#191919;--ink2:#666;--border:rgba(11,11,11,.12);--accent:#191919;--accent-ink:#fff;--err:#dc3c3d}
@media (prefers-color-scheme:dark){:root{--page:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--border:rgba(255,255,255,.12);--accent:#efefef;--accent-ink:#191919;--err:#eb6263}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--page);color:var(--ink);font:16px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;padding:20px}
form{width:100%;max-width:360px;background:var(--surface);border:1px solid var(--border);border-radius:18px;padding:24px}
h1{font-size:22px;margin:0 0 4px}p{margin:0 0 18px;color:var(--ink2);font-size:14px}
label{display:block;font-size:13px;color:var(--ink2);margin:12px 0 4px}
input{width:100%;font:inherit;color:var(--ink);background:var(--page);border:1px solid var(--border);border-radius:10px;padding:11px 12px}
button{width:100%;margin-top:18px;font:inherit;font-weight:600;background:var(--accent);color:var(--accent-ink);border:0;border-radius:10px;padding:12px;cursor:pointer}
.err{color:var(--err);font-size:14px;margin:10px 0 0}
</style></head><body>
<form method="post" action="/login">
<h1>PorTres HQ</h1><p>Zaloguj się. Telefon zapamięta logowanie na ${DAYS} dni.</p>
<label for="u">Login</label><input id="u" name="username" autocomplete="username" autocapitalize="none" required>
<label for="p">Hasło</label><input id="p" name="password" type="password" autocomplete="current-password" required>
${error ? `<div class="err" role="alert">${esc(error)}</div>` : ""}
<button type="submit">Zaloguj</button>
</form></body></html>`;
}
