// Baza HQ: SQLite wbudowany w Node (node:sqlite), plik w katalogu DATA_DIR.
// W Coolify DATA_DIR musi być na trwałym wolumenie (Persistent Storage), inaczej
// historia statystyk zniknie przy każdym wdrożeniu.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const PLATFORMS = ["ig", "tt", "yt", "x"];

const DATA_DIR = process.env.DATA_DIR || "./data";
mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(join(DATA_DIR, "hq.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");

// Kolejne migracje dopisujemy na końcu listy. Nigdy nie zmieniamy już wdrożonych.
const MIGRATIONS = [
  `
  -- Jeden wiersz na serwis i dzień (czas Europe/Warsaw).
  -- followers: stan na koniec dnia (ostatni odczyt kolektora).
  -- views/likes/comments/shares: suma z danego dnia.
  CREATE TABLE daily_stats (
    platform  TEXT NOT NULL,
    day       TEXT NOT NULL,            -- YYYY-MM-DD
    followers INTEGER,
    views     INTEGER NOT NULL DEFAULT 0,
    likes     INTEGER NOT NULL DEFAULT 0,
    comments  INTEGER NOT NULL DEFAULT 0,
    shares    INTEGER,                  -- NULL = serwis nie podaje
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (platform, day)
  );

  -- Surowe odczyty kolektorów (co 6 h): pełna historia, z której liczymy daily_stats.
  CREATE TABLE raw_snapshots (
    platform TEXT NOT NULL,
    ts       INTEGER NOT NULL,          -- ms od epoki
    payload  TEXT NOT NULL,             -- JSON tak, jak zwrócił kolektor
    PRIMARY KEY (platform, ts)
  );

  CREATE TABLE posts (
    id           TEXT PRIMARY KEY,      -- "<platform>:<id w serwisie>"
    platform     TEXT NOT NULL,
    title        TEXT NOT NULL,
    published_at INTEGER NOT NULL,
    url          TEXT,
    views        INTEGER NOT NULL DEFAULT 0,
    likes        INTEGER NOT NULL DEFAULT 0,
    comments     INTEGER NOT NULL DEFAULT 0,
    shares       INTEGER,
    updated_at   INTEGER NOT NULL
  );
  CREATE INDEX posts_published ON posts (published_at);

  CREATE TABLE activity (
    id         TEXT PRIMARY KEY,        -- "<platform>:<id w serwisie>"
    platform   TEXT NOT NULL,
    type       TEXT NOT NULL CHECK (type IN ('comment','mention','reply')),
    author     TEXT NOT NULL,
    text       TEXT NOT NULL,
    post_title TEXT,
    ts         INTEGER NOT NULL,
    url        TEXT,
    status     TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','seen')),
    draft      TEXT                     -- szkic odpowiedzi od agenta (nigdy nie publikowany automatycznie)
  );
  CREATE INDEX activity_ts ON activity (ts);

  CREATE TABLE collector_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    platform    TEXT NOT NULL,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    ok          INTEGER,
    message     TEXT
  );

  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  `,
  `
  -- Kolejka publikacji: jeden wiersz na wpis (folder w repo kolejki) i serwis.
  CREATE TABLE publish_jobs (
    entry       TEXT NOT NULL,           -- nazwa folderu, np. 2026-12-22-freeze
    platform    TEXT NOT NULL,
    due_at      INTEGER NOT NULL,        -- ms od epoki
    title       TEXT,
    text        TEXT NOT NULL,
    media       TEXT NOT NULL,           -- JSON: [{name, sha, size, token}]
    hash        TEXT NOT NULL,           -- zmiana treści cofa zatwierdzenie
    status      TEXT NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft','approved','sending','submitted','published','error','check','missed')),
    external_id TEXT,
    url         TEXT,
    error       TEXT,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (entry, platform)
  );
  CREATE INDEX publish_due ON publish_jobs (status, due_at);
  `,
];

export function migrate() {
  const v = db.prepare("PRAGMA user_version").get().user_version;
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
}

export function getMeta(key) {
  return db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
}
export function setMeta(key, value) {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

// Dzień w strefie Europe/Warsaw, YYYY-MM-DD.
export function warsawDay(ts = Date.now()) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Warsaw" }).format(new Date(ts));
}

// Północ (początek dnia) w strefie Europe/Warsaw dla danej chwili, jako ms od epoki.
export function warsawDayStart(ts = Date.now()) {
  const day = warsawDay(ts);
  const probe = Date.parse(day + "T12:00:00Z");
  const off = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Warsaw", timeZoneName: "longOffset" })
    .formatToParts(new Date(probe)).find(p => p.type === "timeZoneName").value; // np. "GMT+01:00"
  const m = off.match(/GMT([+-])(\d{2}):(\d{2})/);
  const mins = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
  return Date.parse(day + "T00:00:00Z") - mins * 60000;
}
