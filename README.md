# PorTres HQ

Dashboard social mediów konta **portresgame** (Instagram, TikTok, YouTube, X): statystyki, aktywność, a później kalendarz i kolejka postów.
Adres docelowy: **https://hq.portresgame.com** (Contabo VPS + Coolify, ten sam serwer co `portresgame.com`).

- Bez zewnętrznych zależności: Node 24 (`node:http` + wbudowany `node:sqlite`).
- Front mobile-first w jednym pliku: `public/index.html`.
- Baza: `DATA_DIR/hq.db` (SQLite). **W Coolify `/data` musi być trwałym wolumenem.**

## Struktura

```
public/index.html        front (Przegląd, Statystyki, Aktywność)
src/server.js            serwer HTTP + API
src/db.js                baza, migracje
src/demo.js              dane przykładowe (DEMO_DATA=1)
src/collect.js           uruchamianie kolektorów (npm run collect)
src/collectors/*.js      kolektory serwisów (Etap 3)
Dockerfile               obraz dla Coolify
```

## API

| Metoda | Ścieżka | Co zwraca |
|---|---|---|
| GET | `/healthz` | `ok` (bez hasła, do healthchecku) |
| GET | `/api/meta` | tryb demo, ostatnia synchronizacja, błędy kolektorów |
| GET | `/api/stats?days=90` | dzienne statystyki: `platform, day, followers, views, likes, comments, shares` |
| GET | `/api/posts?days=90` | posty z metrykami |
| GET | `/api/activity?limit=200` | komentarze, wzmianki, odpowiedzi (+ szkic odpowiedzi) |
| POST | `/api/activity/:id/seen` | oznacz jako przeczytane |

## Zmienne środowiskowe

| Zmienna | Domyślnie | Opis |
|---|---|---|
| `PORT` | `3000` | port aplikacji |
| `DATA_DIR` | `/data` (w obrazie) | katalog bazy |
| `DEMO_DATA` | (puste) | `1` = dane przykładowe, odświeżane raz na dobę; kolektory wyłączone |
| `HQ_USER`, `HQ_PASSWORD` | (puste) | opcjonalne logowanie (Basic Auth), dopóki nie stoi Cloudflare Access |
| tokeny API serwisów | | dojdą w Etapie 3 (tylko w Coolify, nigdy w repo) |

## Lokalnie

```
npm run dev        # http://localhost:3000, dane przykładowe
```

## Wdrożenie w Coolify (pierwszy raz)

1. Cloudflare → DNS → rekord `hq`: na czas pierwszego wdrożenia **DNS only** (szara chmurka), po wydaniu certyfikatu z powrotem **Proxied**.
2. Coolify → projekt **PorTres** → production → **+ New** → Application:
   - repo publiczne: *Public Repository* `https://github.com/dawjaz/portres-hq`;
   - repo prywatne: *Private Repository (with GitHub App)*, najpierw podłącz GitHub App w Coolify (Sources) i daj jej dostęp do `portres-hq`.
3. Branch `main`, Build Pack **Dockerfile**, Base Directory `/`, Dockerfile Location `/Dockerfile`.
4. **Ports Exposes: `3000`** (sprawdź, domyślna wartość potrafi być inna).
5. Domains: `https://hq.portresgame.com`.
6. **Persistent Storage** → Add → Volume, Destination Path **`/data`**.
7. Environment Variables: `DEMO_DATA=1`, `HQ_USER=...`, `HQ_PASSWORD=...` (długie hasło; zostaje do czasu Cloudflare Access).
8. Deploy. Test: `https://hq.portresgame.com/healthz` → `ok`, potem strona główna (zapyta o login).

Kolektory (Etap 3): Coolify → aplikacja → **Scheduled Tasks** → `npm run collect`, co 6 h (`0 */6 * * *`).

## Etapy

Plan: `claude/portres-social-dashboard.md` w projekcie „Aplikacje - prywatne”.

1. Prototyp UI ✔
2. Szkielet aplikacji + wdrożenie na `hq` ← teraz
3. Kolektory: YouTube, Instagram, potem X, na końcu TikTok
4. Strumień aktywności
5. Kolejka i kalendarz (`social/queue/` w repo gry)
6. Boty publikujące
7. Raport tygodniowy
