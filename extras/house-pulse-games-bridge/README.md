# House Pulse games bridge

A small sidecar that feeds PhoneBox's **Games** widget with the parts the House Dashboard agent already had:

- **FPS, 1% low and 0.1% low** from **Intel PresentMon** on Windows (no separate PhoneBox Games Tab collector) or
  from **MangoHud** CSV logs on Linux;
- **manual game rules** (`games.json`: process, aliases, optional custom image icon) next to the built-in Steam
  detection;
- **game icon** read from the rule's PNG/JPEG/WebP file or extracted from the game's `.exe`;
- **session time and play-time history** (`gamestats`: today, week, total, per-game sessions).

It pushes only the values `game` and `gamestats` to the local PhoneBox agent (`/api/push/game`,
`/api/push/gamestats`) and never serves a UI, injects into games or sends data anywhere else.

PhoneBox's own game detection (Steam, other launchers, shortcuts) still runs inside the agent; this bridge is for
the live FPS source and the simple manual rules. Add a **Games** widget to an enabled page and keep its **FPS source**
on the default **PhoneBox Games Tab collector (push)**.

## Requirements

- Windows 10/11 or Linux;
- Node.js 20 or newer (no `npm install` needed);
- PhoneBox agent running (default local API `http://127.0.0.1:8765`);
- **Windows:** install [Intel PresentMon](https://github.com/GameTechDev/PresentMon/releases) (CLI) and put
  `PresentMon.exe` in `PATH`, next to this folder, or set `presentMonPath`. PresentMon uses ETW, so the bridge may need
  to run as administrator for frame events.
- **Linux:** enable MangoHud logging to a folder (`output_folder=...` in `MangoHud.conf`), default
  `~/.local/share/MangoHud`, or set `mangoHudDir`.

Without an FPS source everything else still works; the widget shows `—` for FPS.

## Setup

```powershell
cd extras/house-pulse-games-bridge
Copy-Item config.example.json config.json
Copy-Item games.example.json games.json
node index.js
```

On Linux:

```sh
cd extras/house-pulse-games-bridge
cp config.example.json config.json
cp games.example.json games.json
node index.js
```

Edit `games.json` for non-Steam games:

```json
[
  { "name": "My Game", "process": "game.exe", "aliases": ["game-old.exe"] },
  { "name": "Game with own icon", "process": "game.exe", "icon": "icons\\game.png" }
]
```

`icon` is a PNG, JPEG or WebP file up to 85 KiB, relative to this folder. If it is missing or unreadable, the icon is
extracted from the executable as usual.

## Configuration

`config.json` (environment variables override it):

| Field | Env | Default | Meaning |
|---|---|---|---|
| `phoneboxUrl` | `PHONEBOX_URL` | `http://127.0.0.1:8765` | PhoneBox agent local API |
| `webhookKey` | `PHONEBOX_WEBHOOK_KEY` | empty | Only when pushing to another computer's Wi-Fi port (`https://pc:8766`, webhook key from Settings › Webhooks) |
| `pollIntervalMs` | `POLL_INTERVAL_MS` | `2000` | Game detection polling (minimum 1000) |
| `presentMonPath` | `PRESENTMON_PATH` | empty | Path to `PresentMon.exe` |
| `mangoHudDir` | `MANGOHUD_LOG_DIR` | `~/.local/share/MangoHud` | MangoHud CSV folder |
| `gamesFile` | `GAMES_FILE` | `games.json` | Manual rules |
| `statsFile` | `STATS_FILE` | `stats.json` | Play-time history kept between restarts |

## Start at login

- **Windows:** Task Scheduler → *At log on* → `node.exe`, arguments `index.js`, *Start in* this folder (run with
  highest privileges if PresentMon needs it).
- **Linux:** a `systemd --user` unit with `ExecStart=/usr/bin/node /path/to/index.js` and
  `WorkingDirectory=/path/to/extras/house-pulse-games-bridge`.

## Test

```sh
node --test
```

The tests cover the pushed payload schema expected by `android/app/src/main/assets/www/widgets/games.js`, session
history and the start/stop pushes.

## Why a sidecar instead of a new widget

The Games widget already reads `game` and `gamestats` from the push API and renders FPS, lows, chart, cover, session
timer, today/week/total play time and the PC hardware column. Keeping the bridge as a separate Node process means the
House Dashboard FPS code can be used as-is while the PhoneBox agent stays unmodified; it can later be folded into the
agent as a monitor if wanted.
