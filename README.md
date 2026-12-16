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
src/runner.js            uruchamianie kolektorów + zapis do bazy
src/collect.js           ręczne uruchomienie (npm run collect)
src/collectors/*.js      kolektory serwisów (youtube.js gotowy)
test/                    testy (npm test)
Dockerfile               obraz dla Coolify
```

## Publikacja (kolejka i kalendarz), `/queue`

Wpisy leżą w **prywatnym** repo (to repo jest publiczne, więc nie trzymamy w nim treści ani mediów):

```
queue/2026-12-22-nazwa/post.json
queue/2026-12-22-nazwa/klip.mp4
```

```json
{ "date": "2026-12-22", "time": "18:00", "media": ["klip.mp4"],
  "targets": { "ig": {"text": "..."}, "tt": {"text": "..."},
               "yt": {"title": "...", "text": "..."}, "x": {"text": "..."} } }
```

HQ czyta repo co 10 min (albo przyciskiem). Nic nie wychodzi bez „Zatwierdź”; zmiana treści cofa zatwierdzenie.
IG, TikTok i YouTube idą przez Buffer (10 min przed terminem), X bezpośrednio. Wpis spóźniony o ponad 3 h nie wychodzi sam,
a niepewny wynik („sprawdź profil”) nie jest ponawiany automatycznie. Publikowanie wymaga `HQ_USER` i `HQ_PASSWORD`.

| Zmienna | Opis |
|---|---|
| `QUEUE_REPO` | prywatne repo kolejki, np. `dawjaz/portres-social` (`QUEUE_BRANCH`, domyślnie `main`) |
| `QUEUE_TOKEN` | GitHub fine-grained token tylko do tego repo, Contents: Read-only |
| `BUFFER_API_KEY` | klucz API Buffera (kanały: Instagram, TikTok, YouTube) |
| `X_*` | jak dla kolektora; Access Token musi mieć „Read and write” |
| `NTFY_TOPIC` | powiadomienia na telefon przez aplikację ntfy (długa, losowa nazwa tematu) |
| `PUBLIC_URL` | domyślnie `https://hq.portresgame.com`; stąd Buffer pobiera media (`/m/<losowy token>/...`) |
| `QUEUE_DIR` | tylko lokalnie: katalog zamiast repo |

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
| `DEMO_DATA` | (puste) | `1` = dane przykładowe, odświeżane raz na dobę; kolektory wyłączone. Po usunięciu zmiennej dane przykładowe są kasowane przy starcie |
| `COLLECT_EVERY_HOURS` | `6` | co ile godzin serwer uruchamia kolektory (pierwszy raz 20 s po starcie); `0` = wyłączone |
| `YT_API_KEY` | | klucz YouTube Data API v3 (ograniczony do tego API i IP serwera) |
| `YT_HANDLE` lub `YT_CHANNEL_ID` | | kanał, np. `@portresgame` albo `UC...` |
| `YT_MAX_VIDEOS` | `200` | ile ostatnich filmów odczytywać |
| `IG_ACCESS_TOKEN` | | token Instagrama z panelu Meta (Generate token); HQ sam go przedłuża |
| `IG_REFRESH_DAYS` | `3` | co ile dni odświeżać token |
| `IG_MAX_MEDIA` / `IG_INSIGHTS_MEDIA` / `IG_COMMENTS_MEDIA` | `50` / `25` / `10` | ile postów czytać / dla ilu pobierać wyświetlenia / spod ilu czytać komentarze |
| `TT_CLIENT_KEY` / `TT_CLIENT_SECRET` | | klucze aplikacji (sandboxa) z TikTok for Developers |
| `TT_REDIRECT_URI` | `https://hq.portresgame.com/connect/tiktok/callback` | adres powrotu z logowania TikTok (musi być wpisany w Login Kit) |
| `TT_MAX_VIDEOS` | `100` | ile ostatnich filmów odczytywać |
| `TT_ALLOW_ACCOUNT_CHANGE` | | `1` pozwala podłączyć inne konto TikTok niż wcześniej |
| `X_API_KEY` / `X_API_SECRET` | | Consumer Keys aplikacji z console.x.com |
| `X_ACCESS_TOKEN` / `X_ACCESS_SECRET` | | Access Token i Secret konta portresgame (właściciela aplikacji) |
| `X_MAX_POSTS` | `50` | ile ostatnich postów odczytywać (5–100) |
| `X_MENTIONS` | `1` | `0` wyłącza pobieranie wzmianek |
| `HQ_USER`, `HQ_PASSWORD` | (puste) | logowanie formularzem (`/login`), sesja w ciasteczku; bez nich HQ jest otwarte. Zmiana hasła wylogowuje wszystkie urządzenia |
| `HQ_SESSION_DAYS` | `90` | jak długo urządzenie pozostaje zalogowane |
| tokeny pozostałych serwisów | | Instagram, X, TikTok: kolejne kroki Etapu 3 (tylko w Coolify, nigdy w repo) |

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
7. Environment Variables: `DEMO_DATA=1`, `HQ_USER=...`, `HQ_PASSWORD=...` (długie hasło; zapisz je w menedżerze haseł).
8. Deploy. Test: `https://hq.portresgame.com/healthz` → `ok`, potem strona główna (przekieruje na `/login`).

Bez Cloudflare Access (decyzja 28.11): HQ chroni własne logowanie (limit 10 nieudanych prób na 15 min z jednego IP).

## Kolektory

Serwer sam uruchamia skonfigurowane kolektory (20 s po starcie, potem co `COLLECT_EVERY_HOURS`). Ręcznie: Coolify → aplikacja → Terminal → `npm run collect`.
Status i błędy: `/api/meta` oraz nagłówek HQ („Synchronizacja: …”, na czerwono przy błędzie).

### YouTube
1. Google Cloud → projekt → włącz **YouTube Data API v3** → Credentials → **API key**; ogranicz klucz do tego API i do IP serwera `77.216.141.115`.
2. Coolify → zmienne: `YT_API_KEY`, `YT_HANDLE=@portresgame`; **usuń `DEMO_DATA`** → Redeploy.
3. Ograniczenia klucza (bez OAuth): liczba subskrybentów zaokrąglana przez YouTube do 3 cyfr znaczących; wyświetlenia dnia = przyrost łącznych wyświetleń kanału od północy; brak udostępnień. Historia zaczyna się od pierwszego odczytu (YouTube nie oddaje wstecznej historii subskrybentów).

### Instagram
1. Konto Instagram profesjonalne (Twórca lub Firma).
2. developers.facebook.com (logowanie własnym kontem Facebook) → Create app → use case **Manage messaging & content on Instagram** → Customize → **API setup with Unified login** (aplikacja musi należeć do business portfolio).
3. *Configure your app*: Create new configuration → Use this configuration (z uprawnieniami do komentarzy i insights), redirect URL `https://hq.portresgame.com/` → Save.
4. *Generate access tokens*: zaproś konto portresgame jako Instagram Tester, zaakceptuj na instagram.com (Ustawienia → Aplikacje i witryny → Zaproszenia testerów) → **Generate token** (pokazuje się raz). Webhooks i App Review niepotrzebne.
5. Coolify → `IG_ACCESS_TOKEN` → Redeploy.
6. Kolektor rozpoznaje token sam: `EAA…` = Unified (graph.facebook.com, konto z `/me/assigned_instagram_accounts` albo `IG_USER_ID`), `IG…` = starszy Instagram Login (graph.instagram.com, token 60 dni odświeżany automatycznie co `IG_REFRESH_DAYS`). `IG_API=facebook|instagram` wymusza tryb.
7. Dane: obserwujący, posty (polubienia, komentarze, wyświetlenia i udostępnienia z insights), komentarze w Aktywności, wyświetlenia konta od północy. Część metryk Meta ukrywa przy małej liczbie obserwujących.

### TikTok
1. developers.tiktok.com → **Manage apps → Connect an app**, platforma Web, adres `https://hq.portresgame.com`.
2. Włącz **Sandbox** (bez App Review). Dodaj produkty **Login Kit** (Redirect URI: `https://hq.portresgame.com/connect/tiktok/callback`) i **Display API**; zakresy `user.info.basic`, `user.info.profile`, `user.info.stats`, `video.list`. **Apply changes**.
3. Sandbox → **Target users → Add account** → konto portresgame.
4. Skopiuj **Client key** i **Client secret** sandboxa → Coolify `TT_CLIENT_KEY`, `TT_CLIENT_SECRET` → Redeploy.
5. W HQ kliknij **Połącz TikTok** w nagłówku (albo wejdź na `/connect/tiktok`), zaloguj się jako portresgame i zatwierdź. Tokeny trafiają do bazy; access token (24 h) odświeża się sam, połączenie trzeba odnowić raz na rok (HQ ostrzeże 14 dni wcześniej). Inne konto niż wcześniej jest odrzucane.
6. Dane: obserwujący, filmy (wyświetlenia, polubienia, komentarze, udostępnienia), przyrosty dnia z sum filmów. Komentarzy Display API nie udostępnia.

### X
1. console.x.com → zaloguj się **kontem portresgame** (właściciel aplikacji = konto, którego dane czytamy; tylko wtedy odczyty liczą się jako tanie „Owned Reads”, 0,001 USD za zasób).
2. Utwórz aplikację → **Keys and tokens**: skopiuj **API Key i Secret** (Consumer Keys) oraz wygeneruj **Access Token i Secret**. Uprawnienie aplikacji „Read” wystarcza.
3. Billing: kup kredyty i ustaw **limit wydatków** na cykl (np. 5 USD). Przy 50 postach i kilku wzmiankach koszt to ok. 0,03–0,10 USD dziennie (zasoby deduplikowane w dobie UTC).
4. Coolify → `X_API_KEY`, `X_API_SECRET`, `X_ACCESS_TOKEN`, `X_ACCESS_SECRET` → Redeploy.
5. Dane: obserwujący, posty (wyświetlenia, polubienia, odpowiedzi, reposty+cytaty), wzmianki i odpowiedzi w Aktywności (tylko nowe, od ostatniego odczytu). Uwierzytelnienie OAuth 1.0a, bez logowania w przeglądarce.

## Etapy

Plan: `claude/portres-social-dashboard.md` w projekcie „Aplikacje - prywatne”.

1. Prototyp UI ✔
2. Szkielet aplikacji + wdrożenie na `hq` ← teraz
3. Kolektory: YouTube, Instagram, potem X, na końcu TikTok
4. Strumień aktywności
5. Kolejka i kalendarz (`social/queue/` w repo gry)
6. Boty publikujące
7. Raport tygodniowy
