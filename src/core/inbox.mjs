import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getVaultPaths } from './vault.mjs';
import { BINARY_EXT, assertSafeRelativePath as safe, inspectBinarySafety, sha256File } from './security.mjs';
import { safeExtractArchive } from './ghd.mjs';

const archives = new Set(['.zip', '.7z', '.rar']);
const accepted = new Set([...archives, '.pak', '.addon64', '.addon32', '.dll', '.modular', '.smpcmod', '.suit', '.ini']);
const binaries = BINARY_EXT;
const ext = file => path.extname(file).toLowerCase();

function isInsideRoot(rootDir, targetFile) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetFile));
  return Boolean(rel) && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export async function listInboxFiles(overrides = {}) {
  const { vaultRoot } = getVaultPaths(overrides);
  const inbox = safe(vaultRoot, 'inbox');
  const downloads = overrides.downloadsDir || overrides.downloadsRoot || path.join(process.env.USERPROFILE || os.homedir(), 'Downloads');
  const cutoff = Date.now() - 7 * 86400000;
  const files = [];
  for (const [source, dir] of [['inbox', inbox], ['downloads', downloads]]) {
    let entries;
    try {
      if (source === 'inbox') await fs.mkdir(dir).catch(e => { if (e.code !== 'EEXIST') throw e; });
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !accepted.has(ext(entry.name))) continue;
      const fullPath = safe(dir, entry.name);
      const stat = await fs.lstat(fullPath).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (!stat?.isFile() || stat.mtimeMs < cutoff) continue;
      files.push({ name: entry.name, fullPath, source, sizeBytes: stat.size, mtimeUtc: stat.mtime.toISOString() });
    }
  }
  return files.sort((a, b) => b.mtimeUtc.localeCompare(a.mtimeUtc));
}

export async function ingestLocalArchive({ sourcePath, expectedModId = 'manual', overrides = {} }) {
  if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.startsWith('\\\\') || sourcePath.startsWith('//')) {
    throw new Error('Không cho phép đường dẫn UNC hoặc rỗng.');
  }
  const { vaultRoot } = getVaultPaths(overrides);
  const inboxDir = safe(vaultRoot, 'inbox');
  const downloadsDir = overrides.downloadsDir || overrides.downloadsRoot || path.join(process.env.USERPROFILE || os.homedir(), 'Downloads');
  const resolvedSource = path.resolve(sourcePath);
  if (!overrides.allowAnyPath && !isInsideRoot(inboxDir, resolvedSource) && !isInsideRoot(downloadsDir, resolvedSource)) {
    throw new Error('Tệp Hộp thư chỉ được phép nằm trong _MOD_VAULT\\inbox hoặc Downloads.');
  }
  const name = path.basename(resolvedSource);
  const source = safe(path.dirname(resolvedSource), name);
  if (!accepted.has(ext(name)) || !(await fs.lstat(source)).isFile()) throw new Error('Tệp Hộp thư không hợp lệ.');
  const quarantine = safe(vaultRoot, 'quarantine');
  await fs.mkdir(quarantine, { recursive: true });
  const label = String(expectedModId).replace(/[^a-z0-9_-]/gi, '_').slice(0, 64);
  const run = await fs.mkdtemp(safe(quarantine, `${Date.now()}-${label}-`));
  const copy = safe(run, name);
  await fs.copyFile(source, copy, fs.constants.COPYFILE_EXCL);
  const sha256 = await sha256File(copy);
  const raw = safe(vaultRoot, 'raw');
  await fs.mkdir(raw, { recursive: true });
  const rawDir = safe(raw, sha256);
  const stage = await fs.mkdtemp(safe(run, 'unpack-'));
  try {
    let extractedFiles;
    if (archives.has(ext(name))) {
      ({ extractedFiles } = await safeExtractArchive({ archivePath: copy, destDir: stage }));
    } else {
      const fullPath = safe(stage, name);
      await fs.copyFile(copy, fullPath, fs.constants.COPYFILE_EXCL);
      extractedFiles = [{ relPath: name, fullPath, sha256, sizeBytes: (await fs.stat(fullPath)).size }];
    }
    if (!extractedFiles.length) throw new Error('Gói nén không có tệp.');
    // Publish a complete directory. On a cache hit, never trust or overwrite stale bytes.
    try { await fs.rename(stage, rawDir); }
    catch (e) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(e.code) || !(await fs.lstat(rawDir)).isDirectory()) throw e;
    }
    const safetyReport = [];
    for (const file of extractedFiles) {
      file.fullPath = safe(rawDir, file.relPath);
      const report = binaries.has(ext(file.relPath)) ? await inspectBinarySafety(file.fullPath) : null;
      const actual = report ? report.sha256 : await sha256File(file.fullPath);
      if (actual !== file.sha256) throw new Error(`SHA-256 tệp đã lưu không khớp: ${file.relPath}`);
      if (report) safetyReport.push(report);
    }
    return { ok: true, sha256, rawDir, extractedFiles, safetyReport };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}
