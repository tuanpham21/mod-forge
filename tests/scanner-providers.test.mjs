import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import sync from 'node:fs';
import path from 'node:path';
import { getCatalogById } from '../src/data/catalog.mjs';
import { inspectPeFile, scanGame, scanAllGames } from '../src/core/scanner.mjs';
import { MONITORED_SLOTS, computeSlotMap, evaluateRecipeCompatibility as evaluate } from '../src/core/slots.mjs';
import {
  browseGameMods, getNexusModFiles, resolveGithubReleaseAsset, searchAllProviders, searchGithubMods, searchNexusMods,
} from '../src/core/providers.mjs';

const timestamp = '2025-01-02T03:04:05.000Z';
function pe(machine) {
  const data = Buffer.alloc(8192);
  data.write('MZ');
  data.writeUInt32LE(128, 60);
  data.write('PE\0\0', 128);
  data.writeUInt16LE(machine, 132);
  data.writeUInt32LE(Date.parse(timestamp) / 1000, 136);
  return data;
}

// The entire filesystem fixture lives in RAM; no temporary games, binaries or saves on disk.
function mockPe(t, files) {
  t.mock.method(sync, 'openSync', file => {
    if (!files.has(file)) throw new Error('missing');
    return files.get(file);
  });
  t.mock.method(sync, 'readSync', (data, buffer, offset, length, position) => {
    assert.ok(length > 0 && length <= 4096);
    return data.copy(buffer, offset, position, position + length);
  });
  t.mock.method(sync, 'fstatSync', data => ({ size: data.length }));
  t.mock.method(sync, 'closeSync', () => {});
}

for (const [machine, arch] of [[0x8664, 'x64'], [0x014c, 'x86']]) {
  test(`PE ${arch}: UTC timestamp from header and size from stat`, t => {
    mockPe(t, new Map([['game.exe', pe(machine)]]));
    assert.deepEqual(inspectPeFile('game.exe'), { valid: true, arch, peTimestampUtc: timestamp, sizeBytes: 8192 });
  });
}

test('Missing, truncated, invalid PE signature and out-of-range e_lfanew are safe', t => {
  const badOffset = pe(0x8664);
  badOffset.writeUInt32LE(0xfffffff0, 60);
  const badSignature = pe(0x014c);
  badSignature[130] = 1;
  const files = new Map([['text', Buffer.alloc(128)], ['short', Buffer.from('MZ')], ['offset', badOffset], ['sig', badSignature]]);
  mockPe(t, files);
  for (const file of ['missing', ...files.keys()]) {
    assert.deepEqual(inspectPeFile(file), { valid: false, arch: null, peTimestampUtc: null, sizeBytes: 0 });
  }
});

test('Parallel scan: render directory, drivers, upscalers, build, TOC, saves and traversal limits', async t => {
  const gamesRoot = path.resolve('virtual');
  const root = path.join(gamesRoot, 'Game');
  const name = rel => path.join(root, rel);
  const exe = 'bin/render.exe';
  const files = new Map([exe, 'Launcher.exe', 'dbghelp.dll', 'bin/DXGI.dll', 'bin/Randgrid.sys',
    'Engine/Binaries/ThirdParty/version.dll', 'Engine/Binaries/ThirdParty/sl.dlss.dll',
    'nvngx_dlssg.dll', 'libxess.dll', 'amd_fidelityfx_dx12.dll', 'ffx_fsr2.dll',
    'asset_archive/toc', 'asset_archive/toc.bak', 'asset_archive/unused.exe', 'Data/unused.exe',
    'Marvels_Spider_Man_Remastered_Update12/setup.exe', 'zone/unused.sys', 'main/skip.exe',
    'a/b/c/d/e/f/g/h/deep.sys', 'a/b/c/d/e/f/g/h/i/skip.sys', 'save/a.sav', 'save/sub/b.sav',
  ].map(rel => [name(rel), pe(rel === exe ? 0x8664 : 0x014c)]));
  files.set(name('.build.info'), Buffer.from('Active!DEC:1|Version!STRING:0\r\n0|1.0\r\n1|2.3.4\r\n'));
  const dirs = new Set();
  for (const file of files.keys()) {
    for (let dir = path.dirname(file); dir !== gamesRoot; dir = path.dirname(dir)) dirs.add(dir);
  }
  const entry = file => ({ name: path.basename(file), isDirectory: () => dirs.has(file), isFile: () => files.has(file),
    size: files.get(file)?.length, mtime: new Date(timestamp) });
  const visited = [];
  mockPe(t, files);
  t.mock.method(fs, 'lstat', async file => entry(file));
  t.mock.method(fs, 'statfs', async () => ({ bavail: 2 ** 20, bsize: 4096 }));
  t.mock.method(fs, 'open', async file => ({ read: async buffer => ({ buffer, bytesRead: files.get(file).copy(buffer) }), close: async () => {} }));
  t.mock.method(fs, 'readdir', async dir => {
    visited.push(dir);
    return [...dirs, ...files.keys()].filter(file => path.dirname(file) === dir).map(entry);
  });
  const game = { id: 'test', folder: 'Game', renderExeRel: 'bin\\render.exe', savePaths: [
    { id: 'save', path: '{GAME}\\save' }, { id: 'one', path: '{GAME}\\asset_archive\\toc' },
    ...['DOCS', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE'].map(id => ({ id, path: `{${id}}\\absent` })),
  ] };
  const options = { gamesRoot, checkGpu: false, checkDrs: false };
  const all = await scanAllGames([game, { id: 'absent', folder: 'Absent' }], options);
  assert.equal(all.diskFreeGb, 4);
  assert.equal(all.games.absent.exists, false);
  assert.deepEqual(all.drsProfiles, {});
  assert.deepEqual(all.gpus, []);
  const scan = all.games.test;
  assert.deepEqual(scan.executables.map(e => e.arch), ['x64', 'x86']);
  assert.deepEqual(scan.proxyDlls.map(d => d.name).sort(), ['DXGI.dll', 'dbghelp.dll']);
  assert.deepEqual(scan.kernelDrivers.map(d => d.name).sort(), ['Randgrid.sys', 'deep.sys']);
  assert.equal(scan.upscalers.length, 5);
  assert.equal(scan.hasToc && scan.hasTocBak, true);
  assert.equal(scan.buildInfo, '2.3.4');
  assert.deepEqual(scan.saveLocations.map(s => s.fileCount), [2, 1, 0, 0, 0, 0]);
  assert.ok(scan.saveLocations.every(s => !s.resolvedPath.includes('{')));
  assert.ok(!visited.includes(name('asset_archive')));
  const alternate = await scanGame({ ...game, renderExeRel: 'Engine/Binaries/ThirdParty/real.exe' }, options);
  assert.ok(alternate.proxyDlls.some(d => d.name === 'version.dll'));
});

const wukong = getCatalogById('black-myth-wukong');
const proxy = (relPath, owner = 'vanilla-or-launcher') => ({ relPath, name: path.win32.basename(relPath), owner, sizeBytes: 42 });
const request = (proxySlot, kind = 'proxy-dll') => ({ id: 'new', name: 'New', tier: 'tier1', install: { kind, proxySlot } });

for (const [id, file] of [['black-myth-wukong', 'b1\\Binaries\\Win64\\version.dll'], ['cod-mw-2019', 'd3d12.dll'],
  ['cod-mw-2019', 'bink2w64.dll'], ['cod-mw-2019', 'dbghelp.dll']]) {
  test(`${id}: existing ${file} locks slot independently of skip tier`, () => {
    const game = getCatalogById(id);
    const scan = { proxyDlls: [proxy(file)] };
    const slot = scan.proxyDlls[0].name;
    const slots = computeSlotMap(game, scan, null);
    assert.deepEqual(slots.map(s => s.slot), MONITORED_SLOTS);
    const record = slots.find(s => s.slot === slot);
    assert.equal(record.status, 'occupied-vanilla');
    assert.equal(record.locked, true);
    const result = evaluate(game, request(slot.toUpperCase()), scan, null);
    assert.equal(result.verdict, 'BLOCK');
    assert.deepEqual(result.slotConflict, { slot, currentOwner: record.ownerName });
  });
}

test('MW3 blocks x64 on x86, even if only one of the catalog and primary EXE mismatches', () => {
  const game = getCatalogById('cod-mw3-2011');
  const recipe = { install: { requiredArch: 'x64' } };
  assert.equal(evaluate(game, recipe, {}).verdict, 'BLOCK');
  const scan = { executables: [{ relPath: 'launcher.exe', arch: 'x64' }, { relPath: 'IW5SP.EXE', arch: 'x86' }] };
  assert.equal(evaluate({ ...game, arch: 'x64' }, recipe, scan).verdict, 'BLOCK');
});

for (const [id, relPath] of [['callisto-protocol', 'TheCallistoProtocol/Binaries/Win64/dxgi.dll'], ['cod-mw3-2011', 'd3d9.dll']]) {
  test(`${id}: only ReShade add-ons can share the installed ReShade proxy`, () => {
    const game = getCatalogById(id);
    const scan = { proxyDlls: [proxy(relPath)] };
    const manifest = { installedMods: [{ modId: game.recipes[0].id, files: [{ relPath: relPath.replaceAll('/', '\\').toUpperCase() }] }] };
    const slot = path.win32.basename(relPath);
    const addon = id === 'callisto-protocol' ? game.recipes[1] : request(slot, 'reshade-addon');
    assert.equal(computeSlotMap(game, scan, manifest).find(s => s.slot === slot).status, 'occupied-mod');
    assert.deepEqual(evaluate(game, addon, scan, manifest), { verdict: 'ALLOW', reasonsVi: [], slotConflict: null });
    assert.equal(evaluate(game, request(slot), scan, manifest).verdict, 'BLOCK');
    manifest.installedMods[0].modId = 'other-proxy';
    assert.equal(evaluate(game, addon, scan, manifest).verdict, 'BLOCK');
  });
}

test('A ReShade claim in another directory cannot authorize replacing a launcher DLL', () => {
  const scan = { proxyDlls: [proxy('dxgi.dll'), proxy('b1/Binaries/Win64/dxgi.dll')] };
  const manifest = { installedMods: [{ name: 'ReShade', files: [{ relPath: 'b1/Binaries/Win64/dxgi.dll' }] }] };
  assert.equal(evaluate(wukong, request('dxgi.dll', 'reshade-addon'), scan, manifest).verdict, 'BLOCK');
});

test('Wukong Minimap and UE4SS cannot share dwmapi.dll', () => {
  const relPath = 'b1/Binaries/Win64/dwmapi.dll';
  const manifest = { installedMods: [{ name: 'Minimap', files: [{ relPath }] }] };
  const result = evaluate(wukong, { ...request('dwmapi.dll'), name: 'UE4SS' }, { proxyDlls: [proxy(relPath, 'modforge')] }, manifest);
  assert.equal(result.verdict, 'BLOCK');
  assert.match(result.reasonsVi[0], /Minimap.*UE4SS/);
});

test('Randgrid.sys blocks only recipes disallowed with a kernel driver', () => {
  const game = getCatalogById('cod-mw2-2022');
  const scan = { kernelDrivers: [{ name: 'Randgrid.sys' }] };
  const result = evaluate(game, { install: { allowedOnKernelDriver: false } }, scan);
  assert.equal(result.verdict, 'BLOCK');
  assert.match(result.reasonsVi[0], /Randgrid/);
  assert.equal(evaluate(game, { install: { allowedOnKernelDriver: true } }, scan).verdict, 'ALLOW');
});

test('MW2 CR: skip, h2-mod size mismatch and experimental warning are independent', () => {
  const game = getCatalogById('cod-mw2-cr');
  const [hdr, skip] = game.recipes;
  const scan = { executables: [{ relPath: 'MW2CR.exe', sizeBytes: 14_803_528 }] };
  assert.ok(evaluate(game, skip, scan).reasonsVi.includes(skip.skipReasonVi));
  const recipe = { ...skip, tier: 'tier1' };
  assert.equal(evaluate(game, recipe, scan).verdict, 'BLOCK');
  scan.executables[0].sizeBytes = 14_803_144;
  assert.equal(evaluate(game, recipe, scan).verdict, 'ALLOW');
  assert.equal(evaluate(game, hdr, scan).verdict, 'WARN');
});

const release = { tag_name: 'v1', published_at: '2024-04-01T00:00:00Z', html_url: 'https://github.com/org/test/releases/tag/v1',
  assets: [{ name: 'mod.addon64', browser_download_url: 'https://github.com/org/test/releases/download/v1/mod.addon64', size: 71, digest: 'sha256:abcd' }] };

test('GitHub: encoded tag, regex selection, in-flight coalescing and 5-minute TTL', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(release));
  const options = { repo: 'org/test', tag: 'snap/test', assetPattern: '\\.addon64$' };
  const [a, b] = await Promise.all([resolveGithubReleaseAsset(options), resolveGithubReleaseAsset(options)]);
  assert.deepEqual(a, b);
  assert.deepEqual(a, { ok: true, repo: options.repo, tagName: 'v1', publishedAt: release.published_at,
    assetName: 'mod.addon64', downloadUrl: release.assets[0].browser_download_url, sizeBytes: 71, htmlUrl: release.html_url, digest: 'sha256:abcd' });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.match(url, /releases\/tags\/snap%2Ftest$/);
  assert.equal(init.headers['User-Agent'], 'ModForge-Local/1.0');
  assert.ok(init.signal instanceof AbortSignal);
  now += 299999;
  assert.equal((await resolveGithubReleaseAsset({ ...options, assetPattern: 'missing' })).ok, false);
  assert.equal(fetch.mock.callCount(), 1);
  now++;
  await resolveGithubReleaseAsset(options);
  assert.equal(fetch.mock.callCount(), 2);
});

test('GitHub: missing tag falls back to ten recent releases without substituting another version', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => url.endsWith('per_page=10')
    ? Response.json([{ ...release, tag_name: 'v2' }, release]) : new Response(null, { status: 404 }));
  const result = await resolveGithubReleaseAsset({ repo: 'org/fallback', tag: 'v1', assetPattern: 'mod' });
  assert.equal(result.tagName, 'v1');
  assert.match(fetch.mock.calls[1].arguments[0], /\/releases\?per_page=10$/);
});

test('GitHub: a missing snapshot can use a recent matching asset, a missing pinned version cannot', async t => {
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('per_page=10')
    ? Response.json([{ tag_name: 'other', assets: [] }, release]) : new Response(null, { status: 404 }));
  const options = { repo: 'org/floating', assetPattern: '\\.addon64$' };
  assert.equal((await resolveGithubReleaseAsset({ ...options, tag: 'snapshot' })).tagName, 'v1');
  assert.equal((await resolveGithubReleaseAsset({ ...options, tag: 'v2.1' })).ok, false);
});

test('Multi-source results: public Nexus search, GitHub release and homepage, primary EXE age', async t => {
  const game = getCatalogById('callisto-protocol');
  const liveScan = { executables: [{ relPath: 'launcher.exe', peTimestampUtc: '2000-01-01' },
    { relPath: game.renderExeRel.replaceAll('\\', '/'), peTimestampUtc: timestamp }] };
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/graphql')) return Response.json({ data: { mods: { nodes: [{ modId: 34, name: 'HDR', author: 'A',
      summary: 'Demo', endorsements: 3, downloads: 12, version: '1', updatedAt: '2024-05-01' }] } } });
    if (url.includes('search/repositories')) return Response.json({ items: [
      { full_name: 'org/hdr', name: 'HDR', owner: { login: 'dev' }, stargazers_count: 15 },
      { full_name: 'org/site', html_url: 'https://github.com/org/site', updated_at: '2026-01-01' },
    ] });
    if (url.includes('org/hdr/releases')) return Response.json(release);
    return new Response(null, { status: 404 });
  });
  const results = await searchAllProviders({ query: 'HDR', gameEntry: game, liveScan, apiKey: 'test-only' });
  const nexus = results.find(i => i.source === 'nexus');
  const github = results.filter(i => i.source === 'github');
  assert.ok(results.some(i => i.source === 'curated' && i.externalId === 'callisto-renodx-hdr'));
  assert.equal(nexus.downloadMode, 'nexus-free-browser');
  assert.equal(nexus.pageUrl, 'https://www.nexusmods.com/callistoprotocol/mods/34');
  assert.equal(nexus.compatibilityHint, 'OLDER_THAN_EXE');
  assert.match(nexus.compatibilityNoteVi, /không tương thích/);
  assert.equal(github[0].compatibilityHint, 'OLDER_THAN_EXE');
  assert.equal(github[0].directUrl, release.assets[0].browser_download_url);
  assert.equal(github[1].compatibilityHint, 'OK');
  assert.equal(github[1].directUrl, null);
  const calls = fetch.mock.calls.map(c => c.arguments);
  const body = JSON.parse(calls.find(([url]) => url.endsWith('/graphql'))[1].body);
  assert.deepEqual(body.variables, { domain: game.nexusDomain, name: 'HDR' });
  assert.match(body.query, /gameDomainName.*WILDCARD.*endorsements.*DESC.*count: 15/s);
  assert.ok(calls.every(([, init]) => !init.headers.apikey));
  const params = new URL(calls.find(([url]) => url.includes('/search/'))[0]).searchParams;
  assert.match(params.get('q'), /The Callisto Protocol.*HDR/);
  assert.equal(params.get('per_page'), '8');
});

test('Nexus v1: only REST receives the key and its cache is scoped to that key', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ files: [{ file_id: 6 }] }));
  assert.equal((await getNexusModFiles('game', 14)).ok, false);
  assert.equal(fetch.mock.callCount(), 0);
  const result = await getNexusModFiles('game', 14, { apiKey: 'key-one' });
  assert.equal(result.ok, true);
  assert.equal(result.filesUrl, 'https://www.nexusmods.com/game/mods/14?tab=files');
  assert.deepEqual(result.files, [{ file_id: 6 }]);
  await getNexusModFiles('game', 14, { apiKey: 'key-two' });
  assert.equal(fetch.mock.callCount(), 2);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, 'https://api.nexusmods.com/v1/games/game/mods/14/files.json');
  assert.equal(init.headers.apikey, 'key-one');
  assert.equal(init.redirect, 'error');
});

test('HTTP 403/429, GraphQL errors and offline searches preserve curated results and allow retry', async t => {
  const replies = [new Response(null, { status: 403 }), new Response(null, { status: 429 }), Response.json({ errors: [{ message: 'offline' }] })];
  t.mock.method(globalThis, 'fetch', async () => {
    if (replies.length) return replies.shift();
    throw new Error('Network down');
  });
  for (const status of [403, 429, null, null]) {
    const result = await searchNexusMods('map', wukong);
    assert.equal(result.ok, false);
    assert.deepEqual(result.items, []);
    if (status) assert.ok(result.error.includes(String(status)));
  }
  assert.deepEqual(await searchGithubMods('map', wukong), []);
  const results = await searchAllProviders({ query: 'minimap', gameEntry: wukong });
  assert.deepEqual(results.map(i => i.externalId), ['wukong-minimap-1434']);
  assert.equal(results[0].compatibilityHint, 'CHECK_MANUALLY');
});

test('browseGameMods: returns full paginated Nexus catalog with validated thumbnails, SFW filter and recipe matching', async t => {
  const game = getCatalogById('callisto-protocol');
  const liveScan = { executables: [{ relPath: game.renderExeRel.replaceAll('\\', '/'), peTimestampUtc: '2023-10-14T00:00:00Z' }], kernelDrivers: [] };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: {
      mods: {
        totalCount: 40,
        nodes: [
          {
            modId: 34, name: 'FOV & HUD Fix', author: 'Modder', summary: '32:9 fix', version: '1.2',
            updatedAt: '2024-01-10T00:00:00Z', endorsements: 250, downloads: 8000,
            pictureUrl: 'https://staticdelivery.nexusmods.com/mods/4963/images/thumbnails/34/34.jpg',
            adult: false, modCategory: { name: 'Visuals' },
          },
          {
            modId: 99, name: 'Untrusted Img', author: 'X', summary: 'Old mod', version: '0.9',
            updatedAt: '2022-12-10T00:00:00Z', endorsements: 5, downloads: 50,
            pictureUrl: 'https://evil.example.com/pixel.png',
            adult: false, modCategory: { name: 'Misc' },
          },
        ],
      },
    },
  }));
  const res = await browseGameMods({ gameEntry: game, liveScan, sort: 'downloads', offset: 0, count: 24, includeAdult: false });
  assert.equal(res.totalNexusCount, 40);
  assert.equal(res.hasMore, true);
  assert.equal(res.nextOffset, 2);
  assert.equal(res.items[0].matchedRecipeId, 'callisto-fov-hud-34');
  assert.equal(res.items[0].compatibilityHint, 'OK');
  assert.equal(res.items[0].pictureUrl, 'https://staticdelivery.nexusmods.com/mods/4963/images/thumbnails/34/34.jpg');
  assert.equal(res.items[1].pictureUrl, null);
  assert.equal(res.items[1].compatibilityHint, 'OLDER_THAN_EXE');
  const body = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.match(body.query, /adultContent: \[\{value: false, op: EQUALS\}\]/);
  assert.match(body.query, /downloads: \{ direction: DESC \}/);
});
