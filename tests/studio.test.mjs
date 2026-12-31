import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { readGameManifest } from '../src/core/vault.mjs';
import { readStudioFleet, resolveStudioImagePath, runStudioAction } from '../src/core/studio.mjs';
import { createAppServer } from '../src/server.mjs';

const game = { game_id: 'sample-01', modforge_id: 'sample', title: 'Game QA', tier: 1, live_verdict: 'PENDING_LIVE', metrics: { mod_p10: 0 } };
const snapshot = { schema_version: 1, games: [game], nvdrs: { user_writable: false } };
const studio = 'games/pc_studio_uplift';
const qa = 'games/multi_game_qa';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yZ5kAAAAASUVORK5CYII=', 'base64');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'modforge studio '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const vaultRoot = path.join(root, 'vault');
  const gamesRoot = path.join(root, 'game library');
  const file = path.join(vaultRoot, studio, 'fleet_status.json');
  const script = path.join(vaultRoot, 'tools', 'pc_fleet_uplift.py');
  await Promise.all([studio, qa, 'tools'].map(dir => fs.mkdir(path.join(vaultRoot, dir), { recursive: true })));
  return { vaultRoot, gamesRoot, savesBackupRoot: path.join(root, 'saves'), file, script };
}

async function apiServer(t, studioExecFileFn) {
  const env = await fixture(t);
  const server = createAppServer({ overrides: env, checkDrs: false, studioExecFileFn });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/studio`;
  const post = (body, headers = {}) => fetch(`${url}/action`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
  return { ...env, url, post };
}

test('fleet: absent snapshot and tool are independent; no Python is required to read', async t => {
  const env = await fixture(t);
  assert.deepEqual(await readStudioFleet(env), { available: false, toolPresent: false, fleet: null });
  await assert.rejects(runStudioAction({ ...env, action: 'scan' }), { status: 503 });
  await fs.writeFile(env.script, '');
  assert.deepEqual(await readStudioFleet(env), { available: false, toolPresent: true, fleet: null });
  await fs.writeFile(env.file, JSON.stringify(snapshot));
  assert.deepEqual(await readStudioFleet(env), { available: true, toolPresent: true, fleet: snapshot });
  await fs.unlink(env.script);
  assert.deepEqual(await readStudioFleet(env), { available: true, toolPresent: false, fleet: snapshot });
});

test('fleet: reject broken JSON, invalid version, unsafe game records and ambiguous IDs', async t => {
  const env = await fixture(t);
  for (const data of ['{', null, {}, { ...snapshot, schema_version: 2 }, { ...snapshot, games: {} },
    ...[null, { ...game, game_id: '--all' }, { ...game, has_backup: 'false' }, { ...game, metrics: [] }, { ...game, metrics: { mod_p10: '0' } }]
      .map(item => ({ ...snapshot, games: [item] })), { ...snapshot, games: [game, game] }]) {
    await fs.writeFile(env.file, typeof data === 'string' ? data : JSON.stringify(data));
    const response = await readStudioFleet(env);
    assert.equal(response.available, false);
    assert.equal(response.fleet, null);
    assert.match(response.error, /fleet_status/);
  }
});

test('action: named allowlists, IDs and dryRun types are checked before exec', async t => {
  const env = await fixture(t);
  let calls = 0;
  const execFileFn = async () => { calls++; return { stdout: '{}' }; };
  for (const invalid of [
    { action: 'scan & other' }, { action: 'constructor' }, { action: ['verify'] }, { action: 'apply' },
    { action: 'verify' }, { action: 'revert' }, { gameId: '--all' }, { gameId: '../file' }, { gameId: null },
    { gameId: 'a;cmd' }, { gameId: 'a'.repeat(50) }, { gameId: 'A' }, { gameId: ['a'] }, { gameId: 'a\n' },
    { layers: 'dll' }, { layers: [] }, { layers: ['all', 'dlss'] }, { layers: ['dlss', '--dry-run'] },
    { layers: [['dlss']] }, { layers: null }, { preset: 'K;foo' }, { preset: 'k' }, { preset: ['J'] }, { dryRun: 'false' },
  ]) await assert.rejects(runStudioAction({ ...env, execFileFn, action: 'scan', ...invalid }), { status: 400 });
  assert.equal(calls, 0);
});

test('action: exact execFile argv, timeout and fresh on-disk snapshot after completion', async t => {
  const env = await fixture(t);
  await fs.writeFile(env.file, JSON.stringify({ ...snapshot, games: [] }));
  const execFileFn = async (program, args, options) => {
    assert.equal(program, 'python');
    assert.deepEqual(args, ['-B', '-X', 'utf8', env.script, '--mode', 'apply', '--games-root', env.gamesRoot,
      '--vault-root', env.vaultRoot, '--json', '--game', game.game_id, '--layers', 'dlss,nvdrs', '--preset', 'K', '--dry-run']);
    assert.equal(options.shell, false);
    assert.equal(options.timeout, 60_000);
    await fs.writeFile(env.file, JSON.stringify(snapshot));
    return { stdout: '{"ok":true,"changed":0}\r\n' };
  };
  const response = await runStudioAction({ ...env, action: 'apply', gameId: game.game_id,
    layers: ['dlss', 'nvdrs'], preset: 'K', dryRun: true, execFileFn });
  assert.deepEqual(response, { result: { ok: true, changed: 0 }, fleet: snapshot });
});

test('action: handles callback execFile, invalid stdout and timeouts without leaking paths', async t => {
  const env = await fixture(t);
  const run = execFileFn => runStudioAction({ ...env, action: 'nvdrs-probe', execFileFn });
  const data = await run((cmd, argv, opts, done) => done(null, '{"user_writable":false}', ''));
  assert.deepEqual(data, { result: { user_writable: false }, fleet: null });
  await assert.rejects(run(async () => ({ stdout: 'not JSON' })), { status: 502 });
  await assert.rejects(run(async () => { throw Object.assign(new Error(env.script), { killed: true }); }),
    error => error.status === 504 && !error.message.includes(env.script));
});

test('action: callback exit-1 JSON is preserved without forwarding Windows paths or stderr', async t => {
  const env = await fixture(t);
  const execFileFn = (cmd, args, opts, done) => done(Object.assign(new Error('private'), { code: 1 }),
    JSON.stringify({ ok: false, error: 'Backup missing: Z:\\private folder\\data' }), 'private stderr');
  const reply = await runStudioAction({ ...env, action: 'revert', gameId: game.game_id, execFileFn });
  assert.deepEqual(reply, { ok: false, error: 'Backup missing: [đã ẩn đường dẫn]', fleet: null });
});

test('image: both QA folders, nested paths and only PNG/JPG/WebP', async t => {
  const env = await fixture(t);
  for (const relPath of [`${studio}/ảnh 1.png`, `${qa}/full.png`, `${qa}/sample/crop.JPG`, `${studio}/detail.webp`]) {
    const file = path.join(env.vaultRoot, relPath);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, png);
    assert.equal(await resolveStudioImagePath({ ...env, relPath }), await fs.realpath(file));
  }
  await assert.rejects(resolveStudioImagePath({ ...env, relPath: `${studio}/missing.png` }), { status: 404 });
});

test('image: deny traversal, sibling paths, drives, UNC, streams and device names', async t => {
  const env = await fixture(t);
  for (const relPath of [null, '', '../secret.png', '/games/pc_studio_uplift/x.png', 'Z:\\x.png', 'Z:x.png',
    '\\\\host\\share\\x.png', `${studio}/../other/x.png`, `${qa}\\..\\x.png`, `${qa}/sub/../x.png`,
    `${qa}_extra/x.png`, `${qa}/x.svg`, `${qa}/x.jpeg`, `${qa}/x.png:stream.jpg`, `${qa}/NUL.png`,
    `${qa}/test.png\0.jpg`, `${studio}/.. /x.png`, 'games/other/a.png']) {
    await assert.rejects(resolveStudioImagePath({ ...env, relPath }), { status: 403 });
  }
});

test('image: canonical path rejects a symlink or junction even at the allowed directory itself', async t => {
  const env = await fixture(t);
  await fs.mkdir(env.gamesRoot);
  await fs.writeFile(path.join(env.gamesRoot, 'outside.png'), png);
  await fs.rmdir(path.join(env.vaultRoot, qa));
  for (const folder of [`${studio}/alias`, qa]) {
    await fs.symlink(env.gamesRoot, path.join(env.vaultRoot, folder), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(resolveStudioImagePath({ ...env, relPath: `${folder}/outside.png` }), { status: 403 });
  }
});

test('API: an external manifest cannot hide the library or become a writable ModForge manifest', async t => {
  const env = await apiServer(t);
  const id = 'uncharted-lot';
  const folder = path.join(env.vaultRoot, 'games', id);
  const file = path.join(folder, 'MOD_MANIFEST.json');
  const external = JSON.stringify({ calibration: { renodx: true } });
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(file, external);
  const response = await fetch(new URL('/api/games', env.url));
  assert.equal(response.status, 200);
  const { ok, games } = await response.json();
  assert.equal(ok, true);
  const affected = games.find(g => g.catalog.id === id);
  assert.deepEqual(affected.manifest, {
    schema: 1, gameId: id, installedMods: [], revision: 0, createdDirs: [], manifestError: 'MOD_MANIFEST.json không hợp lệ.',
  });
  assert.ok(affected.slots.length);
  assert.ok(games.some(g => g.catalog.id !== id && !g.manifest?.manifestError));
  assert.equal(games.filter(g => g.manifest?.manifestError).length, 1);
  assert.equal(await fs.readFile(file, 'utf8'), external);
  await assert.rejects(readGameManifest(id, env), /MOD_MANIFEST/);
});

test('API: exit 1 reports a structured rejection and a fresh snapshot, never stderr or private paths', async t => {
  const env = await apiServer(t, async () => {
    await fs.writeFile(env.file, JSON.stringify(snapshot));
    const error = `NVDRS denied: ${env.script}\nprivate diagnostic`;
    throw Object.assign(new Error('private launch command'), {
      code: 1, stdout: JSON.stringify({ ok: false, error, debug: 'private field' }), stderr: 'private stderr',
    });
  });
  const response = await env.post({ action: 'apply', gameId: game.game_id });
  assert.equal(response.status, 422);
  const payload = await response.json();
  assert.deepEqual(Object.keys(payload).sort(), ['error', 'fleet', 'ok']);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /NVDRS denied/);
  assert.doesNotMatch(payload.error, /private|[\\/]|pc_fleet_uplift|modforge studio/i);
  assert.deepEqual(payload.fleet, snapshot);
});

test('API: real launch failures and malformed exit-1 messages remain HTTP 502', async t => {
  const failures = [
    { code: 'ENOENT', stdout: '{"ok":false,"error":"private diagnostic"}' },
    { code: 1, stdout: 'private diagnostic' }, { code: 1, stdout: '{"ok":true}' },
    { code: 1, stdout: '{"ok":false,"error":{"path":"private"}}' },
  ];
  const { post } = await apiServer(t, async () => { throw Object.assign(new Error('private'), failures.shift()); });
  while (failures.length) {
    const response = await post({ action: 'scan' });
    assert.equal(response.status, 502);
    assert.doesNotMatch(await response.text(), /private/);
  }
});

test('UI: one-click apply sends supported file layers only, with a DLSS fallback', async () => {
  // Run the actual click handler with a recording transport, without a browser or a real tool.
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const handler = source.match(/^function studioAction\(action, game\) \{[\s\S]*?^\}/m)[0];
  const sent = [];
  const apply = runInNewContext(`(${handler})`, {
    studioBusy: false, studioActions: { apply: 'Apply' }, studioStatus: {}, write: task => task(),
    api: async (url, body) => { sent.push(JSON.parse(JSON.stringify(body))); return { result: { ok: true } }; },
    renderStudio() {}, toast() {},
  });
  for (const layers_supported of [['dlss', 'nvdrs', 'renodx'], ['nvdrs', 'framegen'], ['nvdrs'], [], undefined]) {
    await apply('apply', { ...game, layers_supported });
  }
  assert.deepEqual(sent.map(body => body.layers), [['dlss', 'renodx'], ['framegen'], ['dlss'], ['dlss'], ['dlss']]);
  assert.ok(sent.every(body => body.gameId === game.game_id && body.preset === 'recommended'));
});

test('UI: NVDRS distinguishes untested save access from a verified read-only or writable profile', async () => {
  const source = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const handler = source.match(/^function studioNvdrsStatus\(nvdrs\) \{[\s\S]*?^\}/m)[0];
  const status = runInNewContext(`(${handler})`);
  for (const probe_rc of [undefined, {}, { save_rc: null }]) {
    assert.equal(status({ user_writable: false, probe_rc })[0], 'NVDRS · Chưa xác minh quyền lưu');
  }
  assert.equal(status({ user_writable: false, probe_rc: { save_rc: -1 } })[0], 'NVDRS · Chỉ đọc');
  assert.equal(status({ user_writable: true, probe_rc: { save_rc: 0 } })[0], 'NVDRS · Ghi được');
});

test('API: fleet unavailable is HTTP 200, then reflects the v1 snapshot', async t => {
  const { url, file } = await apiServer(t);
  const read = async () => {
    const res = await fetch(`${url}/fleet`);
    assert.equal(res.status, 200);
    return res.json();
  };
  assert.deepEqual(await read(), { ok: true, available: false, toolPresent: false, fleet: null });
  await fs.writeFile(file, JSON.stringify(snapshot));
  assert.deepEqual((await read()).fleet, snapshot);
  await fs.writeFile(file, '{');
  assert.equal((await read()).available, false);
});

test('API: Host, CSRF, JSON media type and action validation prevent execution', async t => {
  let calls = 0;
  const { url, post } = await apiServer(t, async () => { calls++; return { stdout: '{}' }; });
  const status = (route, options) => new Promise((resolve, reject) => {
    const req = http.request(url + route, options, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(await status('/fleet', { headers: { Host: 'external.invalid' } }), 403);
  assert.equal(await status('/action', { method: 'POST' }), 415);
  for (const [headers, expected] of [[{ Origin: 'https://external.invalid' }, 403], [{ 'Sec-Fetch-Site': 'cross-site' }, 403],
    [{ 'Content-Type': 'text/plain' }, 415], [{ 'Content-Type': 'application/jsonp' }, 415]]) {
    assert.equal((await post({ action: 'scan' }, headers)).status, expected);
  }
  assert.equal((await post({ action: 'verify', gameId: '../bad' })).status, 400);
  assert.equal((await post(null)).status, 400);
  assert.equal(calls, 0);
});

test('API: action cannot override server paths or runner, response contains fresh fleet', async t => {
  let args;
  const env = await apiServer(t, async (cmd, argv) => {
    args = argv;
    await fs.writeFile(env.file, JSON.stringify(snapshot));
    return { stdout: '{"scanned":1}' };
  });
  const res = await env.post({ action: 'scan', gamesRoot: 'other', vaultRoot: 'other', execFileFn: 'other' });
  assert.equal(res.status, 200);
  assert.deepEqual(args, ['-B', '-X', 'utf8', env.script, '--mode', 'scan', '--games-root', env.gamesRoot, '--vault-root', env.vaultRoot, '--json']);
  assert.deepEqual(await res.json(), { ok: true, result: { scanned: 1 }, fleet: snapshot });
});

test('API: prevents concurrent writes and releases the action lock after tool failure', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let calls = 0;
  const { post } = await apiServer(t, async () => {
    if (++calls > 1) return { stdout: '{}' };
    started.resolve();
    await finish.promise;
    throw new Error('private tool diagnostic');
  });
  const first = post({ action: 'verify', gameId: game.game_id });
  await started.promise;
  try {
    assert.equal((await post({ action: 'revert', gameId: game.game_id })).status, 409);
  } finally { finish.resolve(); }
  const response = await first;
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /private tool diagnostic/);
  assert.equal((await post({ action: 'scan' })).status, 200);
  assert.equal(calls, 2);
});

test('API: streams images with nosniff; forbidden and missing paths are distinct', async t => {
  const { url, vaultRoot } = await apiServer(t);
  const image = name => fetch(`${url}/image?path=${encodeURIComponent(name)}`);
  const name = `${qa}/full & crop.png`;
  await fs.writeFile(path.join(vaultRoot, name), png);
  const res = await image(name);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), png);
  assert.equal((await image(`${qa}/../private.png`)).status, 403);
  assert.equal((await image(`${studio}/missing.png`)).status, 404);
});

test('public code: no unsafe DOM sink, personal profile path or machine name; no fixed games path in Studio changes', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  for (const dir of ['src', 'public']) {
    for (const rel of await fs.readdir(path.join(root, dir), { recursive: true })) {
      if (!/\.(?:m?js|css|html|json|svg)$/i.test(rel)) continue;
      const source = await fs.readFile(path.join(root, dir, rel), 'utf8');
      assert.doesNotMatch(source, /(?:[a-z]:[\\/]+users[\\/]+[^\\/\s]+|\bDESKTOP-[a-z0-9]{7,}\b)/i, rel);
      if (dir === 'public' || ['studio.mjs', 'server.mjs'].includes(path.basename(rel))) {
        assert.doesNotMatch(source, /\b[a-z]:[\\/]+games\b/i, rel);
      }
      if (rel === 'app.js') assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/i);
    }
  }
});
