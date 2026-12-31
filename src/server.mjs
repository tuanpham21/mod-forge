import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import { GAME_GROUPS, GAME_CATALOG, getCatalogById, getRecipeById } from "./data/catalog.mjs";
import { scanAllGames, scanGame } from "./core/scanner.mjs";
import { computeSlotMap, evaluateRecipeCompatibility } from "./core/slots.mjs";
import { resolveGithubReleaseAsset, searchAllProviders, browseGameMods, getNexusPublicModFiles, resolveNexusDownloadLink } from "./core/providers.mjs";
import { planCustomInstall } from "./core/smart-installer.mjs";
import {
  LLM_PROVIDERS,
  VALID_LLM_PROVIDERS,
  validateLlmBaseUrl,
  resolveLlmConfig,
  checkLlmStatus,
} from "./core/ai/adapter.mjs";
import {
  adviseMods,
  summarizeMod,
  extractReadmeExcerpts,
  analyzeModPackage,
  collectRecentGameLogs,
  diagnoseIssue,
} from "./core/ai/mod-advisor.mjs";
import { getGhdStatus, downloadViaGhd, safeExtractArchive } from "./core/ghd.mjs";
import { inspectBinarySafety } from "./core/security.mjs";
import { readStudioFleet, runStudioAction, resolveStudioImagePath, sanitizeError, StudioError } from "./core/studio.mjs";
import {
  getVaultPaths,
  readSettings,
  saveSettings,
  readGameManifest,
  listSaveBackups,
  backupGameSaves,
  deployRecipe,
  rollbackGame,
} from "./core/vault.mjs";
import { listInboxFiles, ingestLocalArchive } from "./core/inbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const ALLOWED_OPEN_HOSTS = new Set([
  "nexusmods.com",
  "www.nexusmods.com",
  "github.com",
  "reshade.me",
  "www.pcgamingwiki.com",
  "support.activision.com",
  "www.callofduty.com",
]);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function serveStatic(res, reqPath) {
  const cleanRel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
  const resolved = path.resolve(PUBLIC_DIR, cleanRel);
  if (!resolved.toLowerCase().startsWith(PUBLIC_DIR.toLowerCase() + path.sep) && resolved.toLowerCase() !== PUBLIC_DIR.toLowerCase()) {
    sendJson(res, 403, { ok: false, error: "Forbidden path" });
    return;
  }
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const buf = await fs.readFile(resolved);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": [".woff2", ".jpg", ".jpeg", ".png", ".webp", ".ico"].includes(ext) ? "public, max-age=86400" : "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(buf);
  } catch {
    sendJson(res, 404, { ok: false, error: "Not found" });
  }
}

function joinDestRel(targetSubdir, fileRel) {
  const cleanSub = (targetSubdir || "").replace(/^[\\/]+|[\\/]+$/g, "");
  const cleanFile = (fileRel || "").replace(/^[\\/]+/, "");
  return cleanSub ? path.join(cleanSub, cleanFile) : cleanFile;
}

function isArchiveFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".zip" || ext === ".7z" || ext === ".rar";
}

function normalizeExtractedRelPaths(extractedFiles, targetSubdir, renameMap = null) {
  const files = extractedFiles || [];
  if (!files.length) return [];
  const norm = (s) => s.replaceAll("\\", "/").replace(/^\/+/, "");
  let rels = files.map((f) => norm(f.relPath));

  // Strip a single common wrapper folder (e.g. "ModName_v1.0/dxgi.dll") when archive is wrapped
  const firstSegments = rels.map((r) => (r.includes("/") ? r.split("/")[0] : null));
  const commonWrapper = firstSegments[0] && firstSegments.every((s) => s === firstSegments[0]) ? firstSegments[0] : null;
  const normTarget = norm(targetSubdir || "");
  if (commonWrapper && (!normTarget || !normTarget.toLowerCase().startsWith(commonWrapper.toLowerCase()))) {
    rels = rels.map((r) => r.slice(commonWrapper.length + 1));
  }

  return files.map((ef, idx) => {
    let rel = rels[idx];
    // Avoid prefix doubling if archive already contains targetSubdir prefix
    if (normTarget && rel.toLowerCase().startsWith(`${normTarget.toLowerCase()}/`)) {
      rel = rel.slice(normTarget.length + 1);
    }
    if (renameMap) {
      const base = path.posix.basename(rel);
      const mapped = Object.entries(renameMap).find(([k]) => k.toLowerCase() === base.toLowerCase());
      if (mapped) {
        const dir = path.posix.dirname(rel);
        rel = dir === "." ? mapped[1] : `${dir}/${mapped[1]}`;
      }
    }
    return { srcPath: ef.fullPath, destRelPath: joinDestRel(targetSubdir, rel), role: "primary" };
  });
}

const SILENT_RESHADE_INI = `[GENERAL]
EffectSearchPaths=.\\
NoDebugInfo=1
NoEffectCache=0
NoReloadOnInit=1
PerformanceMode=1
PresetPath=.\\ReShadePreset.ini
SkipLoadingDisabledEffects=1
TextureSearchPaths=.\\

[INPUT]
ForceShortcutModifiers=1
InputProcessing=2
KeyOverlay=36,0,0,0

[OVERLAY]
AutoSavePreset=1
ClockFormat=0
ShowClock=0
ShowFPS=0
ShowFrameTime=0
ShowPresetName=0
ShowPresetTransitionMessage=0
ShowScreenshotMessage=0
TutorialProgress=4

[SCREENSHOT]
SaveOverlayShot=0
`;

function hasSharedReshadeAlready(manifest, proxySlot, targetSubdir = "") {
  if (!manifest?.installedMods || !proxySlot) return false;
  const expected = joinDestRel(targetSubdir, proxySlot).replaceAll("\\", "/").toLowerCase();
  return manifest.installedMods.some((m) =>
    (m.files || []).some((f) => (f.relPath || "").replaceAll("\\", "/").toLowerCase() === expected)
  );
}

function verifyLocalRequestGuard(req) {
  const host = String(req.headers.host || "").trim().toLowerCase();
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
    return { ok: false, status: 403, error: "Chỉ chấp nhận yêu cầu từ loopback 127.0.0.1/localhost." };
  }
  if (req.method === "POST") {
    const fetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (fetchSite && !["same-origin", "none"].includes(fetchSite)) {
      return { ok: false, status: 403, error: "Từ chối yêu cầu cross-site (CSRF guard)." };
    }
    const origin = String(req.headers.origin || "").trim().toLowerCase();
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
      return { ok: false, status: 403, error: "Từ chối Origin ngoài loopback." };
    }
    const len = Number(req.headers["content-length"] || 0);
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (len > 0 && !ct.includes("application/json")) {
      return { ok: false, status: 415, error: "Yêu cầu Content-Type: application/json." };
    }
  }
  return { ok: true };
}

export function createAppServer(options = {}) {
  const overrides = options.overrides || {};
  let cachedScan = null;
  let studioBusy = false;

  async function ensureScan(force = false) {
    if (!cachedScan || force) {
      cachedScan = await scanAllGames(GAME_CATALOG, {
        gamesRoot: overrides.gamesRoot,
        checkDrs: options.checkDrs !== false,
      });
    }
    return cachedScan;
  }

  async function hydrateGameRecord(catalogEntry, liveScan) {
    // Only the library view may fall back. Deploy and rollback still read the original manifest strictly.
    let manifest;
    try {
      manifest = await readGameManifest(catalogEntry.id, overrides);
    } catch (err) {
      manifest = {
        schema: 1, gameId: catalogEntry.id, installedMods: [], revision: 0, createdDirs: [],
        manifestError: sanitizeError(err.message),
      };
    }
    const saveBackups = await listSaveBackups(catalogEntry.id, overrides);
    const slots = computeSlotMap(catalogEntry, liveScan, manifest);
    const recipeStatuses = {};
    for (const recipe of catalogEntry.recipes) {
      recipeStatuses[recipe.id] = evaluateRecipeCompatibility(catalogEntry, recipe, liveScan, manifest);
    }
    return {
      catalog: catalogEntry,
      scan: liveScan,
      slots,
      manifest,
      saveBackups,
      recipeStatuses,
    };
  }

  async function buildGamesPayload(force = false) {
    const allScan = await ensureScan(force);
    const records = await Promise.all(
      GAME_CATALOG.map((entry) => hydrateGameRecord(entry, allScan.games[entry.id]))
    );
    return {
      ok: true,
      host: allScan.host,
      scannedAtUtc: allScan.scannedAtUtc,
      diskFreeGb: allScan.diskFreeGb,
      gpus: allScan.gpus,
      drsProfiles: allScan.drsProfiles,
      groups: GAME_GROUPS,
      games: records,
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = urlObj.pathname;
      const method = req.method || "GET";

      const guard = verifyLocalRequestGuard(req);
      if (!guard.ok) {
        sendJson(res, guard.status, { ok: false, error: guard.error });
        return;
      }

      if (!pathname.startsWith("/api/")) {
        if (method !== "GET" && method !== "HEAD") {
          sendJson(res, 405, { ok: false, error: "Method not allowed" });
          return;
        }
        await serveStatic(res, pathname);
        return;
      }

      if (method === "GET" && pathname === "/api/studio/fleet") {
        const data = await readStudioFleet(getVaultPaths(overrides));
        return sendJson(res, 200, { ok: true, ...data });
      }

      if (method === "POST" && pathname === "/api/studio/action") {
        // Also require JSON for chunked requests without Content-Length.
        if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
          throw new StudioError(415, "Yêu cầu Content-Type: application/json.");
        }
        const body = await readJsonBody(req, 8192).catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new StudioError(400, "Nội dung JSON không hợp lệ.");
        if (studioBusy) throw new StudioError(409, "PC Studio đang chạy. Vui lòng chờ.");
        const { action, gameId, layers, preset, dryRun } = body;
        studioBusy = true;
        try {
          const data = await runStudioAction({
            ...getVaultPaths(overrides), action, gameId, layers, preset, dryRun, execFileFn: options.studioExecFileFn,
          });
          if (!dryRun && ["apply", "revert", "verify"].includes(action)) cachedScan = null;
          if (data.ok === false) return sendJson(res, 422, data);
          return sendJson(res, 200, { ok: true, ...data });
        } finally {
          studioBusy = false;
        }
      }

      if (method === "GET" && pathname === "/api/studio/image") {
        const { vaultRoot } = getVaultPaths(overrides);
        const file = await resolveStudioImagePath({ vaultRoot, relPath: urlObj.searchParams.get("path") });
        const image = await fs.open(file, "r").catch(() => { throw new StudioError(404, "Không mở được ảnh so sánh."); });
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[path.extname(file).toLowerCase()],
          "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin",
          "Cache-Control": "no-store",
        });
        await pipeline(image.createReadStream(), res);
        return;
      }

      // ---- GET /api/health ----
      if (method === "GET" && pathname === "/api/health") {
        const [ghd, settings, allScan] = await Promise.all([
          getGhdStatus(),
          readSettings(overrides),
          ensureScan(false),
        ]);
        const llmCfg = resolveLlmConfig(settings);
        const llm = await checkLlmStatus(llmCfg);
        const vp = getVaultPaths(overrides);
        sendJson(res, 200, {
          ok: true,
          version: "2.4.0",
          host: allScan.host || os.hostname(),
          ghd,
          llm,
          llmProviders: LLM_PROVIDERS,
          vaultRoot: vp.vaultRoot,
          gamesRoot: vp.gamesRoot,
          savesBackupRoot: vp.savesBackupRoot,
          hasNexusApiKey: Boolean(settings?.nexusApiKey),
          hasLlmApiKey: Boolean(settings?.llmApiKey),
          llmProvider: llmCfg.provider,
          llmBaseUrl: llmCfg.baseUrl || "",
          llmModel: llmCfg.model || "",
          theme: settings?.theme || "dark",
          gpus: allScan.gpus || [],
          drsProfiles: allScan.drsProfiles || {},
        });
        return;
      }

      // ---- GET /api/games & POST /api/games/rescan ----
      if (method === "GET" && pathname === "/api/games") {
        sendJson(res, 200, await buildGamesPayload(false));
        return;
      }
      if (method === "POST" && pathname === "/api/games/rescan") {
        sendJson(res, 200, await buildGamesPayload(true));
        return;
      }

      // ---- GET /api/games/:gameId ----
      const gameMatch = pathname.match(/^\/api\/games\/([a-z0-9-]+)$/);
      if (method === "GET" && gameMatch) {
        const entry = getCatalogById(gameMatch[1]);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game trong danh mục." });
          return;
        }
        const liveScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        if (cachedScan?.games) cachedScan.games[entry.id] = liveScan;
        const record = await hydrateGameRecord(entry, liveScan);
        sendJson(res, 200, { ok: true, game: record });
        return;
      }

      // ---- GET /api/games/:gameId/browse ----
      const browseMatch = pathname.match(/^\/api\/games\/([a-z0-9-]+)\/browse$/);
      if (method === "GET" && browseMatch) {
        const entry = getCatalogById(browseMatch[1]);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game trong danh mục." });
          return;
        }
        const allScan = await ensureScan(false);
        const liveScan = allScan.games[entry.id];
        const data = await browseGameMods({
          gameEntry: entry,
          liveScan,
          query: (urlObj.searchParams.get("q") || "").trim(),
          sort: urlObj.searchParams.get("sort") || "endorsements",
          source: urlObj.searchParams.get("source") || "all",
          offset: Number(urlObj.searchParams.get("offset") || 0),
          count: Number(urlObj.searchParams.get("count") || 24),
          includeAdult: urlObj.searchParams.get("adult") === "1",
        });
        sendJson(res, 200, data);
        return;
      }

      // ---- POST /api/games/:gameId/open-folder ----
      const openFolderMatch = pathname.match(/^\/api\/games\/([a-z0-9-]+)\/open-folder$/);
      if (method === "POST" && openFolderMatch) {
        const entry = getCatalogById(openFolderMatch[1]);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game." });
          return;
        }
        const liveScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        if (!liveScan.exists) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy thư mục game trên ổ đĩa." });
          return;
        }
        execFile("explorer.exe", [liveScan.path], { windowsHide: false }, () => {});
        sendJson(res, 200, { ok: true, path: liveScan.path });
        return;
      }

      // ---- POST /api/games/:gameId/backup-saves ----
      const backupMatch = pathname.match(/^\/api\/games\/([a-z0-9-]+)\/backup-saves$/);
      if (method === "POST" && backupMatch) {
        const entry = getCatalogById(backupMatch[1]);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game." });
          return;
        }
        const liveScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        const snapshot = await backupGameSaves(entry, liveScan, overrides);
        sendJson(res, 200, { ok: true, snapshot });
        return;
      }

      // ---- GET /api/search?gameId=&q= ----
      if (method === "GET" && pathname === "/api/search") {
        const gameId = urlObj.searchParams.get("gameId") || "";
        const query = (urlObj.searchParams.get("q") || "").trim();
        const entry = getCatalogById(gameId);
        if (!entry) {
          sendJson(res, 400, { ok: false, error: "Thiếu hoặc sai gameId." });
          return;
        }
        const [allScan, settings] = await Promise.all([ensureScan(false), readSettings(overrides)]);
        const liveScan = allScan.games[entry.id];
        const results = await searchAllProviders({
          query,
          gameEntry: entry,
          liveScan,
          apiKey: settings?.nexusApiKey || undefined,
        });
        sendJson(res, 200, { ok: true, gameId: entry.id, query, results });
        return;
      }

      // ---- GET /api/nexus/mod-files?gameId=&modId=&nexusGameId= ----
      if (method === "GET" && pathname === "/api/nexus/mod-files") {
        const gameId = urlObj.searchParams.get("gameId") || "";
        const modId = urlObj.searchParams.get("modId") || "";
        const nexusGameId = urlObj.searchParams.get("nexusGameId") || "";
        const entry = getCatalogById(gameId);
        if (!entry || !entry.nexusDomain) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game hoặc domain Nexus." });
          return;
        }
        const data = await getNexusPublicModFiles({ nexusDomain: entry.nexusDomain, nexusGameId, modId });
        sendJson(res, data.ok ? 200 : 502, data);
        return;
      }

      // ---- POST /api/mods/plan-custom ----
      if (method === "POST" && pathname === "/api/mods/plan-custom") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry || !body.filePath) {
          sendJson(res, 400, { ok: false, error: "Thiếu gameId hoặc đường dẫn tệp tải về." });
          return;
        }
        const [liveScan, manifest, ingested] = await Promise.all([
          scanGame(entry, { gamesRoot: overrides.gamesRoot }),
          readGameManifest(entry.id, overrides),
          ingestLocalArchive({ sourcePath: body.filePath, expectedModId: body.modId || "custom", overrides }),
        ]);
        const plan = await planCustomInstall({
          catalogEntry: entry,
          liveScan,
          manifest,
          ingested,
          modName: body.modName || path.basename(body.filePath),
          modId: body.modId || path.basename(body.filePath, path.extname(body.filePath)),
          overrideTargetSubdir: body.targetSubdir ?? null,
        });
        sendJson(res, 200, {
          ok: true,
          plan: {
            ...plan,
            files: (plan.files || []).map(({ srcPath, ...rest }) => rest),
            syntheticRecipe: undefined,
          },
        });
        return;
      }

      // ---- POST /api/mods/install-custom ----
      if (method === "POST" && pathname === "/api/mods/install-custom") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry || !body.filePath) {
          sendJson(res, 400, { ok: false, error: "Thiếu gameId hoặc đường dẫn tệp để cài." });
          return;
        }
        const [liveScan, manifest, ingested] = await Promise.all([
          scanGame(entry, { gamesRoot: overrides.gamesRoot }),
          readGameManifest(entry.id, overrides),
          ingestLocalArchive({ sourcePath: body.filePath, expectedModId: body.modId || "custom", overrides }),
        ]);
        const plan = await planCustomInstall({
          catalogEntry: entry,
          liveScan,
          manifest,
          ingested,
          modName: body.modName || path.basename(body.filePath),
          modId: body.modId || path.basename(body.filePath, path.extname(body.filePath)),
          overrideTargetSubdir: body.targetSubdir ?? null,
        });
        if (!plan.ok || plan.verdict === "BLOCK") {
          sendJson(res, 409, { ok: false, blocked: true, error: (plan.reasonsVi || []).join(" "), plan });
          return;
        }
        const deployRes = await deployRecipe({
          catalogEntry: entry,
          recipe: plan.syntheticRecipe,
          liveScan,
          stagedFiles: plan.files.map(f => ({ srcPath: f.srcPath, destRelPath: f.destRelPath, role: "primary" })),
          compatibility: { verdict: plan.verdict, reasonsVi: plan.reasonsVi },
          overrides,
        });
        const refreshedScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        if (cachedScan?.games) cachedScan.games[entry.id] = refreshedScan;
        sendJson(res, 200, {
          ok: true,
          deployment: deployRes,
          plan: { ...plan, files: plan.files.map(({ srcPath, ...rest }) => rest), syntheticRecipe: undefined },
          game: await hydrateGameRecord(entry, refreshedScan),
        });
        return;
      }

      // ---- POST /api/mods/install-direct (GitHub directUrl or Nexus Premium API key) ----
      if (method === "POST" && pathname === "/api/mods/install-direct") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game." });
          return;
        }
        let downloadUrl = body.directUrl || null;
        if (!downloadUrl && body.source === "nexus" && body.modId && body.fileId) {
          const settings = await readSettings(overrides);
          const resolved = await resolveNexusDownloadLink({
            nexusDomain: entry.nexusDomain,
            modId: body.modId,
            fileId: body.fileId,
            apiKey: settings?.nexusApiKey,
          });
          if (!resolved.ok || !resolved.downloadUrl) {
            sendJson(res, 200, {
              ok: false,
              needsNexusWindow: true,
              downloadPageUrl: `https://www.nexusmods.com/${entry.nexusDomain}/mods/${body.modId}?tab=files&file_id=${body.fileId}`,
              messageVi: "Tài khoản Nexus Free cần bấm 1 nút Slow Download trong cửa sổ tải tích hợp để ModForge tự bắt tệp và cài.",
            });
            return;
          }
          downloadUrl = resolved.downloadUrl;
        }
        if (!downloadUrl) {
          sendJson(res, 400, { ok: false, error: "Thiếu liên kết tải trực tiếp." });
          return;
        }
        const parsedUrl = new URL(downloadUrl);
        if (parsedUrl.protocol !== "https:" || !/^(?:github\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com|.*\.nexusmods\.com)$/i.test(parsedUrl.hostname)) {
          sendJson(res, 403, { ok: false, error: `Từ chối tải trực tiếp từ tên miền không tin cậy: ${parsedUrl.hostname}` });
          return;
        }
        const vp = getVaultPaths(overrides);
        await fs.mkdir(vp.inboxDir, { recursive: true });
        const rawBase = decodeURIComponent(path.posix.basename(parsedUrl.pathname) || `mod-${Date.now()}.zip`).replace(/[^\w.-]+/g, "_");
        const dl = await downloadViaGhd({ url: downloadUrl, outputDir: vp.inboxDir, fileName: rawBase, timeoutMs: 300_000 });
        const [liveScan, manifest, ingested] = await Promise.all([
          scanGame(entry, { gamesRoot: overrides.gamesRoot }),
          readGameManifest(entry.id, overrides),
          ingestLocalArchive({ sourcePath: dl.filePath, expectedModId: body.modId || "direct", overrides }),
        ]);
        const plan = await planCustomInstall({
          catalogEntry: entry,
          liveScan,
          manifest,
          ingested,
          modName: body.modName || rawBase,
          modId: body.modId || rawBase,
        });
        if (!plan.ok || plan.verdict === "BLOCK") {
          sendJson(res, 409, { ok: false, blocked: true, error: (plan.reasonsVi || []).join(" "), plan });
          return;
        }
        if (body.planOnly) {
          sendJson(res, 200, {
            ok: true,
            filePath: dl.filePath,
            plan: { ...plan, files: plan.files.map(({ srcPath, ...rest }) => rest), syntheticRecipe: undefined },
          });
          return;
        }
        const deployRes = await deployRecipe({
          catalogEntry: entry,
          recipe: plan.syntheticRecipe,
          liveScan,
          stagedFiles: plan.files.map(f => ({ srcPath: f.srcPath, destRelPath: f.destRelPath, role: "primary" })),
          compatibility: { verdict: plan.verdict, reasonsVi: plan.reasonsVi },
          overrides,
        });
        const refreshedScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        if (cachedScan?.games) cachedScan.games[entry.id] = refreshedScan;
        sendJson(res, 200, {
          ok: true,
          filePath: dl.filePath,
          deployment: deployRes,
          plan: { ...plan, files: plan.files.map(({ srcPath, ...rest }) => rest), syntheticRecipe: undefined },
          game: await hydrateGameRecord(entry, refreshedScan),
        });
        return;
      }

      // ---- POST /api/mods/install-recipe ----
      if (method === "POST" && pathname === "/api/mods/install-recipe") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        const recipe = getRecipeById(body.gameId, body.recipeId);
        if (!entry || !recipe) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game hoặc công thức mod." });
          return;
        }

        const liveScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        const existingManifest = await readGameManifest(entry.id, overrides);
        const compatibility = evaluateRecipeCompatibility(entry, recipe, liveScan, existingManifest);
        if (compatibility.verdict === "BLOCK") {
          sendJson(res, 409, {
            ok: false,
            blocked: true,
            compatibility,
            error: compatibility.reasonsVi.join(" "),
          });
          return;
        }

        // Case 1: Pure config tweak with explicit configEdits
        if (recipe.install?.kind === "config-tweak" && recipe.install?.configEdits?.length) {
          const deployRes = await deployRecipe({
            catalogEntry: entry,
            recipe,
            liveScan,
            stagedFiles: [],
            compatibility,
            overrides,
          });
          const refreshedScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
          if (cachedScan?.games) cachedScan.games[entry.id] = refreshedScan;
          sendJson(res, 200, { ok: true, deployment: deployRes, game: await hydrateGameRecord(entry, refreshedScan) });
          return;
        }

        // Case 2: Nexus Free without local archive yet -> return exact filesUrl for assisted flow
        if (recipe.source?.type === "nexus-free" && !body.localArchivePath) {
          const filesUrl = `https://www.nexusmods.com/${recipe.source.nexusDomain}/mods/${recipe.source.nexusModId}?tab=files`;
          sendJson(res, 200, {
            ok: false,
            needsManualNexusDownload: true,
            filesUrl,
            homepageUrl: recipe.source.homepageUrl,
            messageVi:
              "Tài khoản Nexus Free cần bấm Slow Download trên trình duyệt. Bấm 'Mở trang Nexus Free', tải file về rồi chọn file trong Hộp thư để ModForge tự kiểm SHA-256 và cài.",
          });
          return;
        }

        const vp = getVaultPaths(overrides);
        const stageRunDir = path.join(vp.quarantineDir, `stage-${Date.now()}-${recipe.id}`);
        await fs.mkdir(stageRunDir, { recursive: true });
        const stagedFiles = [];
        const safetyReports = [];
        const downloadReceipts = [];

        // Case 3: Local archive provided (Nexus Free inbox or manual file)
        if (body.localArchivePath) {
          const ingested = await ingestLocalArchive({
            sourcePath: body.localArchivePath,
            expectedModId: recipe.id,
            overrides,
          });
          safetyReports.push(...(ingested.safetyReport || []));
          const badSig = safetyReports.find((r) => r.authenticode?.status === "HashMismatch");
          if (badSig) {
            sendJson(res, 400, { ok: false, error: `Chữ ký tệp không khớp (HashMismatch): ${badSig.filePath}`, safetyReports });
            return;
          }
          stagedFiles.push(
            ...normalizeExtractedRelPaths(ingested.extractedFiles, recipe.install.targetSubdir, recipe.install.renameMap)
          );
          downloadReceipts.push({ source: "nexus-free-inbox", sha256: ingested.sha256, filePath: body.localArchivePath });
        } else {
          // Case 4: GitHub Release or Direct URL via ghd!
          let primaryUrl = recipe.source?.directUrl || null;
          let primaryFileName = null;
          let expectedDigest = null;
          if (recipe.source?.type === "github-release") {
            const resolved = await resolveGithubReleaseAsset({
              repo: recipe.source.repo,
              tag: recipe.source.tag || "latest",
              assetPattern: recipe.source.assetPattern,
            });
            if (!resolved.ok || !resolved.downloadUrl) {
              sendJson(res, 502, { ok: false, error: `Không tìm thấy tệp phát hành trên GitHub (${recipe.source.repo}): ${resolved.error || "asset not found"}` });
              return;
            }
            primaryUrl = resolved.downloadUrl;
            primaryFileName = resolved.assetName;
            expectedDigest = resolved.digest || null;
          }

          if (!primaryUrl) {
            sendJson(res, 400, { ok: false, error: "Công thức thiếu đường dẫn tải hợp lệ." });
            return;
          }

          const dl = await downloadViaGhd({
            url: primaryUrl,
            outDir: path.join(stageRunDir, "primary-dl"),
            fileName: primaryFileName || undefined,
          });
          if (expectedDigest && /^sha256:[a-f0-9]{64}$/i.test(expectedDigest)) {
            const want = expectedDigest.slice(7).toLowerCase();
            if (dl.sha256.toLowerCase() !== want) {
              sendJson(res, 400, { ok: false, error: `SHA-256 tải về không khớp digest GitHub (${want.slice(0, 12)} ≠ ${dl.sha256.slice(0, 12)})!` });
              return;
            }
          }
          downloadReceipts.push({ source: recipe.source.type, url: primaryUrl, ...dl });

          if (isArchiveFile(dl.filePath)) {
            const extractDir = path.join(stageRunDir, "primary-ext");
            const extRes = await safeExtractArchive({ archivePath: dl.filePath, destDir: extractDir });
            for (const ef of extRes.extractedFiles) {
              const safety = await inspectBinarySafety(ef.fullPath);
              safetyReports.push(safety);
              if (safety.authenticode?.status === "HashMismatch") {
                sendJson(res, 400, { ok: false, error: `Chữ ký tệp bị sai lệch: ${ef.relPath}`, safetyReports });
                return;
              }
            }
            stagedFiles.push(
              ...normalizeExtractedRelPaths(extRes.extractedFiles, recipe.install.targetSubdir, recipe.install.renameMap)
            );
          } else {
            const safety = await inspectBinarySafety(dl.filePath);
            safetyReports.push(safety);
            if (safety.authenticode?.status === "HashMismatch") {
              sendJson(res, 400, { ok: false, error: `Chữ ký tệp bị sai lệch: ${path.basename(dl.filePath)}`, safetyReports });
              return;
            }
            stagedFiles.push({
              srcPath: dl.filePath,
              destRelPath: joinDestRel(recipe.install.targetSubdir, path.basename(dl.filePath)),
              role: "primary",
            });
          }
        }

        // Companion downloads (e.g., ReShade 6.9.1 DLL for RenoDX / ReShade add-ons — skip if already bundled or already installed)
        const stagedNames = new Set(stagedFiles.map((f) => path.basename(f.destRelPath).toLowerCase()));
        for (let i = 0; i < (recipe.source?.companionDownloads || []).length; i++) {
          const comp = recipe.source.companionDownloads[i];
          if (body.skipCompanions) continue;
          if (comp.renameTo && (stagedNames.has(comp.renameTo.toLowerCase()) || hasSharedReshadeAlready(existingManifest, comp.renameTo, recipe.install.targetSubdir))) {
            downloadReceipts.push({ source: "companion-reused", label: comp.label, note: `Tái dùng ${comp.renameTo} đã sẵn có.` });
            continue;
          }
          const compDl = await downloadViaGhd({
            url: comp.directUrl,
            outDir: path.join(stageRunDir, `comp-${i}-dl`),
          });
          downloadReceipts.push({ source: "companion", label: comp.label, url: comp.directUrl, ...compDl });
          if (comp.extractFile) {
            const compExtDir = path.join(stageRunDir, `comp-${i}-ext`);
            const extRes = await safeExtractArchive({
              archivePath: compDl.filePath,
              destDir: compExtDir,
              onlyFiles: [comp.extractFile],
            });
            const matched = extRes.extractedFiles.find(
              (f) => path.basename(f.relPath).toLowerCase() === comp.extractFile.toLowerCase()
            );
            if (!matched) {
              sendJson(res, 500, { ok: false, error: `Không trích xuất được ${comp.extractFile} từ ${comp.label}.` });
              return;
            }
            const safety = await inspectBinarySafety(matched.fullPath);
            safetyReports.push(safety);
            if (safety.authenticode?.status === "HashMismatch") {
              sendJson(res, 400, { ok: false, error: `Chữ ký ${comp.extractFile} bị sai lệch!`, safetyReports });
              return;
            }
            stagedFiles.push({
              srcPath: matched.fullPath,
              destRelPath: joinDestRel(recipe.install.targetSubdir, comp.renameTo || path.basename(matched.relPath)),
              role: "companion-proxy",
            });
          }
        }

        // Auto-seed clean silent ReShade.ini (TutorialProgress=4, no FPS/banner clutter) for reshade-addon installs
        if (recipe.install?.kind === "reshade-addon" && !body.skipCompanions) {
          const iniDestRel = joinDestRel(recipe.install.targetSubdir, "ReShade.ini");
          const existingIniPath = path.join(vp.gamesRoot, entry.folder, iniDestRel);
          const alreadyHasIni = await fs.stat(existingIniPath).then(() => true).catch(() => false);
          if (!alreadyHasIni && !stagedNames.has("reshade.ini")) {
            const stagedIniPath = path.join(stageRunDir, "ReShade.ini");
            await fs.writeFile(stagedIniPath, SILENT_RESHADE_INI, "utf8");
            stagedFiles.push({
              srcPath: stagedIniPath,
              destRelPath: iniDestRel,
              role: "reshade-config",
            });
          }
        }

        const deployRes = await deployRecipe({
          catalogEntry: entry,
          recipe,
          liveScan,
          stagedFiles,
          compatibility,
          overrides,
        });

        const refreshedScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        if (cachedScan?.games) cachedScan.games[entry.id] = refreshedScan;
        sendJson(res, 200, {
          ok: true,
          deployment: deployRes,
          downloadReceipts,
          safetyReports,
          game: await hydrateGameRecord(entry, refreshedScan),
        });
        return;
      }

      // ---- POST /api/mods/rollback ----
      if (method === "POST" && pathname === "/api/mods/rollback") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game." });
          return;
        }
        const rbRes = await rollbackGame({
          catalogEntry: entry,
          modId: body.modId || null,
          force: Boolean(body.force),
          overrides,
        });
        const refreshedScan = await scanGame(entry, { gamesRoot: overrides.gamesRoot });
        if (cachedScan?.games) cachedScan.games[entry.id] = refreshedScan;
        sendJson(res, 200, { ok: true, rollback: rbRes, game: await hydrateGameRecord(entry, refreshedScan) });
        return;
      }

      // ---- GET /api/inbox & POST /api/inbox/inspect ----
      if (method === "GET" && pathname === "/api/inbox") {
        const files = await listInboxFiles(overrides);
        sendJson(res, 200, { ok: true, files });
        return;
      }
      if (method === "POST" && pathname === "/api/inbox/inspect") {
        const body = await readJsonBody(req);
        if (!body.filePath) {
          sendJson(res, 400, { ok: false, error: "Thiếu filePath." });
          return;
        }
        const report = await ingestLocalArchive({
          sourcePath: body.filePath,
          expectedModId: body.expectedModId || "inspect",
          overrides,
        });
        sendJson(res, 200, { ok: true, report });
        return;
      }

      // ---- POST /api/system/open-url ----
      if (method === "POST" && pathname === "/api/system/open-url") {
        const body = await readJsonBody(req);
        let parsed;
        try {
          parsed = new URL(String(body.url || ""));
        } catch {
          sendJson(res, 400, { ok: false, error: "URL không hợp lệ." });
          return;
        }
        if (parsed.protocol !== "https:" || !ALLOWED_OPEN_HOSTS.has(parsed.hostname.toLowerCase())) {
          sendJson(res, 403, { ok: false, error: `Tên miền không nằm trong danh sách tin cậy: ${parsed.hostname}` });
          return;
        }
        execFile("rundll32.exe", ["url.dll,FileProtocolHandler", parsed.toString()], { windowsHide: true }, () => {});
        sendJson(res, 200, { ok: true, opened: parsed.toString() });
        return;
      }

      // ---- POST /api/ai/test ----
      if (method === "POST" && pathname === "/api/ai/test") {
        const body = await readJsonBody(req);
        const settings = await readSettings(overrides);
        const provider = typeof body.llmProvider === "string" && VALID_LLM_PROVIDERS.has(body.llmProvider.trim().toLowerCase())
          ? body.llmProvider.trim().toLowerCase()
          : resolveLlmConfig(settings).provider;
        const baseUrl = typeof body.llmBaseUrl === "string" ? body.llmBaseUrl.trim() : settings.llmBaseUrl;
        const model = typeof body.llmModel === "string" ? body.llmModel.trim() : settings.llmModel;
        const apiKey = typeof body.llmApiKey === "string" && body.llmApiKey.trim() ? body.llmApiKey.trim() : settings.llmApiKey;
        const status = await checkLlmStatus({ provider, baseUrl, model, apiKey });
        sendJson(res, status.available ? 200 : 502, { ok: status.available, llm: status, error: status.error });
        return;
      }

      // ---- POST /api/ai/advise ----
      if (method === "POST" && pathname === "/api/ai/advise") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game." });
          return;
        }
        const prompt = String(body.prompt || "").trim();
        if (!prompt) {
          sendJson(res, 400, { ok: false, error: "Hãy nhập câu hỏi hoặc nhu cầu mod của bạn." });
          return;
        }
        const [allScan, manifest, settings] = await Promise.all([
          ensureScan(false),
          readGameManifest(entry.id, overrides),
          readSettings(overrides),
        ]);
        const liveScan = allScan.games[entry.id];
        const slots = computeSlotMap(entry, liveScan, manifest);
        const result = await adviseMods({
          llmConfig: resolveLlmConfig(settings),
          gameEntry: entry,
          liveScan,
          slots,
          manifest,
          availableMods: Array.isArray(body.availableMods) ? body.availableMods : [],
          userPrompt: prompt,
        });
        sendJson(res, 200, { ok: true, answer: result.text, model: result.model });
        return;
      }

      // ---- POST /api/ai/summarize-mod ----
      if (method === "POST" && pathname === "/api/ai/summarize-mod") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry || !body.mod) {
          sendJson(res, 400, { ok: false, error: "Thiếu gameId hoặc thông tin mod." });
          return;
        }
        const [allScan, manifest, settings] = await Promise.all([
          ensureScan(false),
          readGameManifest(entry.id, overrides),
          readSettings(overrides),
        ]);
        const liveScan = allScan.games[entry.id];
        const slots = computeSlotMap(entry, liveScan, manifest);
        const result = await summarizeMod({
          llmConfig: resolveLlmConfig(settings),
          gameEntry: entry,
          liveScan,
          slots,
          modItem: body.mod,
        });
        sendJson(res, 200, { ok: true, summary: result.text, model: result.model });
        return;
      }

      // ---- POST /api/ai/analyze-package ----
      if (method === "POST" && pathname === "/api/ai/analyze-package") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry || !body.filePath) {
          sendJson(res, 400, { ok: false, error: "Thiếu gameId hoặc đường dẫn gói mod." });
          return;
        }
        const [liveScan, manifest, ingested, settings] = await Promise.all([
          scanGame(entry, { gamesRoot: overrides.gamesRoot }),
          readGameManifest(entry.id, overrides),
          ingestLocalArchive({ sourcePath: body.filePath, expectedModId: body.modId || "ai-inspect", overrides }),
          readSettings(overrides),
        ]);
        const slots = computeSlotMap(entry, liveScan, manifest);
        const plan = await planCustomInstall({
          catalogEntry: entry,
          liveScan,
          manifest,
          ingested,
          modName: body.modName || path.basename(body.filePath),
          modId: body.modId || "ai-inspect",
          overrideTargetSubdir: body.targetSubdir ?? null,
        });
        const readmeExcerpts = await extractReadmeExcerpts(ingested.extractedFiles);
        const result = await analyzeModPackage({
          llmConfig: resolveLlmConfig(settings),
          gameEntry: entry,
          liveScan,
          slots,
          plan,
          readmeExcerpts,
        });
        sendJson(res, 200, { ok: true, analysis: result.text, model: result.model, hasReadme: Boolean(readmeExcerpts) });
        return;
      }

      // ---- POST /api/ai/diagnose ----
      if (method === "POST" && pathname === "/api/ai/diagnose") {
        const body = await readJsonBody(req);
        const entry = getCatalogById(body.gameId);
        if (!entry) {
          sendJson(res, 404, { ok: false, error: "Không tìm thấy game." });
          return;
        }
        const issueText = String(body.issueText || "").trim();
        if (!issueText) {
          sendJson(res, 400, { ok: false, error: "Hãy mô tả lỗi hoặc dán mã lỗi/log cần chẩn đoán." });
          return;
        }
        const [liveScan, manifest, settings] = await Promise.all([
          scanGame(entry, { gamesRoot: overrides.gamesRoot }),
          readGameManifest(entry.id, overrides),
          readSettings(overrides),
        ]);
        const slots = computeSlotMap(entry, liveScan, manifest);
        const logExcerpts = body.includeLogs !== false && liveScan.exists
          ? await collectRecentGameLogs(liveScan.path, entry.renderExeRel)
          : "";
        const result = await diagnoseIssue({
          llmConfig: resolveLlmConfig(settings),
          gameEntry: entry,
          liveScan,
          slots,
          manifest,
          issueText,
          logExcerpts,
        });
        sendJson(res, 200, { ok: true, diagnosis: result.text, model: result.model, readLogs: Boolean(logExcerpts) });
        return;
      }

      // ---- POST /api/system/settings ----
      if (method === "POST" && pathname === "/api/system/settings") {
        const body = await readJsonBody(req);
        const patch = {};
        if (typeof body.theme === "string" && ["dark", "light", "system"].includes(body.theme)) {
          patch.theme = body.theme;
        }
        if (typeof body.nexusApiKey === "string") {
          patch.nexusApiKey = body.nexusApiKey.trim();
        }
        if (typeof body.llmProvider === "string") {
          const p = body.llmProvider.trim().toLowerCase();
          if (!VALID_LLM_PROVIDERS.has(p)) {
            sendJson(res, 400, { ok: false, error: `Nhà cung cấp AI không hợp lệ: ${p}` });
            return;
          }
          patch.llmProvider = p;
        }
        if (typeof body.llmBaseUrl === "string") {
          const v = validateLlmBaseUrl(body.llmBaseUrl);
          if (!v.ok) {
            sendJson(res, 400, { ok: false, error: v.error });
            return;
          }
          patch.llmBaseUrl = v.baseUrl;
        }
        if (typeof body.llmModel === "string") {
          patch.llmModel = body.llmModel.trim();
        }
        if (typeof body.llmApiKey === "string") {
          patch.llmApiKey = body.llmApiKey.trim();
        }
        const saved = await saveSettings(patch, overrides);
        const llmCfg = resolveLlmConfig(saved);
        const llm = await checkLlmStatus(llmCfg);
        sendJson(res, 200, {
          ok: true,
          theme: saved.theme || "dark",
          hasNexusApiKey: Boolean(saved.hasNexusApiKey),
          llmProvider: llmCfg.provider,
          llmBaseUrl: llmCfg.baseUrl || "",
          llmModel: llmCfg.model || "",
          hasLlmApiKey: Boolean(saved.hasLlmApiKey),
          llm,
        });
        return;
      }

      // ---- POST /api/system/shutdown ----
      if (method === "POST" && pathname === "/api/system/shutdown") {
        sendJson(res, 200, { ok: true, messageVi: "Đang tắt ModForge..." });
        setTimeout(() => server.close(() => process.exit(0)), 250);
        return;
      }

      sendJson(res, 404, { ok: false, error: "API route not found" });
    } catch (err) {
      if (res.headersSent) return res.destroy();
      sendJson(res, err instanceof StudioError ? err.status : 500, { ok: false, error: err?.message || String(err) });
    }
  });

  return server;
}

// CLI entrypoint
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : Number(process.env.MODFORGE_PORT || 4190);
  const server = createAppServer();
  server.listen(port, "127.0.0.1", () => {
    const addr = server.address();
    console.log(`ModForge listening on http://127.0.0.1:${addr.port}`);
  });
}
