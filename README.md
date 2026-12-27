# ModForge

A fast, zero-bloat, local-first **Windows 11 PC Game Mod Manager** built with a **Rust + Edge WebView2 native desktop shell** (`~700 KB`) and a **zero-npm-dependency Node.js ESM backend** strictly bound to `127.0.0.1`.

> Built for offline single-player PC modding: live multi-source browsing (Nexus Mods + GitHub), direct in-app downloads, smart engine-aware installation, hardware-aware 10-DLL slot collision protection, byte-verified 1-click rollback, and an optional pluggable LLM Service Adapter (Ollama, OpenAI-compatible, OpenAI, Anthropic, Gemini).

## Key Features

- **Native Windows 11 Desktop Shell (`ModForge.exe`):**
  - Compiled in Rust (`tao` + `wry` + Edge WebView2) with dynamic Windows 11 dark/light titlebar theming (`DwmSetWindowAttribute`), custom multi-resolution `.ico`, single-instance focus handoff, and a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so zero background Node processes remain after closing the window.
- **Full Live Mod Storefront (Zero API Key Required):**
  - Automatically loads all available Nexus Mods (GraphQL v2) + GitHub Releases for every game with 16:9 thumbnails, endorsement/download counts, keyword filter, sorting (`Endorsements`, `Downloads`, `Updated`, `Newest`), SFW default filter (`Hiện 18+` toggle), and pagination.
  - Compares each mod's update timestamp against your local primary executable's actual **PE header build date** to flag potentially outdated mods automatically.
- **Direct In-App Install & Smart Mod Installer:**
  - Lists public Nexus mod files directly inside ModForge; for **Nexus Free** accounts, opens an integrated WebView2 download window (persisting your Nexus login across sessions), automatically captures the downloaded archive into `_MOD_VAULT/inbox/`, closes the sub-window, and launches the Smart Installer preview.
  - Supports direct 1-click downloads via **Ghost Downloader (`ghd`)** for GitHub releases and Nexus Premium API keys.
  - Automatically routes archives by engine and file type: Unreal Engine `.pak`/`.utoc`/`.ucas` → `Content/Paks/~mods`, ReShade add-ons/presets/ASI/DLLs → render executable directory, Insomniac `.smpcmod`/`.suit` → Overstrike staging, standalone tools → `_MOD_VAULT/tools/`.
- **Hardware-Safe 10-DLL Slot Patchbay & Kernel Guard:**
  - Live scans `dxgi.dll`, `d3d12.dll`, `d3d11.dll`, `d3d9.dll`, `dwmapi.dll`, `version.dll`, `dsound.dll`, `winmm.dll`, `bink2w64.dll`, and `dbghelp.dll` plus kernel drivers (`Randgrid.sys`, `brynhildr.sys`, `hyperkd.sys`).
  - Hard-blocks overwriting locked vanilla/launcher DLLs, rejects `x86`/`x64` PE mismatches, verifies Authenticode signatures (`HashMismatch` hard-block), and blocks Zip-Slip / symlink / ADS extraction attacks.
- **Immutable Vanilla Backup & 1-Click Rollback:**
  - Preserves first-write vanilla files in `_MOD_VAULT/games/<gameId>/VANILLA_BACKUP/`, backs up saves to `_SAVES_BACKUP/`, tracks every installed byte via SHA-256 in `MOD_MANIFEST.json`, and rolls back individual mods or resets a game cleanly without clobbering user-modified files.
- **Pluggable LLM Service Adapter (`src/core/ai/adapter.mjs` — Optional, Off by Default):**
  - Self-contained, zero-dependency provider module cleanly separated from ModForge's domain prompts (`src/core/ai/mod-advisor.mjs`).
  - Supports **6 providers** out of the box via Settings dropdown: **`none` (default)**, **Ollama (Local)**, **OpenAI-compatible** (`llama.cpp`, LM Studio, vLLM, OpenRouter), **OpenAI**, **Anthropic Claude**, and **Google Gemini** (`x-goog-api-key` header auth, never query-string keys).
  - Grounded in your real local EXE build, 10 DLL slots, kernel drivers, and installed manifest (zero spoilers):
    1. **Mod Advisor:** recommends safe mod combos tailored to your exact build.
    2. **Mod Translator & Package/README Analyzer:** translates/summarizes mod descriptions and inspects extracted READMEs + file trees before you click Install.
    3. **Crash & Log Diagnoser:** reads the tail of recent `ReShade.log` / crash logs alongside your installed manifest to pinpoint conflicting mods.

## Requirements

- **Windows 10/11** with Microsoft Edge WebView2 Runtime (pre-installed on Windows 11)
- **Node.js 22+** (zero `npm install` needed — uses built-in Node ESM APIs)
- **Rust toolchain** (only needed if rebuilding `ModForge.exe` from `native/`)
- Optional: **7-Zip** (for `.7z`/`.rar` extraction; `.zip` also falls back to Windows `tar`), **Ghost Downloader (`ghd`)** for direct GitHub downloads, and an optional local or cloud LLM provider (Ollama, llama.cpp, OpenAI, Anthropic, or Gemini) for AI features.

## Quick Start

```powershell
# 1. Run automated test suite (64 tests, zero npm dependencies)
npm test

# 2. Build the native Windows 11 desktop shell (optional)
cd native
cargo build --release
Copy-Item target\release\ModForge.exe ..\ModForge.exe -Force
cd ..

# 3. Launch ModForge
.\ModForge.exe
# Or run web server directly:
npm start
```

### Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `MODFORGE_GAMES_ROOT` | `D:\Games` | Root folder containing installed PC games |
| `MODFORGE_VAULT_ROOT` | `D:\Games\_MOD_VAULT` | Vault for vanilla backups, manifests, inbox & `settings.json` |
| `MODFORGE_SAVES_BACKUP_ROOT` | `D:\Games\_SAVES_BACKUP` | Save snapshot backup directory |
| `MODFORGE_PORT` | `4190` | Loopback port when running `node src/server.mjs` directly (`ModForge.exe` uses ephemeral port `0`) |
| `MODFORGE_NODE` | auto-detected | Explicit path to `node.exe` for `ModForge.exe` |
| `MODFORGE_LLM_PROVIDER` / `MODFORGE_LLM_BASE_URL` / `MODFORGE_LLM_MODEL` / `MODFORGE_LLM_API_KEY` | `none` | Optional env fallback for the LLM Service Adapter when no provider is saved in `settings.json` |

## Security Model

- Strictly loopback-only (`127.0.0.1`), enforcing `Host`, `Origin`, `Sec-Fetch-Site`, and `Content-Type: application/json` CSRF guards on all mutating routes.
- Zero `innerHTML` / unsafe DOM sinks — all UI rendering uses `document.createElement` and `textContent`.
- External links restricted to an explicit allowlist of trusted modding domains; Nexus thumbnail URLs restricted to `staticdelivery.nexusmods.com` / `images.nexusmods.com`.
- LLM endpoints restricted to loopback `http://127.0.0.1` / `localhost` or public `https://` hosts (blocks `file://` and private LAN SSRF targets).

## License

MIT — see [LICENSE](LICENSE).
