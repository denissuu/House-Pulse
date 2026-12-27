# House Pulse — fork plan (PhoneBox upstream)

Stare: **Varianta 2 aleasă** — fork `ersinkoc/phonebox` și build on top, păstrând stilul, interfețele și widgeturile
PhoneBox. Adăugăm peste el doar ce House Dashboard avea în plus.

- Fork: <https://github.com/denissuu/House-Pulse>
- Upstream: `git remote upstream` → <https://github.com/ersinkoc/phonebox>
- Branch de lucru: `house-pulse`
- Licență: MIT (păstrăm `LICENSE` și copyright-ul upstream)
- **Decizie:** păstrăm numele și limba PhoneBox (engleză); **nu** facem rebrand acum.
- **Decizie:** multi-PC simultan și portarea bridge-ului în agentul C# rămân pe TODO, nu se fac în această etapă.
- **Mediu:** .NET 10 SDK instalat; `PhoneBox.Agent` se construiește, testele `PanelFilesTests`/`BrowserPanelTests` trec.

## De ce

PhoneBox acoperă deja ~90% din „web app cu desktop client și pentru tablete”:

- **web app**: panelul rulează în browser (`/panel/`) cu pairing pe cod unic + QR, view-only, wake lock,
  manifest fullscreen / add-to-home-screen, layout upright 6×12 și landscape;
- **desktop client**: agentul .NET cu tray, settings local pe `127.0.0.1:8765`, Wi-Fi/TLS pe `:8766`, instalatoare
  Windows / `.deb` / `.rpm` / macOS;
- **tablete**: browser panel-ul e chiar calea recomandată pentru iPad/tabletă (app-ul Android nativ e landscape).

Ce lipseste din PhoneBox și vine din House Dashboard:

1. PresentMon / MangoHud FPS + 1% / 0.1% lows fără colector extern;
2. reguli manuale de jocuri + iconiță din executabil / fișier;
3. service worker / PWA offline pentru panel (PhoneBox are manifest, dar fără SW);
4. agregare multi-PC simultan (PhoneBox comută între PC-uri, nu le arată în același timp);
5. vedere statică ultra-ușoară pentru ESP32.

## Faze

### Faza 1 — fundație (în lucru)

- [x] Fork GitHub + remote `upstream` + branch `house-pulse`.
- [x] Roadmap în acest fișier.
- [x] **PWA service worker** în browser panel: `android/app/src/main/assets/www/sw.js`, înregistrat din
      `browser.js` doar în browser panel (nu în app Android/iOS, nu în demo/preview). Cache doar pentru shell-ul
      panelului; `/api/` și `/agent/` nu sunt niciodată cache-uite; navigarea e network-first cu fallback din cache.
- [x] **House Pulse games bridge** în `extras/house-pulse-games-bridge/`: sidecar Node care pushuiește `game` și
      `gamestats` în PhoneBox (PresentMon/MangoHud, reguli `games.json`, iconițe, sesiuni + istoric).
      Teste: `cd extras/house-pulse-games-bridge && node --test`.

### Faza 2 — tabletă + desktop polish

- [x] Manifest: `orientation: any`.
- [x] Tablet grid: PhoneBox are deja 12×6 pe telefon, rânduri extra pe tabletă (Settings › Display › More rows on a
      tablet) și layout upright 6×12 / 12×6; păstrat neschimbat (default off, ca la upstream).
- [x] Offline shell: service worker cache doar shell-ul panelului, navigare network-first cu fallback, `/api/` și
      `/agent/` excluse; panelul afișează starea „PC not connected” și se reconectează prin mecanismul existent.
- [ ] Verificare fizică pe iPad (browser panel, upright + landscape) și Android tabletă — necesită dispozitiv.
- [ ] Shell desktop opțional (Tauri peste `/panel/` sau instalare PWA) — **opțional/amânat**: agentul cu tray rămâne
      clientul desktop principal, iar PWA-ul se instalează din browser.

### Faza 3 — identitate

**Nu se face.** Păstrăm numele PhoneBox, interfața și engleza neschimbate. Nu redenumim namespace-ul C#, pachetul
Android (`net.oxog.phonebox`) sau căile din `%APPDATA%\PhoneBox` / `~/.config/PhoneBox`.

### Faza 4 — TODO (nu se face momentan)

- [ ] mutarea bridge-ului de jocuri în monitor C# al agentului;
- [ ] agregator **multi-PC simultan** (serviciu separat sau extensie a agentului);
- [ ] widget/vedere minimală pentru ESP32;
- [ ] alte diferențe din `House-Dashboard` (`wake.mp4` fallback, aliasuri, etc.).

## Strategia de merge cu upstream

- `main` urmărește upstream; `house-pulse` ține schimbările noastre, cât mai izolate:
  fișiere noi (`sw.js`, `extras/...`) și modificări mici în `browser.js` / `PanelFiles` unde e nevoie.
- Rebrand-ul de string-uri se face într-un commit separat, ca să se poată reaplica ușor la sync.
- După fiecare sync: `python tools/check-release.py` și `dotnet test agent/PhoneBox.Agent.Tests` (necesită .NET 10 SDK).
