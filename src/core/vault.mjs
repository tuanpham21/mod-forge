import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertSafeRelativePath as safe, sha256File } from './security.mjs';

export function getVaultPaths(overrides = {}) {
  const vaultRoot = overrides.vaultRoot || process.env.MODFORGE_VAULT_ROOT || 'D:\\Games\\_MOD_VAULT';
  return {
    vaultRoot,
    savesBackupRoot: overrides.savesBackupRoot || process.env.MODFORGE_SAVES_BACKUP_ROOT || 'D:\\Games\\_SAVES_BACKUP',
    gamesRoot: overrides.gamesRoot || process.env.MODFORGE_GAMES_ROOT || 'D:\\Games',
    rawDir: path.join(vaultRoot, 'raw'), inboxDir: path.join(vaultRoot, 'inbox'),
    quarantineDir: path.join(vaultRoot, 'quarantine'), settingsPath: path.join(vaultRoot, 'settings.json'),
  };
}

// Serialize read-modify-write sequences in the local server, not just the final rename.
let pending = Promise.resolve();
function serialize(work) {
  const result = pending.then(work);
  pending = result.catch(() => {});
  return result;
}

async function optional(promise, fallback = null) {
  try { return await promise; }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}

async function readJson(file) {
  const data = await optional(fs.readFile(file, 'utf8'));
  if (data === null) return null;
  try { return JSON.parse(data); }
  catch { throw new Error(`JSON không hợp lệ: ${file}`); }
}

async function writeJson(file, data) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temp = safe(dir, `.modforge-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

function settingsFile(overrides) {
  return safe(getVaultPaths(overrides).vaultRoot, 'settings.json');
}

export async function readSettings(overrides) {
  const {
    theme = 'dark',
    nexusApiKey = '',
    llmProvider = '',
    llmBaseUrl = '',
    llmModel = '',
    llmApiKey = '',
  } = await readJson(settingsFile(overrides)) || {};
  const cleanBase = String(llmBaseUrl || '').trim();
  const cleanProvider = String(llmProvider || '').trim().toLowerCase() || (cleanBase ? 'openai-compatible' : 'none');
  // Providers need the raw keys, but JSON and object spreads must never expose them.
  const out = {
    theme,
    hasNexusApiKey: Boolean(nexusApiKey),
    llmProvider: cleanProvider,
    llmBaseUrl: cleanBase,
    llmModel: String(llmModel || '').trim(),
    hasLlmApiKey: Boolean(llmApiKey),
  };
  Object.defineProperties(out, {
    nexusApiKey: { value: nexusApiKey },
    llmApiKey: { value: llmApiKey },
  });
  return out;
}

export async function saveSettings(patch, overrides) {
  return serialize(async () => {
    const cur = await readSettings(overrides);
    await writeJson(settingsFile(overrides), {
      theme: patch.theme ?? cur.theme,
      nexusApiKey: typeof patch.nexusApiKey === 'string' ? patch.nexusApiKey.trim() : cur.nexusApiKey,
      llmProvider: typeof patch.llmProvider === 'string' ? patch.llmProvider.trim().toLowerCase() : cur.llmProvider,
      llmBaseUrl: typeof patch.llmBaseUrl === 'string' ? patch.llmBaseUrl.trim() : cur.llmBaseUrl,
      llmModel: typeof patch.llmModel === 'string' ? patch.llmModel.trim() : cur.llmModel,
      llmApiKey: typeof patch.llmApiKey === 'string' ? patch.llmApiKey.trim() : cur.llmApiKey,
    });
    return readSettings(overrides);
  });
}

function child(parent, id) {
  if (typeof id !== 'string' || /[\\/]/.test(id)) throw new Error('ID không hợp lệ.');
  return safe(parent, id);
}

function gameVault(gameId, overrides) {
  return child(safe(getVaultPaths(overrides).vaultRoot, 'games'), gameId);
}

export async function readGameManifest(gameId, overrides) {
  const manifest = await readJson(safe(gameVault(gameId, overrides), 'MOD_MANIFEST.json'));
  if (manifest && (manifest.schema !== 1 || manifest.gameId !== gameId || !Array.isArray(manifest.installedMods))) {
    throw new Error('MOD_MANIFEST.json không hợp lệ.');
  }
  return manifest;
}

export async function listSaveBackups(gameId, overrides) {
  const root = child(getVaultPaths(overrides).savesBackupRoot, gameId);
  const result = [];
  for (const dir of await optional(fs.readdir(root, { withFileTypes: true }), [])) {
    if (!dir.isDirectory()) continue;
    const folder = safe(root, dir.name);
    const snapshot = await readJson(safe(folder, 'snapshot.json'));
    if (snapshot?.gameId !== gameId) continue;
    const { timestampUtc, totalFiles, totalBytes } = snapshot;
    result.push({ id: dir.name, timestampUtc, totalFiles, totalBytes, path: folder });
  }
  return result.sort((a, b) => b.timestampUtc.localeCompare(a.timestampUtc) || b.id.localeCompare(a.id));
}

async function copyVerified(src, dest, expected) {
  await fs.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
  if (await sha256File(dest) !== expected) throw new Error(`SHA-256 không khớp: ${dest}`);
}

export async function backupGameSaves(catalogEntry, liveScan, overrides) {
  const gameId = catalogEntry.id;
  const root = child(getVaultPaths(overrides).savesBackupRoot, gameId);
  await fs.mkdir(root, { recursive: true });
  const timestampUtc = new Date().toISOString();
  const stamp = timestampUtc.replace(/[-:]|\.\d{3}/g, '');
  let id, folder;
  for (let i = 0; ; i++) {
    id = i ? `${stamp}-${String(i).padStart(3, '0')}` : stamp;
    folder = safe(root, id);
    try { await fs.mkdir(folder); break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const files = [];
  async function copyTree(src, dest) {
    const stat = await fs.lstat(src);
    if (stat.isDirectory()) {
      if (path.relative(src, folder).split(path.sep)[0] !== '..' && !path.isAbsolute(path.relative(src, folder))) {
        throw new Error('Thư mục backup nằm trong thư mục save.');
      }
      await fs.mkdir(dest, { recursive: true });
      for (const name of await fs.readdir(src)) await copyTree(safe(src, name), safe(dest, name));
    } else if (stat.isFile()) {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const sha256 = await sha256File(src);
      await copyVerified(src, dest, sha256);
      files.push({ relPath: path.relative(folder, dest), sizeBytes: stat.size, sha256 });
    } else throw new Error(`Save không phải tệp/thư mục thường: ${src}`);
  }
  try {
    for (const location of liveScan.saveLocations || []) {
      if (location.exists !== true) continue;
      const src = path.resolve(location.resolvedPath);
      const target = child(folder, location.id);
      await copyTree(src, (await fs.lstat(src)).isFile() ? safe(target, path.basename(src)) : target);
    }
    const snapshot = { id, gameId, timestampUtc, totalFiles: files.length,
      totalBytes: files.reduce((sum, f) => sum + f.sizeBytes, 0), files };
    await writeJson(safe(folder, 'snapshot.json'), snapshot);
    return { ...snapshot, path: folder };
  } catch (e) {
    // Only the directory exclusively allocated by this call is disposable.
    await fs.rm(folder, { recursive: true, force: true });
    throw e;
  }
}

function rootsFor(catalogEntry, overrides) {
  const { gamesRoot, vaultRoot } = getVaultPaths(overrides);
  return {
    game: safe(gamesRoot, catalogEntry.folder),
    tools: safe(vaultRoot, 'tools'),
    docs: overrides.docsRoot || overrides.documentsRoot || path.join(process.env.USERPROFILE || os.homedir(), 'Documents'),
  };
}

function resolveTarget(roots, { root = 'game', relPath }) {
  if (!Object.hasOwn(roots, root)) throw new Error('Thư mục đích không hợp lệ.');
  return safe(roots[root], relPath);
}

function keyOf({ root = 'game', relPath }) {
  return `${root}:${relPath.replaceAll('\\', '/').toLowerCase()}`;
}

async function hashIfPresent(file) {
  const stat = await optional(fs.lstat(file));
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Không phải tệp thường: ${file}`);
  return sha256File(file);
}

// Each destination is staged on its own volume. Keep the exact pre-transaction
// bytes (which may be a mod, not vanilla) until the manifest rename commits.
async function commitChanges(roots, changes, manifest, vault) {
  const created = [];
  const applied = [];
  let committed = false;
  const temps = new Set();
  const temporary = dir => {
    const tmp = safe(dir, `.modforge-${randomUUID()}.tmp`);
    temps.add(tmp);
    return tmp;
  };
  try {
    for (const change of changes) {
      const { root, oldHash, newHash, srcPath, content } = change;
      const target = resolveTarget(roots, change);
      const dir = path.dirname(target);
      const base = path.resolve(roots[root]);
      const missing = [];
      for (let p = dir; p !== base && !(await optional(fs.lstat(p))); p = path.dirname(p)) missing.push(p);
      if (root === 'tools') await fs.mkdir(base, { recursive: true });
      for (const folder of missing.reverse()) {
        await fs.mkdir(folder);
        created.push({ root, relPath: path.relative(base, folder) });
      }
      if (newHash) {
        change.temp = temporary(dir);
        if (content !== undefined) await fs.writeFile(change.temp, content, { flag: 'wx' });
        else await copyVerified(srcPath, change.temp, newHash);
      }
      if (oldHash) {
        change.undo = temporary(dir);
        await copyVerified(target, change.undo, oldHash);
      }
    }
    for (const change of changes) {
      const target = resolveTarget(roots, change);
      if (await hashIfPresent(target) !== change.oldHash) throw new Error(`Tệp đã thay đổi: ${target}`);
      if (change.newHash) await fs.rename(change.temp, target);
      else await fs.unlink(target);
      applied.push(change);
      if (await hashIfPresent(target) !== change.newHash) throw new Error(`Xác minh sau khi ghi thất bại: ${target}`);
    }
    const dirs = [...(manifest.createdDirs || []), ...created];
    const owners = manifest.installedMods.flatMap(m => m.files.map(keyOf));
    manifest.createdDirs = dirs.filter(d => owners.some(key => key.startsWith(`${keyOf(d)}/`)));
    await writeJson(safe(vault, 'MOD_MANIFEST.json'), manifest);
    committed = true;
    return dirs.filter(d => !manifest.createdDirs.includes(d));
  } catch (error) {
    const failures = [];
    for (const change of applied.reverse()) {
      try {
        const target = resolveTarget(roots, change);
        if (change.undo) await fs.rename(change.undo, target);
        else await fs.unlink(target);
      } catch (e) {
        temps.delete(change.undo); // keep the recovery copy if the OS denied restoration
        failures.push(e);
      }
    }
    if (failures.length) throw new AggregateError([error, ...failures], 'Hoàn tác giao dịch không trọn vẹn.');
    throw error;
  } finally {
    for (const tmp of temps) await fs.rm(tmp, { force: true }).catch(() => {});
    if (!committed) await pruneDirs(roots, created);
  }
}

async function pruneDirs(roots, dirs) {
  for (const dir of dirs.sort((a, b) => b.relPath.length - a.relPath.length)) {
    // rmdir, never recursive: user-created files prevent pruning.
    await fs.rmdir(resolveTarget(roots, dir)).catch(() => {});
  }
}

function editConfig(bytes, edits) {
  const bom = bytes.subarray(0, 2).toString('hex');
  const bigEndian = bom === 'feff';
  const utf16 = bigEndian || bom === 'fffe';
  const encoding = utf16 ? 'utf16le' : isUtf8(bytes) ? 'utf8' : 'latin1';
  if (utf16 && bytes.length % 2) throw new Error('Tệp UTF-16 không toàn vẹn.');
  const original = (bigEndian ? Buffer.from(bytes).swap16() : bytes).toString(encoding);
  const prefix = original.startsWith('\ufeff') ? '\ufeff' : '';
  let text = original.slice(prefix.length);
  if (text.includes('\0')) throw new Error('Không nhận diện được mã hóa cấu hình.');
  const eol = text.match(/\r\n|\r|\n/)?.[0] || '\r\n';
  for (const { key, value, format = 'ini-eq' } of edits) {
    if (!['ini-eq', 'ini', 'cfg'].includes(format) || !key || /[=\r\n\0]/.test(key) || /[\r\n\0]/.test(value)) {
      throw new Error('Thay đổi cấu hình không hợp lệ.');
    }
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const line = new RegExp(`^([\\t ]*${escaped}[\\t ]*=[\\t ]*)(.*?)([\\t ]*(?:[;#].*)?)$`, 'gmi');
    let count = 0;
    text = text.replace(line, (_, start, current, tail) => {
      count++;
      const quote = /^(["']).*\1$/.exec(current)?.[1] || '';
      return `${start}${quote}${value}${quote}${tail}`;
    });
    if (count > 1) throw new Error(`Khóa cấu hình không duy nhất: ${key}`);
    if (!count) text += (text && !/[\r\n]$/.test(text) ? eol : '') + `${key}=${value}${eol}`;
  }
  const out = Buffer.from(prefix + text, encoding);
  if (out.toString(encoding) !== prefix + text) throw new Error('Không thể giữ mã hóa cấu hình.');
  return bigEndian ? out.swap16() : out;
}

function normalizeStage(roots, recipe, stagedFiles) {
  const { install } = recipe;
  if (install.kind === 'config-tweak' && install.configEdits?.length) {
    const groups = new Map();
    for (const edit of install.configEdits) {
      const item = { root: edit.root || 'game', relPath: edit.fileRel, edits: [] };
      if (!['docs', 'game'].includes(item.root)) throw new Error('Gốc cấu hình không được phép.');
      const key = keyOf(item);
      if (!groups.has(key)) groups.set(key, item);
      groups.get(key).edits.push(edit);
    }
    return [...groups.values()];
  }
  const tools = install.kind === 'external-tool';
  const root = tools ? 'tools' : 'game';
  return stagedFiles.map(({ srcPath, destRelPath, ownerModId, role }) => {
    let relPath = path.relative(roots[root], safe(roots[root], destRelPath));
    if (tools) {
      // The server already prefixes _tools/<slug>[/mods]; direct callers may not.
      const sub = (install.targetSubdir || recipe.id).replace(/^_tools[\\/]/i, '');
      const prefix = path.relative(roots.tools, safe(roots.tools, sub));
      relPath = relPath.replace(/^_tools[\\/]/i, '');
      if (!relPath.toLowerCase().startsWith(prefix.toLowerCase() + path.sep)) relPath = path.join(prefix, relPath);
    }
    return { srcPath, root, relPath, ownerModId, role };
  });
}

function refuseBlocked(check) {
  if (check?.verdict === 'BLOCK') throw new Error(`BLOCK: ${check.reasonsVi?.join(' ') || 'Công thức không tương thích.'}`);
}

async function recheck(game, recipe, scan, manifest) {
  let slots;
  try { slots = await import('./slots.mjs'); }
  catch (e) {
    if (e.code !== 'ERR_MODULE_NOT_FOUND' || e.url !== new URL('./slots.mjs', import.meta.url).href) throw e;
    // During a parallel build, never silently ignore a known blocker.
    const { requiredArch, allowedOnKernelDriver, proxySlot } = recipe.install;
    if (recipe.tier === 'skip' || scan.exists === false ||
        (requiredArch && requiredArch !== 'any' && game.arch && requiredArch !== game.arch) ||
        (allowedOnKernelDriver === false && scan.kernelDrivers?.length) ||
        (proxySlot && scan.proxyDlls?.some(p => p.name?.toLowerCase() === proxySlot.toLowerCase() &&
          !manifest.installedMods.some(m => m.kind === 'reshade-addon' && recipe.install.kind === m.kind && m.proxySlot === proxySlot)))) {
      throw new Error('BLOCK: Công thức không tương thích.');
    }
    return;
  }
  refuseBlocked(slots.evaluateRecipeCompatibility(game, recipe, scan, manifest));
}

// Vanilla is immutable. If two mods replace one file, also retain the displaced
// version by hash so removing just the top layer can reveal its previous owner.
async function preserve(src, dest, hash) {
  const existing = await hashIfPresent(dest);
  if (existing === null) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await copyVerified(src, dest, hash);
  } else if (existing !== hash) throw new Error(`Bản sao lưu khác SHA-256: ${dest}`);
}

function byDestination(manifest) {
  const files = new Map();
  for (const mod of manifest.installedMods) {
    for (const file of mod.files) {
      const key = keyOf(file);
      if (!files.has(key)) files.set(key, []);
      files.get(key).push(file);
    }
  }
  for (const group of files.values()) group.sort((a, b) => (a.revision || 0) - (b.revision || 0));
  return files;
}

export async function deployRecipe({ catalogEntry, recipe, liveScan = {}, stagedFiles = [], compatibility, overrides = {} }) {
  refuseBlocked(compatibility);
  return serialize(async () => {
    const gameId = catalogEntry.id;
    const vault = gameVault(gameId, overrides);
    const manifest = await readGameManifest(gameId, overrides) || { schema: 1, gameId, installedMods: [] };
    await recheck(catalogEntry, recipe, liveScan, manifest);
    const roots = rootsFor(catalogEntry, overrides);
    const stage = normalizeStage(roots, recipe, stagedFiles);
    if (!stage.length) throw new Error('Không có tệp hoặc thay đổi cấu hình để cài.');
    const { kind, proxySlot = null, targetSubdir = '' } = recipe.install;
    const previous = byDestination(manifest);
    const shared = kind === 'reshade-addon' && /^(dxgi|d3d9)\.dll$/i.test(proxySlot);
    if (shared) {
      const proxyKey = keyOf({ relPath: path.join(targetSubdir, proxySlot) });
      const proxy = previous.get(proxyKey)?.at(-1);
      if (proxy && !stage.some(f => keyOf(f) === proxyKey)) {
        stage.push({ root: 'game', relPath: proxy.relPath, srcPath: resolveTarget(roots, proxy), role: 'companion-proxy' });
      }
    }
    const seen = new Set();
    for (const item of stage) {
      item.relPath = path.relative(roots[item.root], resolveTarget(roots, item));
      const key = keyOf(item);
      if (seen.has(key)) throw new Error(`Trùng đường dẫn (case collision): ${item.relPath}`);
      seen.add(key);
    }
    const today = new Date().toISOString().slice(0, 10);
    if (!(await listSaveBackups(gameId, overrides)).some(b => b.timestampUtc.startsWith(today))) {
      await backupGameSaves(catalogEntry, liveScan, overrides);
    }
    const verifiedFiles = [];
    const changes = [];
    const revision = (manifest.revision || 0) + 1;
    for (const item of stage) {
      const { root, relPath, srcPath } = item;
      const target = resolveTarget(roots, item);
      const layers = previous.get(keyOf(item)) || [];
      const prior = layers.at(-1);
      const oldHash = await hashIfPresent(target);
      if (prior && oldHash !== prior.afterSha256) throw new Error(`Tệp đã bị sửa ngoài ModForge: ${relPath}`);
      const content = item.edits ? editConfig(await fs.readFile(target), item.edits) : undefined;
      const newHash = content !== undefined ? createHash('sha256').update(content).digest('hex') : await hashIfPresent(srcPath);
      if (!newHash) throw new Error(`Không tìm thấy tệp nguồn: ${srcPath}`);
      if (shared && path.basename(relPath).toLowerCase() === proxySlot.toLowerCase() && oldHash && newHash !== oldHash) {
        throw new Error(`BLOCK: Không thể ghi đè proxy đang dùng: ${relPath}`);
      }
      const beforeSha256 = prior ? prior.beforeSha256 : oldHash;
      const backupRel = beforeSha256 && (prior?.backupRel || path.join('VANILLA_BACKUP', root === 'game' ? '' : `_${root}`, relPath));
      if (backupRel) {
        const backup = safe(vault, backupRel);
        if (!prior) await preserve(target, backup, beforeSha256);
        else if (await hashIfPresent(backup) !== beforeSha256) throw new Error(`Bản gốc không còn toàn vẹn: ${relPath}`);
      }
      if (newHash !== oldHash) {
        if (layers.some(f => f.afterSha256 === oldHash && f.ownerModId !== recipe.id)) {
          await preserve(target, safe(vault, `LAYERS/${oldHash}`), oldHash);
        }
        changes.push({ root, relPath, srcPath, content, oldHash, newHash });
      }
      verifiedFiles.push({ root, relPath, op: beforeSha256 ? 'replace' : 'add', beforeSha256, afterSha256: newHash,
        backupRel, sizeBytes: content?.length ?? (await fs.stat(srcPath)).size,
        ownerModId: item.ownerModId || recipe.id, role: item.role, revision });
    }
    const txId = randomUUID();
    const installed = manifest.installedMods.find(m => m.modId === recipe.id);
    const retained = installed?.files.filter(f => !seen.has(keyOf(f))) || [];
    manifest.installedMods = manifest.installedMods.filter(m => m !== installed);
    manifest.installedMods.push({ modId: recipe.id, name: recipe.name || recipe.id, tier: recipe.tier,
      kind, proxySlot, installedAtUtc: new Date().toISOString(), txId, files: [...retained, ...verifiedFiles] });
    manifest.revision = revision;
    await commitChanges(roots, changes, manifest, vault);
    return { ok: true, txId, manifest, verifiedFiles };
  });
}

export async function rollbackGame({ catalogEntry, modId = null, force = false, overrides = {} }) {
  return serialize(async () => {
    const started = performance.now();
    const manifest = await readGameManifest(catalogEntry.id, overrides);
    const skippedModified = [];
    let restoredCount = 0, removedCount = 0;
    const result = () => ({ ok: true, restoredCount, removedCount, skippedModified,
      elapsedMs: Math.round(performance.now() - started), manifest });
    if (!manifest?.installedMods.length) return result();
    const roots = rootsFor(catalogEntry, overrides);
    const vault = gameVault(catalogEntry.id, overrides);
    const removing = new Set();
    for (const mod of manifest.installedMods) {
      for (const file of mod.files) {
        if (modId === null || mod.modId === modId || file.ownerModId === modId) removing.add(file);
      }
    }
    const changes = [];
    for (const group of byDestination(manifest).values()) {
      const top = group.at(-1);
      if (!removing.has(top)) continue;
      const remaining = group.findLast(f => !removing.has(f));
      const { root = 'game', relPath } = top;
      const oldHash = await hashIfPresent(resolveTarget(roots, top));
      const newHash = remaining ? remaining.afterSha256 : top.beforeSha256;
      if (oldHash === newHash || (remaining && remaining.afterSha256 === top.afterSha256)) continue;
      if (oldHash !== top.afterSha256 && !force) {
        skippedModified.push(relPath);
        for (const file of group) removing.delete(file);
        continue;
      }
      let srcPath;
      if (newHash) {
        srcPath = safe(vault, remaining ? `LAYERS/${newHash}` : top.backupRel);
        if (await hashIfPresent(srcPath) !== newHash) throw new Error(`SHA-256 bản sao lưu không khớp: ${relPath}`);
        restoredCount++;
      } else removedCount++;
      changes.push({ root, relPath, oldHash, newHash, srcPath });
    }
    if (!removing.size) return result();
    for (const mod of manifest.installedMods) mod.files = mod.files.filter(f => !removing.has(f));
    manifest.installedMods = manifest.installedMods.filter(m => m.files.length);
    const orphanDirs = await commitChanges(roots, changes, manifest, vault);
    await pruneDirs(roots, orphanDirs);
    return result();
  });
}
