// Dane przykładowe (DEMO_DATA=1). Te same co w prototypie UI.
// Generowane względem dzisiejszej daty i odświeżane raz na dobę,
// więc demo zawsze wygląda „na żywo”. Wyłączyć, gdy ruszą prawdziwe kolektory.
import { db, setMeta, getMeta, warsawDay } from "./db.js";

const DAY = 86400000, HOUR = 3600000, MIN = 60000;
const NDAYS = 90;

function rng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const URLS = {
  ig: "https://www.instagram.com/portresgame/",
  tt: "https://www.tiktok.com/@portresgame",
  yt: "https://www.youtube.com/@portresgame",
  x: "https://x.com/portresgame",
};
const PROFILE = {
  ig: { f0: 1060, every: 3, base: 180, postV: [700, 2600], likeR: 0.075, comR: 0.006, shrR: 0.012, folPerV: 0.006 },
  tt: { f0: 3150, every: 2, base: 420, postV: [1500, 9000], likeR: 0.09, comR: 0.004, shrR: 0.01, folPerV: 0.004 },
  yt: { f0: 470, every: 7, base: 90, postV: [600, 2400], likeR: 0.05, comR: 0.008, shrR: 0, folPerV: 0.007 },
  x: { f0: 285, every: 2, base: 140, postV: [250, 1400], likeR: 0.03, comR: 0.005, shrR: 0.006, folPerV: 0.003 },
};
const TITLES = {
  ig: ["Slow-mo smash 🎾", "New player: Lucía", "Desert arena reveal", "Golden point drama", "Bandeja tutorial", "Which court next? (poll)", "Behind the scenes: court art", "Win animation sneak peek", "Por tres! 🔥", "Team photo mode"],
  tt: ["When the lob lands on the line", "POV: you hit por tres", "Bug of the week 😅", "Rate this volley 1-10", "Desert arena speedrun", "Lucía vs Marco", "This smash broke our physics", "Padel players be like", "Wall rebound tutorial", "Career mode in 15 s"],
  yt: ["Career mode trailer", "Devlog #11: AI opponents", "Devlog #12: new arenas", "Gameplay: full match", "Devlog #13: online play", "How we animate padel", "Beta test highlights", "Patch notes v0.17"],
  x: ["Devlog thread: AI opponents", "Screenshot Saturday", "Beta sign-ups are open", "New arena sneak peek", "Poll: favorite shot?", "Patch v0.17 is out", "Thank you for 300 followers!", "Ask us anything about PorTres"],
};
const ACT_SRC = [
  ["ig", "comment", "padel.marta", 0.3, "This looks sooo good 😍 when can we play?", "Cuando sale? Quiero jugarlo ya 🙌"],
  ["x", "mention", "@indiegamedevs", 0.9, "Loving the art direction on @portresgame, padel deserves a proper game 🎾", "Thanks so much! Padel absolutely deserves it, and we're working hard on it 🎾"],
  ["yt", "comment", "Carlos Ruiz", 1.6, "¿Va a tener modo online? Juego pádel 3 veces por semana jaja", "¡Sí! El modo online está en camino, lo contamos en el próximo devlog 🙌"],
  ["ig", "comment", "javi_padelpro", 2.4, "La bandeja está muy bien animada 👏", "¡Gracias Javi! Nos costó bastante dejarla así 😅"],
  ["x", "reply", "@padel_news_es", 3.5, "¿Para qué plataformas sale?", "¡Hola! Saldrá en Android e iOS, la beta llega pronto 📱"],
  ["yt", "comment", "GamerAnna", 5, "The AI opponents look smart! Will there be difficulty levels?", "Yes! Three difficulty levels plus a career mode that adapts as you progress."],
  ["ig", "comment", "court_vibes", 7, "Desert arena 🔥🔥", "Glad you like it! More arenas are coming 🏜️"],
  ["x", "mention", "@mobilegamesdaily", 11, "Upcoming mobile sports games to watch: @portresgame, a padel game with real por tres shots", "Thank you for including us! 🙏"],
  ["ig", "comment", "lucia.lp", 15, "Is Lucía based on a real player?", "She's an original character, inspired by the amazing pros on the World Padel Tour 💪"],
  ["yt", "comment", "Mateo G", 22, "Necesito esto en mi vida", "¡Pronto, Mateo! Apúntate a la beta en portresgame.com 🎾"],
  ["x", "reply", "@retrodevtom", 28, "What engine are you using?", "We'll share more about our tech in an upcoming devlog thread, stay tuned!"],
  ["ig", "comment", "sofi_padel", 34, "Mi hijo no para de ver vuestros vídeos 😂", "¡Eso nos hace muy felices! Saludos a tu hijo 🙌"],
  ["yt", "comment", "PadelCoachUK", 46, "Nice wall physics. Do you plan a tutorial mode?", "Yes, a tutorial covering walls, bandeja and vibora is planned."],
  ["x", "mention", "@padelworldnews", 60, "Did you know there's an indie padel game in development? Meet @portresgame", "Hi! Thanks for spreading the word 🎾"],
  ["ig", "comment", "andres.mz", 70, "Golden point mode please 🙏", "It's already in! Golden point is one of the match options 😉"],
];

export function seedDemo(now = Date.now()) {
  const R = rng(20261128);
  const todayNoon = now - (now % DAY) + 12 * HOUR; // środek dnia UTC, wystarczy do wyznaczenia dat
  const dates = Array.from({ length: NDAYS }, (_, i) => todayNoon - (NDAYS - 1 - i) * DAY);
  const stats = [], posts = [];

  for (const key of Object.keys(PROFILE)) {
    const P = PROFILE[key];
    const v = new Array(NDAYS).fill(0), l = new Array(NDAYS).fill(0), c = new Array(NDAYS).fill(0), s = new Array(NDAYS).fill(0);
    let ti = 0;
    for (let i = 0; i < NDAYS; i++) {
      const growth = 0.75 + (i / NDAYS) * 0.6;
      const wk = [0.85, 1, 1, 1, 1.05, 1.15, 1.1][new Date(dates[i]).getUTCDay()];
      const base = P.base * growth * wk * (0.8 + R() * 0.4);
      v[i] += base; l[i] += base * P.likeR * 0.6; c[i] += base * P.comR * 0.3; s[i] += base * P.shrR * 0.3;
      if (i % P.every === (key === "yt" ? 3 : 0) || R() < 0.08) {
        const hit = R() < 0.12 ? 2.6 : 1;
        const views = Math.round((P.postV[0] + R() * (P.postV[1] - P.postV[0])) * growth * hit);
        const likes = Math.round(views * P.likeR * (0.8 + R() * 0.5));
        const comments = Math.round(views * P.comR * (0.6 + R() * 0.9));
        const shares = Math.round(views * P.shrR * (0.6 + R() * 0.9));
        const titles = TITLES[key], cyc = Math.floor(ti / titles.length);
        const title = titles[ti++ % titles.length] + (cyc ? " #" + (cyc + 1) : "");
        posts.push({ id: `${key}:demo-${i}`, platform: key, title, published_at: dates[i] - 3 * HOUR, url: URLS[key], views, likes, comments, shares: key === "yt" ? null : shares });
        [[0, 0.6], [1, 0.25], [2, 0.15]].forEach(([o, w]) => {
          if (i + o < NDAYS) { v[i + o] += views * w; l[i + o] += likes * w; c[i + o] += comments * w; s[i + o] += shares * w; }
        });
      }
    }
    let f = P.f0;
    for (let i = 0; i < NDAYS; i++) {
      f += Math.round(v[i] * P.folPerV * (0.7 + R() * 0.6) - R() * 1.5);
      stats.push({ platform: key, day: warsawDay(dates[i]), followers: f, views: Math.round(v[i]), likes: Math.round(l[i]), comments: Math.round(c[i]), shares: key === "yt" ? null : Math.round(s[i]) });
    }
  }

  const recent = k => posts.filter(p => p.platform === k).slice(-3);
  const activity = ACT_SRC.map(([platform, type, author, hoursAgo, text, draft], i) => {
    const ps = recent(platform);
    return {
      id: `${platform}:demo-a${i}`, platform, type, author, text, draft,
      ts: Math.round(now - hoursAgo * HOUR - i * 7 * MIN),
      post_title: type === "mention" ? null : ps[i % ps.length]?.title ?? null,
      url: URLS[platform], status: hoursAgo < 12 ? "new" : "seen",
    };
  });

  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM daily_stats; DELETE FROM posts; DELETE FROM activity; DELETE FROM collector_runs;");
    const st = db.prepare("INSERT INTO daily_stats (platform, day, followers, views, likes, comments, shares, updated_at) VALUES (?,?,?,?,?,?,?,?)");
    stats.forEach(r => st.run(r.platform, r.day, r.followers, r.views, r.likes, r.comments, r.shares, now));
    const sp = db.prepare("INSERT INTO posts (id, platform, title, published_at, url, views, likes, comments, shares, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
    posts.forEach(p => sp.run(p.id, p.platform, p.title, p.published_at, p.url, p.views, p.likes, p.comments, p.shares, now));
    const sa = db.prepare("INSERT INTO activity (id, platform, type, author, text, post_title, ts, url, status, draft) VALUES (?,?,?,?,?,?,?,?,?,?)");
    activity.forEach(a => sa.run(a.id, a.platform, a.type, a.author, a.text, a.post_title, a.ts, a.url, a.status, a.draft));
    const lastSync = now - (now % (6 * HOUR));
    const sr = db.prepare("INSERT INTO collector_runs (platform, started_at, finished_at, ok, message) VALUES (?,?,?,1,'demo')");
    Object.keys(PROFILE).forEach(k => sr.run(k, lastSync, lastSync + 20000));
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  setMeta("demo_day", warsawDay(now));
}

// Wywoływane przy każdym zapytaniu API w trybie demo: raz na dobę generuje dane od nowa.
export function ensureDemoFresh() {
  if (getMeta("demo_day") !== warsawDay()) seedDemo();
}

// Po wyłączeniu DEMO_DATA: usuń dane przykładowe, żeby nie mieszały się z prawdziwymi.
export function clearDemo() {
  if (!getMeta("demo_day")) return false;
  db.exec(`BEGIN;
    DELETE FROM daily_stats; DELETE FROM posts WHERE id LIKE '%:demo-%'; DELETE FROM activity WHERE id LIKE '%:demo-%';
    DELETE FROM collector_runs WHERE message = 'demo'; DELETE FROM meta WHERE key = 'demo_day';
    COMMIT;`);
  return true;
}
