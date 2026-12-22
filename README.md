# AI Quota Deck

A frameless Windows tray dashboard for monitoring **Antigravity**, **Claude Code**, **Codex**, **Gemini**, **Grok**, and **Grok Bot** subscription quotas in real time.

> **Upstream Attribution:** This repository is a customized fork based on the open-source MIT project [**JoshuaWang2211/ai-quota-deck**](https://github.com/JoshuaWang2211/ai-quota-deck).

---

## Screenshots

### Dashboard — 3 Live Styles (`Rings` · `Cells` · `Matrix`)

| Kinetic Bento Rings | Liquid Energy Cells | Optical Matrix |
| :---: | :---: | :---: |
| <img src="./assets/screenshot.png" alt="AI Quota Deck Rings view" width="270"> | <img src="./assets/screenshot-cells.png" alt="AI Quota Deck Cells view" width="270"> | <img src="./assets/screenshot-matrix.png" alt="AI Quota Deck Matrix view" width="270"> |

### Floating Widget & Taskbar Strip

<p align="center">
  <img src="./assets/screenshot2.png" alt="AI Quota Deck Platinum Widget" width="300">
</p>

<p align="center">
  <img src="./assets/screenshot3.png" alt="AI Quota Deck Platinum Taskbar Strip" width="520">
</p>

---

## Highlights in This Fork (`v0.3.7 · Platinum`)

- **Antigravity Desktop App Support:** Reads live Gemini and Claude+GPT quotas via the official `agy usage --json` CLI (with silent windowless execution, 10-minute cooldown cache, and idle pause) in addition to Antigravity IDE.
- **Frameless Platinum Obsidian UI:** Custom dark title bar (`decorations: false`) with integrated drag region and native-style minimize/maximize/hide-to-tray controls—no mismatched OS chrome.
- **3 Live Visualization Styles:** Click the compact style cycler (`Rings` / `Cells` / `Matrix`) in the header to switch between Kinetic Bento Rings, Liquid Energy Cells, and 20-segment Optical Matrix bars.
- **2-Level Provider Grouping & Progressive Disclosure:** Quotas are cleanly grouped by App/Provider (`Antigravity`, `Codex`, `Gemini`, `Claude`, etc.) with status dots and hairline dividers; secondary metadata stays hidden until you click any card to open the detail drawer.
- **Magnetic Spring-Lattice Field:** Calm, GPU-light interactive particle lattice with cursor repulsion and soft click ripples.
- **Redesigned Widget & Strip:** Matching Platinum Obsidian floating widget (with micro progress beams) and 36px horizontal taskbar strip (with glowing status dots and Orbital-Q icon).
- **Custom Orbital-Q App Icon & Automated Windows CI:** Rebuilt multi-resolution `.ico`/PNG icon suite with automatic Windows Explorer icon cache refresh (`SHChangeNotify`) and GitHub Actions NSIS `.exe` builds on every push.

---

## Supported Providers

| Provider | Usage windows | Setup |
|---|---|---|
| **Antigravity** | Weekly and 5-hour limits for the Gemini pool and the Claude + GPT pool | Sign in to Antigravity App (`agy` CLI) or Antigravity IDE |
| **Claude** | 5-hour, weekly, and model-specific limits when available | Sign in to Claude Code |
| **Codex** | Monthly (Free) or weekly (Plus/Pro), depending on the account | Sign in to Codex Desktop |
| **Gemini** | 5-hour and weekly | [Browser Bridge setup](#advanced-gemini-and-grok) |
| **Grok** | Weekly and product breakdown; free query limits when applicable | Browser Bridge, or Grok Build fallback |
| **Grok Bot** | Independent weekly allowance | Sign in to the Grok Bot desktop app |

Providers that are not configured stay hidden. Each provider refreshes independently, so one failure or rate limit never blocks the others.

---

## Installation

**Requires Windows 10 or 11.**

1. Download the latest Windows NSIS installer from [GitHub Actions](https://github.com/xiaobao19/ai-quota-deck/actions) (or build locally with `cargo tauri build`).
2. Run the installer, then launch **AI Quota Deck**.
3. Clicking `×` minimizes the dashboard to the Windows system tray; left-click the tray icon to reopen it.

### Provider Quick Setup

- **Antigravity:** Sign in to **Google Antigravity App** (reads live quota via `agy usage --json` with a 10-minute cooldown cache) or keep **Antigravity IDE** open. Last readings remain visible as `cached` for up to 24 hours when offline.
- **Codex:** Sign in to Codex Desktop.
- **Claude:** Install Claude Code, run `claude` once to sign in. The CLI does not need to stay open.
- **Grok Bot:** Install the [Grok Bot desktop app](https://docs.x.ai/grok-bot/get-started) and sign in once.

---

## Widget and Strip Modes

Switch companion modes from the top bar of the dashboard or the system tray menu:

- **Widget:** Always-on-top Platinum Obsidian card with grouped providers, tabular percentages, and micro progress beams. Drag the header to reposition; click the lock icon to lock/unlock position.
- **Strip:** Compact 36px horizontal telemetry bar with glowing status indicators. Drag anywhere outside its buttons to place it freely, or click the pin button to keep it above the Windows taskbar without reserving work area.

Both views share the dashboard's live snapshot and make zero additional network requests.

---

## Advanced: Gemini and Grok

> Requires Chromium Developer mode, a manually loaded unpacked extension, and a signed-in Gemini or Grok tab.

Gemini and Grok usage is read from a browser tab through the bundled **AI Quota Deck Browser Bridge**.

1. Launch AI Quota Deck and click **Sources** in the header.
2. Open or copy the bridge folder path:
   ```text
   %LOCALAPPDATA%\ai-quota-deck\browser-bridge
   ```
3. Open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
4. Select the bridge folder and click the extension toolbar icon once to grant desktop bridge permission.
5. Keep a signed-in [Gemini](https://gemini.google.com) or [Grok](https://grok.com) tab open.

After upgrading AI Quota Deck, restart your browser so it reloads the updated bridge files.

---

## Privacy & Limitations

- **Zero telemetry:** Nothing is uploaded; all quota polling happens locally from your machine.
- **No refresh-token scraping:** Uses existing local client sessions or official CLI commands (`agy usage --json`, `claude update`).
- **Undocumented endpoints:** Because provider usage endpoints are internal, a single provider may temporarily fall back to `cached` if upstream formats change while other providers keep updating normally.

---

## Project & Credits

- Upstream project: [JoshuaWang2211/ai-quota-deck](https://github.com/JoshuaWang2211/ai-quota-deck) by Joshua Wang
- [Changelog](./docs/CHANGELOG.md) · [Architecture notes](./docs/ARCHITECTURE.md)
- Licensed under the [MIT License](./LICENSE).
