import fs from 'node:fs/promises';
import sync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { MONITORED_SLOTS } from './slots.mjs';

const SKIP = /^(?:zone|main|asset_archive|data|xpak_cache|movies|_redist|_commonredist|nodvd|voices38|_windows 7 fix|marvels_spider_man_remastered_update.*)$/i;
const UPSCALER = /^(?:nvngx_dlss|sl\.|amd_fidelityfx|ffx_fsr|libxess).*\.dll$/i;
const MAX_DEPTH = 8;
const rootOf = options => options.gamesRoot || process.env.MODFORGE_GAMES_ROOT || 'D:\\Games';
const native = value => value.replace(/[\\/]/g, path.sep);
const stat = file => fs.lstat(file).catch(() => null);
const entries = dir => fs.readdir(dir, { withFileTypes: true }).catch(() => []);

export function inspectPeFile(filePath) {
  const invalid = { valid: false, arch: null, peTimestampUtc: null, sizeBytes: 0 };
  let fd;
  try {
    fd = sync.openSync(filePath, 'r');
    const sizeBytes = sync.fstatSync(fd).size;
    if (sizeBytes < 64) return invalid;
    const dos = Buffer.alloc(64);
    if (sync.readSync(fd, dos, 0, 64, 0) !== 64 || dos.readUInt16LE(0) !== 0x5a4d) return invalid;
    const pe = dos.readUInt32LE(0x3c);
    if (pe < 64 || pe + 24 > sizeBytes) return invalid;
    const coff = Buffer.alloc(24);
    if (sync.readSync(fd, coff, 0, 24, pe) !== 24 || coff.readUInt32LE(0) !== 0x4550) return invalid;
    const machine = coff.readUInt16LE(4);
    const arch = machine === 0x8664 ? 'x64' : machine === 0x014c ? 'x86' : null;
    if (!arch) return invalid;
    const peTimestampUtc = new Date(coff.readUInt32LE(8) * 1000).toISOString();
    return { valid: true, arch, peTimestampUtc, sizeBytes };
  } catch {
    return invalid;
  } finally {
    if (fd !== undefined) {
      try { sync.closeSync(fd); } catch { /* Device disconnected during scan. */ }
    }
  }
}

async function buildVersion(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(65536));
    const [header, ...lines] = buffer.toString('utf8', 0, bytesRead).trim().split(/\r?\n/);
    const columns = header.split('|').map(c => c.split('!')[0].trim().toLowerCase());
    const rows = lines.map(line => line.split('|'));
    const row = rows.find(r => r[columns.indexOf('active')] === '1') || rows[0];
    return row?.[columns.indexOf('version')]?.trim() || null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Bounded breadth-first enumeration. Dirent checks deliberately exclude junctions and links.
async function walk(root, visit, skip = () => false) {
  const queue = [{ rel: '', depth: 0 }];
  for (const { rel, depth } of queue) {
    for (const entry of await entries(path.join(root, rel))) {
      const relPath = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH && !skip(entry.name)) queue.push({ rel: relPath, depth: depth + 1 });
      } else if (entry.isFile()) {
        visit(relPath, entry.name, rel);
      }
    }
  }
}

async function scanSave({ id, path: template }, roots) {
  const resolvedPath = path.normalize(native(template.replace(/\{(\w+)\}/g, (token, key) => roots[key] || token)));
  const location = { id, resolvedPath, exists: false, fileCount: 0 };
  const match = /^\{(\w+)\}(.*)$/.exec(template);
  let current = roots[match?.[1]];
  if (!current) return location;
  // Do not descend through a linked directory even when it occurs within the template.
  let info = await stat(current);
  for (const part of native(match[2]).split(path.sep).filter(Boolean)) {
    if (!info?.isDirectory() || part === '..') return location;
    current = path.join(current, part);
    info = await stat(current);
  }
  if (info?.isFile()) {
    location.exists = true;
    location.fileCount = 1;
  } else if (info?.isDirectory()) {
    location.exists = true;
    await walk(current, () => { location.fileCount++; });
  }
  return location;
}

export async function scanGame(catalogEntry, options = {}) {
  const gameDir = path.resolve(rootOf(options), native(catalogEntry.folder));
  const user = process.env.USERPROFILE || os.homedir();
  const roots = {
    GAME: gameDir, USERPROFILE: user, DOCS: path.join(user, 'Documents'),
    LOCALAPPDATA: process.env.LOCALAPPDATA || path.join(user, 'AppData', 'Local'),
    APPDATA: process.env.APPDATA || path.join(user, 'AppData', 'Roaming'),
  };
  const result = {
    gameId: catalogEntry.id, exists: Boolean((await stat(gameDir))?.isDirectory()),
    path: gameDir, scannedAtUtc: new Date().toISOString(),
    executables: [], upscalers: [], proxyDlls: [], kernelDrivers: [],
    hasToc: false, hasTocBak: false, buildInfo: null, saveLocations: [],
  };
  const saves = Promise.all((catalogEntry.savePaths || []).map(save => scanSave(save, roots)));
  if (result.exists) {
    const proxyDirs = new Set(['']);
    for (const exe of [catalogEntry.renderExeRel, ...(catalogEntry.additionalRenderExes || [])]) {
      if (exe) proxyDirs.add(path.dirname(native(exe)).toLowerCase());
    }
    const candidates = [];
    await walk(gameDir, (relPath, name, dir) => {
      const lower = name.toLowerCase();
      let group;
      if (lower.endsWith('.exe')) group = 'executables';
      else if (lower.endsWith('.sys')) group = 'kernelDrivers';
      else if (UPSCALER.test(name)) group = 'upscalers';
      else if (proxyDirs.has(dir.toLowerCase()) && MONITORED_SLOTS.includes(lower)) group = 'proxyDlls';
      else if (!dir && lower === '.build.info') group = 'buildInfo';
      if (group) candidates.push({ group, relPath, name });
    }, name => SKIP.test(name));

    // Probe two known paths without listing any of the archive contents.
    const archive = path.join(gameDir, 'asset_archive');
    if ((await stat(archive))?.isDirectory()) {
      [result.hasToc, result.hasTocBak] = await Promise.all(['toc', 'toc.bak'].map(async name =>
        Boolean((await stat(path.join(archive, name)))?.isFile())));
    }
    const records = await Promise.all(candidates.map(async ({ group, relPath, name }) => {
      const file = path.join(gameDir, relPath);
      if (group === 'buildInfo') {
        result.buildInfo = await buildVersion(file);
        return;
      }
      const info = await stat(file);
      if (info && !info.isFile()) return;
      const record = { relPath, sizeBytes: info?.size ?? 0 };
      if (group === 'executables') {
        const { arch, peTimestampUtc } = inspectPeFile(file);
        Object.assign(record, { mtimeUtc: info?.mtime.toISOString() ?? null, arch, peTimestampUtc });
      } else if (group !== 'upscalers') {
        record.name = name;
        // The server supplies the authoritative manifest separately to computeSlotMap.
        if (group === 'proxyDlls') record.owner = 'vanilla-or-launcher';
      }
      return record;
    }));
    records.forEach((record, i) => { if (record) result[candidates[i].group].push(record); });
    const primary = native(catalogEntry.renderExeRel || '').toLowerCase();
    result.executables.sort((a, b) => Number(b.relPath.toLowerCase() === primary) - Number(a.relPath.toLowerCase() === primary));
  }
  result.saveLocations = await saves;
  return result;
}

function run(command, args) {
  return new Promise(resolve => {
    execFile(command, args, { timeout: 5000, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => resolve(error ? '' : stdout.trim()));
  });
}

async function readGpus() {
  const csv = await run('nvidia-smi', ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader,nounits']);
  return csv.split(/\r?\n/).filter(Boolean).map(line => {
    const [name, driverVersion, memory] = line.split(/,\s*/);
    return { name, driverVersion, memoryMb: Number(memory) || null };
  });
}

async function readDrs(options) {
  let script = options.drsScript || process.env.MODFORGE_DRS_SCRIPT;
  if (!script) {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute);
    const paths = dirs.map(dir => path.join(dir, 'm2-dlss-override.py'));
    const files = await Promise.all(paths.map(stat));
    script = paths.find((_, i) => files[i]?.isFile());
  }
  if (!script) return {};
  const output = await run('python', ['-B', script, 'status']);
  if (!output) return {};
  try {
    const data = JSON.parse(output);
    return data?.profiles ?? data?.drsProfiles ?? data ?? {};
  } catch {
    const profiles = {};
    for (const line of output.split(/\r?\n/)) {
      const match = /^(.+?)\s*[:=]\s*(ON|OFF|enabled|disabled)\b/i.exec(line);
      if (match) profiles[match[1].trim()] = /^(on|enabled)$/i.test(match[2]);
    }
    return profiles;
  }
}

export async function scanAllGames(catalog, options = {}) {
  const [scans, disk, gpus, drsProfiles] = await Promise.all([
    Promise.all(catalog.map(game => scanGame(game, options))),
    fs.statfs(rootOf(options)).catch(() => null),
    options.checkGpu === false ? [] : readGpus(),
    options.checkDrs === false ? {} : readDrs(options),
  ]);
  return {
    host: os.hostname(), scannedAtUtc: new Date().toISOString(),
    diskFreeGb: disk ? Math.round(disk.bavail * disk.bsize / 1024 ** 3 * 100) / 100 : null,
    gpus, drsProfiles, games: Object.fromEntries(scans.map(scan => [scan.gameId, scan])),
  };
}
