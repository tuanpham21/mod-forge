import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { assertSafeRelativePath, sha256File } from './security.mjs';

const exec = promisify(execFile);
const ghdExe = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs',
  'Ghost Downloader',
  'bin',
  'ghd.exe',
);
const sevenExe = String.raw`C:\Program Files\7-Zip\7z.exe`;

async function locate(preferred, name) {
  const candidates = preferred && process.platform === 'win32' ? [preferred] : [];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const clean = dir.replace(/^"|"$/g, '');
    if (path.isAbsolute(clean)) candidates.push(path.join(clean, process.platform === 'win32' ? `${name}.exe` : name));
  }
  for (const candidate of candidates) {
    try {
      if (!(await fs.stat(candidate)).isFile()) continue;
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* try next PATH entry */ }
  }
  return null;
}

export async function getGhdStatus() {
  const binPath = await locate(ghdExe, 'ghd');
  let daemonRunning = false;
  if (process.platform === 'win32') {
    try {
      const { stdout } = await exec('tasklist.exe', ['/FI', 'IMAGENAME eq Ghost-Downloader-3.exe'], {
        timeout: 5000, windowsHide: true,
      });
      daemonRunning = /\bGhost-Downloader-3\.exe\b/i.test(stdout);
    } catch { /* no GUI launch or retry */ }
  }
  return { available: Boolean(binPath), binPath, daemonRunning };
}

function parseTaskId(output) {
  const lines = output.trim().split(/\r?\n/);
  for (const line of [output, ...lines]) {
    try {
      const data = JSON.parse(line);
      const root = data?.result ?? data?.data ?? data?.task ?? data;
      const first = Array.isArray(root) ? root[0] : (Array.isArray(root?.taskIds) ? root.taskIds[0] : root);
      const id = first?.taskId ?? first?.task_id ?? first?.id ?? (typeof first === 'string' || typeof first === 'number' ? first : null);
      if (id != null && /^[\w][\w-]*$/.test(String(id))) return String(id);
    } catch { /* human-readable CLI */ }
  }
  const taskId = output.match(/\btsk_[a-z0-9_-]+\b/i)?.[0]
    ?? output.match(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i)?.[0]
    ?? output.match(/\b(?:task[ _-]?id|id|task)\s*[:=#]?\s*([a-z0-9_-]+)\b/i)?.[1]
    ?? lines.map(s => s.trim()).find(s => /^\d+$/.test(s));
  if (!taskId) throw new Error('Không đọc được taskId từ ghd add.');
  return taskId;
}

function outFile(dir, name) {
  if (/[\\/]/.test(name)) throw new Error('Tên tệp tải không hợp lệ.');
  return assertSafeRelativePath(dir, name);
}

async function listOutput(dir) {
  const files = new Map();
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error('Symlink trong thư mục tải.');
    if (entry.isFile()) {
      const stat = await fs.stat(outFile(dir, entry.name));
      files.set(entry.name, `${stat.size}:${stat.ctimeMs}`);
    }
  }
  return files;
}

export async function downloadViaGhd({ url, outDir, fileName, timeoutMs = 120000 }) {
  if (!/^https:\/\//i.test(url) || new URL(url).protocol !== 'https:') throw new Error('Chỉ cho phép HTTPS.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('timeoutMs không hợp lệ.');
  const bin = await locate(ghdExe, 'ghd');
  const testFetch = !bin && process.env.MODFORGE_ALLOW_DIRECT_TEST_FETCH === '1' &&
    process.env.NODE_ENV !== 'production' && (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test');
  if (!bin && !testFetch) throw new Error('Không tìm thấy ghd.exe.');
  assertSafeRelativePath(outDir, '.download');
  await fs.mkdir(outDir, { recursive: true });
  let filePath = fileName ? outFile(outDir, fileName) : null;
  let taskId;
  if (testFetch) {
    taskId = 'direct-test';
    filePath ??= outFile(outDir, decodeURIComponent(path.posix.basename(new URL(url).pathname)));
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(filePath, { flags: 'wx' }));
  } else {
    const before = await listOutput(outDir);
    const options = { timeout: timeoutMs, windowsHide: true };
    const { stdout, stderr } = await exec(bin, ['add', url, '-o', outDir,
      ...(fileName ? ['--name', fileName] : []), '--conflict', 'overwrite'], options);
    taskId = parseTaskId(stdout || stderr);
    await exec(bin, ['wait', taskId], options);
    const updated = [...await listOutput(outDir)].filter(([name, state]) => before.get(name) !== state);
    if (fileName) {
      if (!updated.some(([name]) => name.toLowerCase() === fileName.toLowerCase())) throw new Error('ghd không ghi tệp yêu cầu.');
    } else {
      if (updated.length !== 1) throw new Error('Không xác định được duy nhất một tệp vừa tải.');
      filePath = outFile(outDir, updated[0][0]);
    }
  }
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || !stat.size) throw new Error('Tệp tải trống hoặc không hợp lệ.');
  return { ok: true, filePath, sha256: await sha256File(filePath), sizeBytes: stat.size, taskId };
}

function sevenEntries(list) {
  const entries = [];
  for (const block of list.replaceAll('\r\n', '\n').split(/\n\n+/)) {
    if (!block.trim()) continue;
    const fields = new Map();
    let inComment = false;
    for (const line of block.split('\n')) {
      if (!line) continue;
      if (inComment) {
        if (line.trim() === '}') inComment = false;
        continue;
      }
      const sep = line.indexOf(' = ');
      const key = line.slice(0, sep);
      if (sep <= 0 || fields.has(key)) throw new Error('Danh sách 7-Zip không rõ ràng.');
      const value = line.slice(sep + 3);
      if (key === 'Comment' && value.trim() === '{') {
        inComment = true;
        fields.set(key, '');
        continue;
      }
      fields.set(key, value);
    }
    const name = fields.get('Path');
    const attr = fields.get('Attributes') || '';
    if (!name || fields.get('Encrypted') === '+') throw new Error('Mục nén thiếu tên hoặc đã mã hóa.');
    if (/L|reparse/i.test(attr) || fields.get('Symbolic Link') || fields.get('Hard Link') ||
        fields.get('Alternate Stream') === '+') throw new Error(`Symlink/link không được phép: ${name}`);
    const dir = fields.get('Folder') === '+' || /^D|(?:^|\s)d[rwx-]/.test(attr) || /[\\/]$/.test(name);
    entries.push({ name, dir, size: Number(fields.get('Size')) });
  }
  return entries;
}

async function archiveReader(archive, ext) {
  const seven = await locate(sevenExe, '7z') || await locate(null, '7zz');
  const opts = { timeout: 60000, maxBuffer: 32 * 1024 * 1024, windowsHide: true };
  if (seven) {
    const args = ['-sccUTF-8', '-p-', ...(ext === '.exe' ? ['-tzip'] : []), '--', archive];
    const { stdout } = await exec(seven, ['l', '-slt', '-ba', ...args], opts);
    return { bin: seven, entries: sevenEntries(stdout), args: name => ['x', '-so', '-spd', ...args, name] };
  }
  const tar = ext === '.zip' && await locate(null, 'tar');
  if (!tar) throw new Error('Cần cài 7-Zip (hoặc tar.exe cho ZIP).');
  const listing = async flags => (await exec(tar, [flags, archive], opts)).stdout.split(/\r?\n/).filter(Boolean);
  const [names, details] = await Promise.all([listing('-tf'), listing('-tvf')]);
  if (names.length !== details.length || details.some(line => !/^[-d]/.test(line))) {
    throw new Error('Symlink/link hoặc danh sách tar không hợp lệ.');
  }
  const entries = names.map((name, i) => ({ name, dir: details[i][0] === 'd' }));
  return { bin: tar, entries, args: name => ['-xOf', archive, '--', name] };
}

// Let the archiver decode bytes only. It never creates files, links or directories.
async function extractMember(reader, entry, destDir) {
  const { relPath, name } = entry;
  const fullPath = assertSafeRelativePath(destDir, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  const file = await fs.open(fullPath, 'wx');
  try {
    const child = spawn(reader.bin, reader.args(name), {
      stdio: ['ignore', file.fd, 'ignore'], windowsHide: true, timeout: 120000,
    });
    const [code] = await once(child, 'close');
    const { size: sizeBytes } = await file.stat();
    if (code !== 0 || (Number.isFinite(entry.size) && entry.size !== sizeBytes)) {
      throw new Error(`Giải nén thất bại: ${name}`);
    }
    return { relPath, fullPath, sizeBytes, sha256: await sha256File(fullPath) };
  } catch (err) {
    await file.close();
    await fs.rm(fullPath, { force: true });
    throw err;
  } finally {
    await file.close();
  }
}

export async function safeExtractArchive({ archivePath, destDir, onlyFiles = null }) {
  const ext = path.extname(archivePath).toLowerCase();
  if (!['.zip', '.7z', '.rar', '.exe'].includes(ext)) throw new Error('Định dạng nén không hỗ trợ.');
  const reader = await archiveReader(path.resolve(archivePath), ext);
  const seen = new Set();
  const selected = [];
  const wanted = onlyFiles && new Set(onlyFiles.map(s => s.replaceAll('\\', '/').toLowerCase()));
  // Complete validation must precede *any* output, even for unselected members.
  for (const entry of reader.entries) {
    if (entry.dir && /^\.?[\\/]?$/.test(entry.name.trim())) continue;
    const fullPath = assertSafeRelativePath(destDir, entry.name);
    const relPath = path.relative(destDir, fullPath);
    const key = relPath.replaceAll('\\', '/').toLowerCase();
    if (seen.has(key)) throw new Error(`Trùng đường dẫn trong gói: ${entry.name}`);
    seen.add(key);
    if (!entry.dir && (!wanted || wanted.has(key) || wanted.has(path.posix.basename(key)))) {
      selected.push({ ...entry, relPath });
    }
  }
  const extractedFiles = [];
  for (const entry of selected) extractedFiles.push(await extractMember(reader, entry, destDir));
  return { ok: true, extractedFiles };
}
