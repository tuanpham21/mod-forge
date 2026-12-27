# ModForge — Architecture & Interface Contract

> **Scope:** Local-first PC Mod Manager & Multi-Source Finder for Windows offline single-player libraries (Node.js 22+ ESM, zero external npm runtime dependencies, strictly bound to `127.0.0.1`).
> **Runtime Vault Root:** `D:\Games\_MOD_VAULT` (overrideable via `MODFORGE_VAULT_ROOT` env var for unit tests!).
> **Save Backup Root:** `D:\Games\_SAVES_BACKUP` (overrideable via `MODFORGE_SAVES_BACKUP_ROOT` env var for unit tests!).
> **Games Root:** `D:\Games` (overrideable via `MODFORGE_GAMES_ROOT` env var for unit tests!).

---

## 1. Shared Data Shapes

### `GameCatalogEntry` (`src/data/catalog.mjs`)
```js
{
  id: "uncharted-lot",                  // stable slug
  folder: "UNCHARTED - Legacy of Thieves Collection",
  displayName: "UNCHARTED: Legacy of Thieves Collection",
  group: "g9-32-9" | "cod-classic" | "cod-modern" | "aaa-16-9",
  playOrder: 1,                         // display sort order within group
  monitor: "Samsung Odyssey G91SD (32:9 QD-OLED HDR)",
  engine: "Naughty Dog Engine (DX12)",
  graphicsApi: "DX12" | "DX11" | "DX9",
  arch: "x64" | "x86",
  renderExeRel: "u4.exe",               // primary render exe relative to game folder
  additionalRenderExes: ["tll.exe"],
  hubLaunch: "u4.exe / tll.exe",
  nexusDomain: "unchartedlegacyofthievescollection", // null if none
  drsProfile: "UNCHARTED: Legacy of Thieves Collection",
  savePaths: [                          // template roots: {GAME}, {DOCS}, {LOCALAPPDATA}, {APPDATA}, {USERPROFILE}
    { id: "saved-games", path: "{USERPROFILE}\\Saved Games\\Uncharted Legacy of Thieves Collection" }
  ],
  notesVi: "Bản launch 1.0 (18/10/2022) — nên khóa FPS đều hoặc dùng tay cầm...",
  recipes: [ /* ModRecipe[] */ ]
}
```

### `ModRecipe` (`src/data/catalog.mjs`)
```js
{
  id: "uncharted-renodx-hdr",
  gameId: "uncharted-lot",
  name: "RenoDX HDR + ReShade 6.9.1 (Full Add-on)",
  tier: "tier1" | "tier2" | "skip",
  category: "hdr" | "ultrawide" | "upscaler" | "qol" | "gameplay" | "config" | "tool",
  summaryVi: "Sửa gamma 2.2 → PQ cho màn QD-OLED G91SD, giữ đen sâu không bạc màu.",
  caveatVi: "Chỉ bật HDR gốc trong game, tắt Windows Auto HDR.",
  source: {
    type: "github-release" | "direct-url" | "nexus-free" | "config-tweak" | "external-tool",
    repo: "mqhaji/renodx",              // for github-release
    tag: "snapshot",                    // or "latest"
    assetPattern: "renodx-unchartedlotc\\.addon64$", // regex string
    directUrl: "https://reshade.me/downloads/ReShade_Setup_6.9.1_Addon.exe",
    companionDownloads: [               // optional extra files (e.g. ReShade alongside RenoDX addon!)
      { label: "ReShade 6.9.1 Addon", type: "direct-url", directUrl: "https://reshade.me/downloads/ReShade_Setup_6.9.1_Addon.exe", extractFile: "ReShade64.dll", renameTo: "dxgi.dll" }
    ],
    nexusDomain: "callistoprotocol",    // for nexus-free
    nexusModId: 34,
    homepageUrl: "https://github.com/clshortfuse/renodx/wiki/Mods",
  },
  install: {
    kind: "reshade-addon" | "proxy-dll" | "archive-extract" | "pak-mod" | "file-replace" | "config-tweak" | "external-tool",
    targetSubdir: "",                   // relative to game dir (e.g. "TheCallistoProtocol\\Binaries\\Win64")
    proxySlot: "dxgi.dll" | "d3d12.dll" | "d3d9.dll" | "dwmapi.dll" | "version.dll" | "dsound.dll" | null,
    requiredArch: "x64" | "x86" | "any",
    requiredApi: "DX12" | "DX11" | "DX9" | "any",
    allowedOnKernelDriver: true | false, // false if blocked on Randgrid.sys / brynhildr.sys titles
    excludeFiles: [],                   // optional filenames not to overwrite
    configEdits: [],                    // for config-tweak recipes: [{ fileRel, key, value, format }]
    expectedFilesHint: []               // e.g. ["*.addon64"] or ["dxgi.dll"] for inbox matching
  },
  skipReasonVi: null                    // populated when tier === "skip"
}
```

---

## 2. Frozen Module Exports

### Track A — `src/core/scanner.mjs`
- `export async function scanGame(catalogEntry, options = {})` → returns `LiveGameScan`:
  ```js
  {
    gameId, exists, path, scannedAtUtc,
    executables: [{ relPath, sizeBytes, mtimeUtc, arch, peTimestampUtc }],
    upscalers: [{ relPath, sizeBytes }],
    proxyDlls: [{ relPath, name, sizeBytes, owner: "vanilla-or-launcher" | "modforge" }],
    kernelDrivers: [{ relPath, name, sizeBytes }],
    hasToc, hasTocBak, buildInfo,
    saveLocations: [{ id, resolvedPath, exists, fileCount }]
  }
  ```
- `export async function scanAllGames(catalog, options = {})` → `{ host, scannedAtUtc, diskFreeGb, gpus, drsProfiles, games: Record<string, LiveGameScan> }`
- `export function inspectPeFile(filePath)` → `{ valid, arch, peTimestampUtc, sizeBytes }` (pure Node binary PE header reader — fast, zero external process!).

### Track A — `src/core/slots.mjs`
- `export const MONITORED_SLOTS = ["dxgi.dll", "d3d12.dll", "d3d11.dll", "d3d9.dll", "dwmapi.dll", "version.dll", "dsound.dll", "winmm.dll", "bink2w64.dll", "dbghelp.dll"];`
- `export function computeSlotMap(catalogEntry, liveScan, installedManifest)` → array of slot records:
  `[{ slot, status: "free" | "occupied-vanilla" | "occupied-mod", ownerName, relPath, sizeBytes, locked: boolean, noteVi }]`
- `export function evaluateRecipeCompatibility(catalogEntry, recipe, liveScan, installedManifest)` →
  ```js
  {
    verdict: "ALLOW" | "WARN" | "BLOCK",
    reasonsVi: string[],
    slotConflict: null | { slot, currentOwner }
  }
  ```
  Must enforce:
  1. `tier === "skip"` → `BLOCK` with `recipe.skipReasonVi`.
  2. Occupied vanilla/launcher proxy slot (e.g., Wukong `version.dll`, MW2019 `d3d12.dll`) → `BLOCK`.
  3. Occupied by another installed mod in the same slot (unless explicitly chainable, e.g., ReShade `.addon64` into an existing ModForge ReShade `dxgi.dll`!) → `BLOCK` with clear guidance.
  4. Architecture mismatch (`x64` recipe on `x86` game exe like MW3/BO1/BO2) → `BLOCK`.
  5. `allowedOnKernelDriver === false` when `liveScan.kernelDrivers.length > 0` (`Randgrid.sys`/`brynhildr.sys`) → `BLOCK`.
  6. Unverified / experimental notes → `WARN` (still installable with user confirmation).

### Track A — `src/core/providers.mjs`
- `export async function resolveGithubReleaseAsset({ repo, tag = "latest", assetPattern })` →
  `{ ok, repo, tagName, publishedAt, assetName, downloadUrl, sizeBytes, htmlUrl, digest }`
- `export async function searchGithubMods(query, gameEntry)` → normalized `SearchResultItem[]`
- `export async function searchNexusMods(query, gameEntry, { apiKey } = {})` → queries `https://api.nexusmods.com/v2/graphql` (public GraphQL search + optional `apikey` header for v1 file info), returns normalized `SearchResultItem[]`:
  ```js
  {
    source: "github" | "nexus" | "curated",
    externalId, name, author, summary, version, updatedAt,
    endorsements, downloads, pageUrl,
    downloadMode: "ghd-direct" | "nexus-free-browser",
    directUrl: string | null,
    compatibilityHint: "OK" | "OLDER_THAN_EXE" | "CHECK_MANUALLY",
    compatibilityNoteVi: string
  }
  ```
- `export async function getNexusModFiles(nexusDomain, modId, { apiKey } = {})` → `{ ok, modUrl, filesUrl, files: [...] }`
- `export async function searchAllProviders({ query, gameEntry, liveScan, apiKey })` → merges Curated + Nexus GraphQL + GitHub Releases, annotating `OLDER_THAN_EXE` when `updatedAt < primaryExe.peTimestampUtc`.

### Track B — `src/core/security.mjs`
- `export async function sha256File(filePath)` → 64-char lowercase hex string.
- `export async function inspectBinarySafety(filePath)` →
  `{ filePath, ext, sizeBytes, sha256, pe: { valid, arch, peTimestampUtc }, authenticode: { status, signerSubject, isSigned }, riskLevel: "low" | "medium" | "high", warningsVi: string[] }`
- `export function assertSafeRelativePath(baseDir, relPath)` → resolves and throws if path escapes `baseDir`, uses `..`, drive letters, or symlinks/junctions.

### Track B — `src/core/ghd.mjs`
- `export async function getGhdStatus()` → `{ available, binPath, daemonRunning }`
- `export async function downloadViaGhd({ url, outDir, fileName, timeoutMs = 120000 })` → uses `ghd.exe add` → `ghd.exe wait`, returns `{ ok, filePath, sha256, sizeBytes, taskId }`.
- `export async function safeExtractArchive({ archivePath, destDir, onlyFiles = null })` → safely extracts `.zip` / self-extracting ReShade `.exe` / `.7z` via `7z` or `tar` (rejecting zip-slip / absolute paths / symlinks BEFORE writing to game dir!), returns `{ ok, extractedFiles: [{ relPath, fullPath, sizeBytes, sha256 }] }`.

### Track B — `src/core/vault.mjs`
- `export function getVaultPaths(overrides = {})` → `{ vaultRoot, savesBackupRoot, gamesRoot, rawDir, inboxDir, quarantineDir, settingsPath }`
- `export async function readSettings(overrides)` / `export async function saveSettings(patch, overrides)` (stores UI theme, optional Nexus API key locally in `_MOD_VAULT/settings.json` — never logged/printed in responses beyond `{ hasNexusApiKey: boolean }`).
- `export async function readGameManifest(gameId, overrides)` → `ModManifest | null`
- `export async function listSaveBackups(gameId, overrides)` → `[{ id, timestampUtc, totalFiles, totalBytes, path }]`
- `export async function backupGameSaves(catalogEntry, liveScan, overrides)` → copies all existing `savePaths` into `D:\Games\_SAVES_BACKUP\<gameId>\<UTC>\` + writes `snapshot.json` with per-file SHA-256!
- `export async function deployRecipe({ catalogEntry, recipe, liveScan, stagedFiles, overrides })` →
  1. Re-evaluates `evaluateRecipeCompatibility` (refuses on `BLOCK`!).
  2. Automatically creates a save backup first if none exists today.
  3. Preserves original files into `VANILLA_BACKUP\` (first-write-only — NEVER overwrites existing vanilla backup!).
  4. Copies/replaces staged files into game directory and computes post-write SHA-256.
  5. Writes updated `MOD_MANIFEST.json` (recording exact `added` & `replaced` files, `beforeSha256`, `afterSha256`, `ownerModId`, `proxySlot`, `installedAtUtc`).
  6. Returns `{ ok, txId, manifest, verifiedFiles }`.
- `export async function rollbackGame({ catalogEntry, modId = null, overrides })` →
  - If `modId` provided: removes/restores only files owned by that mod (verifying current SHA-256 matches `afterSha256` so user-edited files are never silently clobbered unless `force: true`).
  - If `modId === null`: restores entire game to byte-exact `VANILLA_BACKUP`, removes all added files and empty created dirs, verifies every restored SHA-256 matches `beforeSha256`, returns `{ ok, restoredCount, removedCount, skippedModified, elapsedMs, manifest }`.

### Track B — `src/core/inbox.mjs`
- `export async function listInboxFiles(overrides)` → scans `D:\Games\_MOD_VAULT\inbox\` AND `%USERPROFILE%\Downloads` (recent 7 days, `.zip`/`.7z`/`.rar`/`.pak`/`.addon64`/`.addon32`/`.dll`), returning `{ name, fullPath, source: "inbox" | "downloads", sizeBytes, mtimeUtc }`.
- `export async function ingestLocalArchive({ sourcePath, expectedModId, overrides })` → copies into quarantine, computes SHA-256, runs `inspectBinarySafety` on all binaries inside, stages into `_MOD_VAULT/raw/<sha256>/`, returns `{ ok, sha256, extractedFiles, safetyReport }`.

---

## 3. Frozen HTTP REST API (`src/server.mjs` -> `public/app.js`)

All responses are JSON (`{ ok: true, ... }` or `{ ok: false, error: "..." }`). Strictly `127.0.0.1`!

- `GET /api/health` → `{ ok, version, host, ghd, vaultRoot, gamesRoot, hasNexusApiKey, drsProfiles }`
- `GET /api/games` → `{ ok, scannedAtUtc, diskFreeGb, gpus, games: [{ catalog, scan, slots, manifest, saveBackups, recipeStatuses }] }`
- `POST /api/games/rescan` → forces fresh live scan of `D:\Games\*`, returns same payload as `GET /api/games`
- `GET /api/games/:gameId` → full detail for one game (`catalog, scan, slots, manifest, saveBackups, recipeStatuses`)
- `POST /api/games/:gameId/backup-saves` → runs `backupGameSaves`, returns `{ ok, snapshot }`
- `GET /api/search?gameId=<id>&q=<query>` → calls `searchAllProviders`, returns `{ ok, results }`
- `POST /api/mods/install-recipe` `{ gameId, recipeId, localArchivePath? }` →
  - If `source.type` is `github-release` or `direct-url`: resolves URL, downloads via `ghd`, verifies SHA-256 & PE safety, deploys transactionally via `vault.mjs`.
  - If `source.type` is `nexus-free` and `localArchivePath` provided: ingests archive via `inbox.mjs`, verifies safety, deploys transactionally.
  - If `source.type` is `nexus-free` and no `localArchivePath`: returns `{ ok: false, needsManualNexusDownload: true, filesUrl, messageVi }`.
  - If `source.type` is `config-tweak`: backs up config & applies safe key update.
- `POST /api/mods/rollback` `{ gameId, modId? }` → runs `rollbackGame`, returns `{ ok, restoredCount, removedCount, elapsedMs, manifest }`
- `GET /api/inbox` → returns `{ ok, files }` from `listInboxFiles`
- `POST /api/inbox/inspect` `{ filePath }` → runs `ingestLocalArchive` dry inspection (SHA-256 + PE/Authenticode + file list)
- `POST /api/system/open-url` `{ url }` → opens trusted `https://www.nexusmods.com/...` or `https://github.com/...` URL in user's default Windows browser (strict allowlist of `https://` hosts!)
- `POST /api/system/settings` `{ nexusApiKey?, theme? }` → saves local settings
- `POST /api/system/shutdown` → returns `{ ok: true }` then closes loopback server cleanly in 250ms.
