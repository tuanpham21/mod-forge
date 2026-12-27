import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const BINARY_EXT = new Set(['.dll', '.exe', '.addon64', '.addon32', '.asi']);
const binaryExt = BINARY_EXT;

export async function sha256File(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

// Archive names use both separators even when the host is not Windows.
export function assertSafeRelativePath(baseDir, relPath) {
  const unsafe = () => { throw new Error(`Unsafe relative path: ${JSON.stringify(relPath)}`); };
  if (typeof relPath !== 'string' || !relPath || /^[\\/]|[\x00-\x1f:<>"|?*]/.test(relPath)) unsafe();
  const parts = relPath.split(/[\\/]+/).filter(p => p && p !== '.');
  if (!parts.length || parts.some(p => p === '..' || /[. ]$/.test(p) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(p))) unsafe();
  const root = path.resolve(baseDir);
  const full = path.resolve(root, ...parts);
  const relative = path.relative(root, full); // win32.relative folds case
  if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) unsafe();

  // Check the base's ancestors too: a missing subtree may be under a junction.
  let current = path.parse(full).root;
  for (const component of full.slice(current.length).split(path.sep)) {
    current = path.join(current, component);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error(`Symlink/junction không được phép: ${current}`);
    if (current !== full && !stat.isDirectory()) unsafe();
  }
  return full;
}

async function readPe(filePath) {
  const f = await open(filePath, 'r');
  try {
    const { size: sizeBytes } = await f.stat();
    const invalid = { sizeBytes, pe: { valid: false, arch: null, peTimestampUtc: null } };
    const buf = Buffer.alloc(64);
    if (sizeBytes < 64 || (await f.read(buf, 0, 64, 0)).bytesRead !== 64 || buf.readUInt16LE() !== 0x5a4d) return invalid;
    const offset = buf.readUInt32LE(60);
    if (offset < 64 || offset + 24 > sizeBytes || (await f.read(buf, 0, 24, offset)).bytesRead !== 24 ||
        buf.readUInt32LE() !== 0x4550) return invalid;
    const machine = buf.readUInt16LE(4);
    const arch = machine === 0x8664 ? 'x64' : machine === 0x14c ? 'x86' : null;
    const peTimestampUtc = new Date(buf.readUInt32LE(8) * 1000).toISOString();
    return { sizeBytes, pe: { valid: Boolean(arch), arch, peTimestampUtc } };
  } finally {
    await f.close();
  }
}

async function checkSignature(filePath) {
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $s = Get-AuthenticodeSignature -LiteralPath $env:MODFORGE_CHECK_FILE
    [pscustomobject]@{status=$s.Status.ToString();signerSubject=$s.SignerCertificate.Subject} | ConvertTo-Json -Compress`;
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, MODFORGE_CHECK_FILE: path.resolve(filePath) }, timeout: 5000, windowsHide: true,
    });
    const { status, signerSubject } = JSON.parse(stdout.trim());
    return { status, signerSubject: signerSubject || null, isSigned: status === 'Valid' };
  } catch {
    return { status: 'Unavailable', signerSubject: null, isSigned: false };
  }
}

export async function inspectBinarySafety(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const binary = binaryExt.has(ext);
  const [sha256, { sizeBytes, pe }, authenticode] = await Promise.all([
    sha256File(filePath), readPe(filePath),
    binary ? checkSignature(filePath) : { status: 'NotApplicable', signerSubject: null, isSigned: false },
  ]);
  const warningsVi = [];
  let riskLevel = 'low';
  if (binary && !authenticode.isSigned) {
    const status = authenticode.status;
    if (status === 'HashMismatch' || status === 'NotTrusted' || status === 'Incompatible') {
      riskLevel = 'high';
      warningsVi.push(`Chữ ký không hợp lệ (${status}) — không cài tệp này.`);
    } else {
      riskLevel = 'medium';
      warningsVi.push(status === 'NotSigned'
        ? 'Tệp chưa ký Authenticode (thường gặp ở DLL mã nguồn mở) — cần kiểm nguồn & SHA-256.'
        : `Không xác minh được Authenticode (${status}) — cần kiểm nguồn & SHA-256.`);
    }
  }
  if (binary && (!pe.valid || (ext === '.addon64' && pe.arch !== 'x64') || (ext === '.addon32' && pe.arch !== 'x86'))) {
    riskLevel = 'high';
    warningsVi.push('Tiêu đề PE không hợp lệ hoặc sai kiến trúc x86/x64.');
  }
  return { filePath, ext, sizeBytes, sha256, pe, authenticode, riskLevel, warningsVi };
}
