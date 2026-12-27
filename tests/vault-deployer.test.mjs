import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { assertSafeRelativePath, inspectBinarySafety, sha256File } from '../src/core/security.mjs';
import { downloadViaGhd, safeExtractArchive } from '../src/core/ghd.mjs';
import { ingestLocalArchive, listInboxFiles } from '../src/core/inbox.mjs';
import {
  backupGameSaves, deployRecipe, getVaultPaths, listSaveBackups, readGameManifest, readSettings, rollbackGame, saveSettings,
} from '../src/core/vault.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const missing = file => assert.rejects(fs.lstat(file), { code: 'ENOENT' });
const game = { id: 'example', folder: 'Example Game', arch: 'x64', renderExeRel: 'Game.exe' };

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'modforge-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const overrides = Object.fromEntries(['gamesRoot', 'savesBackupRoot', 'vaultRoot', 'downloadsDir', 'docsRoot']
    .map(k => [k, path.join(root, k)]));
  const dir = path.join(overrides.gamesRoot, game.folder);
  const vault = path.join(overrides.vaultRoot, 'games', game.id);
  const liveScan = { exists: true, path: dir, gameId: game.id, saveLocations: [], proxyDlls: [], kernelDrivers: [] };
  await fs.mkdir(dir, { recursive: true });
  async function put(file, data) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
    return file;
  }
  let n = 0;
  const stage = async (destRelPath, bytes) => ({ srcPath: await put(path.join(root, `stage-${++n}`), bytes), destRelPath });
  const deploy = (id, stagedFiles, install = {}) => deployRecipe({ catalogEntry: game, liveScan, stagedFiles, overrides,
    recipe: { id, tier: 'tier1', name: id, install: { kind: 'file-replace', ...install } } });
  const rollback = options => rollbackGame({ catalogEntry: game, overrides, ...options });
  return { root, overrides, dir, vault, liveScan, put, stage, deploy, rollback };
}

// Stored ZIP fixtures keep the exact supplied names (most ZIP writers sanitize them).
function zip(entries) {
  const body = [], central = [];
  let offset = 0;
  for (const [rel, value, mode = 0o100644] of entries) {
    const name = Buffer.from(rel), data = Buffer.from(value);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    body.push(local, name, data);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(0x0314, 4);
    local.copy(record, 6, 4, 30);
    record.writeUInt32LE(mode * 65536, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, end]);
}

function pe(machine = 0x8664) {
  const data = Buffer.alloc(512);
  data.write('MZ'); data.writeUInt32LE(128, 60); data.write('PE', 128);
  data.writeUInt16LE(machine, 132); data.writeUInt32LE(1700000000, 136);
  return data;
}

test('relative paths: reject traversal, absolute, ADS, devices, NUL and existing junctions', async t => {
  const { root, dir } = await fixture(t);
  for (const rel of ['../evil', 'a\\..\\b', 'C:\\abs', 'Z:x', 'foo:bar', '/abs', '\\server', 'a\0b', '.', 'CON.txt', 'a. /b']) {
    assert.throws(() => assertSafeRelativePath(dir, rel), /Unsafe/);
  }
  assert.equal(assertSafeRelativePath(dir, 'ok\\file'), path.join(dir, 'ok', 'file'));
  const junction = path.join(dir, 'redirect');
  const outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  await fs.symlink(outside, junction, 'junction');
  assert.throws(() => assertSafeRelativePath(dir, 'redirect'), /junction/);
  assert.throws(() => assertSafeRelativePath(junction, 'nested/file'), /junction/);
});

test('ZIP validation rejects slip and symlink before extracting even a selected safe member', async t => {
  const { root, put } = await fixture(t);
  const destDir = path.join(root, 'extracted');
  for (const bad of [['../evil', 'bad'], ['link', '../outside', 0o120777]]) {
    const archivePath = await put(path.join(root, 'bad.zip'), zip([['good.txt', 'ok'], bad]));
    await assert.rejects(safeExtractArchive({ archivePath, destDir, onlyFiles: ['good.txt'] }), /Unsafe|Symlink/i);
    await missing(destDir);
    await missing(path.join(root, 'evil'));
  }
});

test('onlyFiles matches nested ReShade DLL, retains exact bytes and SHA-256', async t => {
  const { root, put } = await fixture(t);
  const destDir = path.join(root, 'x');
  const archivePath = await put(path.join(root, 'ReShade_Setup_test_Addon.exe'),
    Buffer.concat([pe(), zip([['bin/ReShade64.dll', pe()], ['ReShade32.dll', 'ignore']])]));
  const { extractedFiles } = await safeExtractArchive({ archivePath, destDir, onlyFiles: ['ReShade64.dll'] });
  assert.equal(extractedFiles.length, 1);
  assert.equal(extractedFiles[0].sha256, hash(pe()));
  assert.equal(extractedFiles[0].sizeBytes, pe().length);
  await missing(path.join(destDir, 'ReShade32.dll'));
});

test('native 7-Zip reads real 7z and stored RAR members without executing payloads', async t => {
  const { root, put } = await fixture(t);
  const name = Buffer.from('data.pak'), data = Buffer.from('contents');
  await put(path.join(root, name.toString()), data);
  const seven = process.platform === 'win32' ? String.raw`C:\Program Files\7-Zip\7z.exe` : '7z';
  await promisify(childProcess.execFile)(seven, ['a', '-t7z', 'test.7z', name.toString()], { cwd: root, windowsHide: true });
  // Minimal uncompressed RAR 4 with CRC-checked main, file, and end headers.
  function header(type, flags, size) {
    const h = Buffer.alloc(size);
    h[2] = type;
    h.writeUInt16LE(flags, 3);
    h.writeUInt16LE(size, 5);
    return h;
  }
  function finish(h) {
    h.writeUInt16LE(crc32(h.subarray(2)) & 65535, 0);
    return h;
  }
  const file = header(0x74, 0x8000, 32 + name.length);
  file.writeUInt32LE(data.length, 7);
  file.writeUInt32LE(data.length, 11);
  file[15] = 2;
  file.writeUInt32LE(crc32(data), 16);
  file[24] = 20;
  file[25] = 0x30;
  file.writeUInt16LE(name.length, 26);
  name.copy(file, 32);
  await put(path.join(root, 'test.rar'), Buffer.concat([Buffer.from('526172211a0700', 'hex'),
    finish(header(0x73, 0, 13)), finish(file), data, finish(header(0x7b, 0x4000, 7))]));
  for (const ext of ['7z', 'rar']) {
    const res = await safeExtractArchive({ archivePath: path.join(root, `test.${ext}`), destDir: path.join(root, ext) });
    assert.equal(res.extractedFiles.length, 1);
    assert.equal(res.extractedFiles[0].sha256, hash(data));
  }
});

test('ZIP falls back to Windows tar when 7-Zip is missing', async t => {
  const { root, put } = await fixture(t);
  const stat = fs.stat;
  t.mock.method(fs, 'stat', (f, ...args) => /[\\/]7zz?(?:\.exe)?$/i.test(f) ? Promise.resolve({ isFile: () => false }) : stat(f, ...args));
  const archivePath = await put(path.join(root, 'test.zip'), zip([['nested/data.pak', 'tar'], ['skip', 'ignored']]));
  const res = await safeExtractArchive({ archivePath, destDir: path.join(root, 'tar'), onlyFiles: ['data.pak'] });
  assert.equal(res.extractedFiles.length, 1);
  assert.equal(res.extractedFiles[0].sha256, hash('tar'));
});

test('refuse non-HTTPS without network or creating a directory', async t => {
  const { root } = await fixture(t);
  const outDir = path.join(root, 'download');
  await assert.rejects(downloadViaGhd({ url: 'http://invalid.example/test', outDir }), /HTTPS/);
  await missing(outDir);
});

// Capture an offline command adapter in a fresh module instance, then immediately
// restore the built-in. No real downloader or signature service is invoked here.
async function withCommands(module, run) {
  const original = childProcess.execFile;
  try {
    childProcess.execFile = Object.assign(() => {}, { [promisify.custom]: run });
    syncBuiltinESMExports();
    return await import(`../src/core/${module}.mjs?mock-commands`);
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  }
}

test('offline ghd add/wait: JSON, numeric and UUID IDs; explicit timeout, exact hash, no GUI', async t => {
  const { root, put } = await fixture(t);
  const archive = 'payload.zip';
  const url = 'https://invalid.example/test';
  const stat = fs.stat, access = fs.access;
  const isGhd = f => /[\\/]ghd(?:\.exe)?$/i.test(f);
  t.mock.method(fs, 'stat', (f, ...args) => isGhd(f) ? Promise.resolve({ isFile: () => true }) : stat(f, ...args));
  t.mock.method(fs, 'access', (f, ...args) => isGhd(f) ? Promise.resolve() : access(f, ...args));
  const calls = [];
  let output, outDir;
  const mocked = await withCommands('ghd', async (bin, args, opts) => {
    assert.ok(isGhd(bin));
    assert.equal(opts.timeout, 4321);
    calls.push(args);
    if (args[0] === 'wait') await put(path.join(outDir, archive), 'downloaded');
    return { stdout: output, stderr: '' };
  });
  const uuid = '0e1b1337-cde0-4823-85bb-c3c017b3d21d';
  for (const [stdout, id] of [['{"taskId":37}', '37'], ['Task ID: 112', '112'], ['42\n', '42'], [`created: ${uuid}`, uuid]]) {
    output = stdout;
    outDir = path.join(root, id);
    const fileName = id === '42' ? undefined : archive;
    const result = await mocked.downloadViaGhd({ url, outDir, fileName, timeoutMs: 4321 });
    assert.deepEqual(calls.splice(0), [
      ['add', url, '-o', outDir, ...(fileName ? ['--name', archive] : []), '--conflict', 'overwrite'], ['wait', id],
    ]);
    assert.equal(result.sha256, hash('downloaded'));
    assert.equal(result.taskId, id);
  }
});

test('missing ghd allows mocked test fetch only, never production fallback', async t => {
  const { root } = await fixture(t);
  const stat = fs.stat;
  t.mock.method(fs, 'stat', (f, ...args) => /[\\/]ghd(?:\.exe)?$/i.test(f) ? Promise.resolve({ isFile: () => false }) : stat(f, ...args));
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('mocked bytes'));
  for (const key of ['NODE_ENV', 'MODFORGE_ALLOW_DIRECT_TEST_FETCH']) {
    const saved = process.env[key];
    t.after(() => { if (saved == null) delete process.env[key]; else process.env[key] = saved; });
  }
  const options = { url: 'https://invalid.example/local.pak', outDir: path.join(root, 'out') };
  process.env.MODFORGE_ALLOW_DIRECT_TEST_FETCH = '1';
  process.env.NODE_ENV = 'production';
  await assert.rejects(downloadViaGhd(options), /ghd/);
  assert.equal(fetch.mock.callCount(), 0);
  process.env.NODE_ENV = 'test';
  const result = await downloadViaGhd(options);
  assert.equal(result.sha256, hash('mocked bytes'));
  assert.equal(fetch.mock.callCount(), 1);
});

test('Authenticode: one command per binary, unsigned medium, mismatch high, unavailable graceful', async t => {
  const { root, put } = await fixture(t);
  const file = await put(path.join(root, "test ' nonstandard.dll"), pe());
  let status, calls = 0;
  const mocked = await withCommands('security', async (bin, args, opts) => {
    calls++;
    assert.equal(bin, 'powershell.exe');
    assert.equal(opts.timeout, 5000);
    assert.equal(opts.env.MODFORGE_CHECK_FILE, file);
    assert.ok(!args.join(' ').includes(file));
    if (status === 'Unavailable') throw new Error('offline');
    return { stdout: JSON.stringify({ status }) };
  });
  for (const [value, expected] of [['NotSigned', 'medium'], ['HashMismatch', 'high'], ['Unavailable', 'medium'], ['Valid', 'low']]) {
    status = value;
    const report = await mocked.inspectBinarySafety(file);
    assert.equal(report.authenticode.status, value);
    assert.equal(report.riskLevel, expected);
    assert.equal(report.authenticode.isSigned, value === 'Valid');
  }
  assert.equal(calls, 4);
});

test('snapshot includes nested saves and single file checksums; repeated snapshots are immutable', async t => {
  const { overrides, liveScan, dir, put } = await fixture(t);
  const saves = path.join(dir, 'save');
  const slot = await put(path.join(saves, 'profile', 'slot'), 'first');
  const cfg = await put(path.join(dir, 'file.ini'), 'cfg');
  liveScan.saveLocations = [{ id: 'profiles', exists: true, resolvedPath: saves }, { id: 'ini', exists: true, resolvedPath: cfg }, { exists: false }];
  const first = await backupGameSaves(game, liveScan, overrides);
  await put(slot, 'second');
  const second = await backupGameSaves(game, liveScan, overrides);
  assert.notEqual(first.id, second.id);
  const stored = JSON.parse(await fs.readFile(path.join(first.path, 'snapshot.json'), 'utf8'));
  assert.equal(stored.totalFiles, 2);
  assert.equal(stored.totalBytes, 8);
  assert.equal(stored.gameId, game.id);
  assert.equal(stored.files[0].sha256, hash('first'));
  for (const f of stored.files) assert.equal(await sha256File(path.join(first.path, f.relPath)), f.sha256);
  assert.equal((await listSaveBackups(game.id, overrides)).length, 2);
});

test('two deployments preserve first-write vanilla; targeted rollback uncovers prior layer', async t => {
  const { vault, dir, overrides, deploy, put, stage, rollback } = await fixture(t);
  const target = await put(path.join(dir, 'data.bin'), 'vanilla');
  const backup = path.join(vault, 'VANILLA_BACKUP', 'data.bin');
  const first = await deploy('one', [await stage('data.bin', 'one')]);
  assert.equal(first.verifiedFiles[0].afterSha256, hash('one'));
  const initial = await fs.stat(backup);
  await deploy('two', [await stage('data.bin', 'two')]);
  assert.equal(await sha256File(backup), hash('vanilla'));
  assert.equal((await fs.stat(backup)).mtimeMs, initial.mtimeMs);
  assert.equal((await listSaveBackups(game.id, overrides)).length, 1);
  assert.equal(await sha256File(target), hash('two'));
  assert.equal((await rollback({ modId: 'two' })).restoredCount, 1);
  assert.equal(await sha256File(target), hash('one'));
  await rollback();
  assert.equal(await sha256File(target), hash('vanilla'));
});

test('updating one of two owners of identical bytes preserves the other owner’s version', async t => {
  const { dir, deploy, stage, rollback } = await fixture(t);
  const common = await stage('common.pak', 'shared');
  await deploy('one', [common]);
  await deploy('two', [common]);
  await deploy('two', [await stage('common.pak', 'upgraded')]);
  await rollback({ modId: 'two' });
  assert.equal(await sha256File(path.join(dir, 'common.pak')), hash('shared'));
  assert.equal((await rollback()).removedCount, 1);
});

test('full rollback restores bytes, removes additions, prunes only created dirs; second run writes nothing', async t => {
  const { vault, dir, deploy, put, stage, rollback } = await fixture(t);
  const original = Buffer.from([0, 255, 128, 13]);
  const target = await put(path.join(dir, 'data'), original);
  await fs.mkdir(path.join(dir, 'preexisting'));
  await deploy('one', [await stage('data', 'mod'), await stage('preexisting/new/a.pak', 'add')]);
  await deploy('two', [await stage('data', 'changed')]);
  const first = await rollback();
  assert.equal(first.restoredCount, 1);
  assert.equal(first.removedCount, 1);
  assert.deepEqual(first.manifest.installedMods, []);
  assert.equal(await sha256File(target), hash(original));
  assert.deepEqual(await fs.readdir(path.join(dir, 'preexisting')), []);
  const manifest = path.join(vault, 'MOD_MANIFEST.json');
  const stamp = (await fs.stat(manifest)).mtimeMs;
  const second = await rollback();
  assert.equal(second.restoredCount, 0);
  assert.equal(second.removedCount, 0);
  assert.equal((await fs.stat(manifest)).mtimeMs, stamp);
});

test('user edits survive normal rollback and stay tracked until force; already reverted files skipped', async t => {
  const { dir, deploy, put, stage, rollback } = await fixture(t);
  const target = await put(path.join(dir, 'data'), 'original');
  const reverted = await put(path.join(dir, 'reverted'), 'old');
  await deploy('one', [await stage('data', 'mod'), await stage('reverted', 'new'), await stage('extra', 'add')]);
  await put(target, 'user');
  await put(reverted, 'old');
  await fs.unlink(path.join(dir, 'extra'));
  const first = await rollback();
  assert.deepEqual(first.skippedModified, ['data']);
  assert.equal(first.restoredCount + first.removedCount, 0);
  assert.equal(await sha256File(target), hash('user'));
  assert.equal((await rollback({ force: true })).restoredCount, 1);
  assert.equal(await sha256File(target), hash('original'));
});

test('BLOCK or case collision: refuse before backup or target writes', async t => {
  const { overrides, deploy, stage } = await fixture(t);
  await assert.rejects(deployRecipe({ overrides, compatibility: { verdict: 'BLOCK' } }), /BLOCK/);
  await assert.rejects(deploy('blocked', [await stage('a', 'data')], { requiredArch: 'x86' }), /BLOCK/);
  await assert.rejects(deploy('case', [await stage('file', '1'), await stage('FILE', '2')]), /collision/);
  await missing(overrides.vaultRoot);
  await missing(overrides.savesBackupRoot);
});

test('ReShade proxy retained for implicit second owner until last rollback', async t => {
  const { dir, deploy, stage, liveScan, rollback } = await fixture(t);
  const install = { kind: 'reshade-addon', proxySlot: 'dxgi.dll' };
  const proxy = path.join(dir, 'dxgi.dll');
  await deploy('one', [await stage('dxgi.dll', 'proxy'), await stage('a.addon64', 'A')], install);
  liveScan.proxyDlls = [{ relPath: 'dxgi.dll', name: 'dxgi.dll' }];
  await deploy('two', [await stage('b.addon64', 'B')], install);
  assert.equal((await rollback({ modId: 'one' })).removedCount, 1);
  assert.equal(await sha256File(proxy), hash('proxy'));
  assert.equal((await rollback({ modId: 'two' })).removedCount, 2);
  await missing(proxy);
});

test('failed manifest commit undoes file replacements and additions', async t => {
  const { dir, deploy, put, stage, overrides } = await fixture(t);
  const target = await put(path.join(dir, 'data'), 'old');
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (a, b) => {
    if (path.basename(b) === 'MOD_MANIFEST.json') throw new Error('simulated commit failure');
    return rename(a, b);
  });
  await assert.rejects(deploy('one', [await stage('data', 'mod'), await stage('new/more', 'extra')]), /simulated/);
  assert.equal(await sha256File(target), hash('old'));
  assert.deepEqual(await fs.readdir(dir), ['data']);
  assert.equal(await readGameManifest(game.id, overrides), null);
});

test('config tweaks preserve UTF-16 BOM, spacing, comments and CRLF in Documents; tools stay outside game', async t => {
  const { dir, deploy, put, stage, overrides, rollback } = await fixture(t);
  const fileRel = 'players/options.ini';
  const before = '\ufeff[Settings]\r\n  A = 1 ; comment\r\nB=2\r\n; giữ nguyên\r\n';
  const cfg = await put(path.join(overrides.docsRoot, fileRel), Buffer.from(before, 'utf16le'));
  const configEdits = ['A', 'B'].map(key => ({ root: 'docs', fileRel, key, value: '8', format: 'ini-eq' }));
  await deploy('tune', [], { kind: 'config-tweak', configEdits });
  assert.equal(await fs.readFile(cfg, 'utf16le'), before.replace('1', '8').replace('2', '8'));
  await deploy('tool', [await stage('_tools/Overstrike/mods/mod', 'tool')], { kind: 'external-tool', targetSubdir: '_tools/Overstrike/mods' });
  const tool = path.join(overrides.vaultRoot, 'tools/Overstrike/mods/mod');
  assert.equal(await sha256File(tool), hash('tool'));
  assert.deepEqual(await fs.readdir(dir), []);
  await rollback();
  assert.equal(await fs.readFile(cfg, 'utf16le'), before);
  await missing(tool);
});

test('settings merge privately; raw Nexus key never serializes in a response', async t => {
  const { overrides } = await fixture(t);
  await saveSettings({ nexusApiKey: 'private-value' }, overrides);
  const saved = await saveSettings({ theme: 'light' }, overrides);
  assert.equal(saved.hasNexusApiKey, true);
  assert.equal((await readSettings(overrides)).nexusApiKey, 'private-value');
  assert.equal(JSON.stringify(saved).includes('private-value'), false);
});

test('inbox merges recent downloads; ZIP quarantined and inspected, raw cache verified on re-ingest', async t => {
  const { overrides, put } = await fixture(t);
  const { vaultRoot, inboxDir, quarantineDir, rawDir } = getVaultPaths(overrides);
  await fs.mkdir(vaultRoot);
  assert.deepEqual(await listInboxFiles(overrides), []);
  const recent = await put(path.join(overrides.downloadsDir, 'recent.pak'), 'pak');
  await fs.utimes(recent, new Date(), new Date(Date.now() - 120000));
  const stale = await put(path.join(overrides.downloadsDir, 'old.rar'), 'old');
  await fs.utimes(stale, 0, 0);
  await put(path.join(overrides.downloadsDir, 'skip.txt'), 'text');
  await put(path.join(overrides.downloadsDir, 'sub', 'nested.pak'), 'nested');
  const sourcePath = await put(path.join(inboxDir, 'gói.zip'), zip([['mod/data.pak', 'data'], ['mod/test.addon64', pe()]]));
  const entries = await listInboxFiles(overrides);
  assert.deepEqual(entries.map(f => f.source), ['inbox', 'downloads']);
  assert.equal(entries[0].fullPath, sourcePath);
  const result = await ingestLocalArchive({ sourcePath, overrides });
  assert.equal(result.sha256, await sha256File(sourcePath));
  assert.equal(result.rawDir, path.join(rawDir, result.sha256));
  assert.equal(result.extractedFiles.length, 2);
  assert.equal(result.safetyReport.length, 1);
  assert.deepEqual(result.safetyReport[0].pe, { valid: true, arch: 'x64', peTimestampUtc: new Date(1700000000000).toISOString() });
  const [quarantined] = await fs.readdir(quarantineDir);
  assert.equal(await sha256File(path.join(quarantineDir, quarantined, 'gói.zip')), result.sha256);
  const rawFile = path.join(result.rawDir, 'mod/data.pak');
  assert.equal(await sha256File(rawFile), hash('data'));
  await put(rawFile, 'modified');
  await assert.rejects(ingestLocalArchive({ sourcePath, overrides }), /SHA-256/);
  const single = await ingestLocalArchive({ sourcePath: recent, overrides });
  assert.equal(single.extractedFiles[0].sha256, hash('pak'));
});

test('PE header inspection recognizes x86, rejects truncated headers without reading out of range', async t => {
  const { root, put } = await fixture(t);
  const file = await put(path.join(root, 'header.bin'), pe(0x14c));
  const report = await inspectBinarySafety(file);
  assert.equal(report.pe.arch, 'x86');
  assert.equal(report.sha256, hash(pe(0x14c)));
  await put(file, 'MZ');
  assert.equal((await inspectBinarySafety(file)).pe.valid, false);
});
