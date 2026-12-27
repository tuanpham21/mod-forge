import { hash } from 'node:crypto';
import { win32 as path } from 'node:path';

const GITHUB = 'https://api.github.com';
const NEXUS = 'https://api.nexusmods.com';
const TTL = 5 * 60_000;
const cache = new Map();

// Share in-flight requests, but never retain rejected requests or raw API keys.
async function json(url, { body, apiKey } = {}) {
  const key = `${url}\n${body || ''}\n${apiKey ? hash('sha256', apiKey) : ''}`;
  const now = Date.now();
  for (const [id, item] of cache) if (item.until <= now) cache.delete(id);
  if (cache.has(key)) return cache.get(key).promise;
  const headers = { 'User-Agent': 'ModForge-Local/1.0', Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (apiKey) headers.apikey = apiKey;
  const promise = (async () => {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', headers, body, signal: AbortSignal.timeout(10000),
      redirect: apiKey ? 'error' : 'follow',
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    const result = await response.json();
    if (result?.errors?.length) throw new Error('GraphQL');
    return result;
  })();
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, { promise, until: now + TTL });
  try {
    return await promise;
  } catch (error) {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw error;
  }
}

function errorText(error) {
  if (error.status) return `HTTP ${error.status}`;
  if (error.name === 'TimeoutError') return 'Quá thời gian chờ 10 giây.';
  return 'Không thể lấy dữ liệu từ nguồn này.';
}

const validRepo = repo => /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split('/').some(p => p === '.' || p === '..');
const releaseUrl = repo => `${GITHUB}/repos/${repo}/releases`;

export async function resolveGithubReleaseAsset({ repo, tag = 'latest', assetPattern }) {
  if (!validRepo(repo)) return { ok: false, repo, error: 'Tên kho GitHub không hợp lệ.' };
  try {
    const pattern = new RegExp(assetPattern || '.', 'i');
    const base = releaseUrl(repo);
    let releases;
    try {
      releases = [await json(`${base}/${tag === 'latest' ? 'latest' : 'tags/' + encodeURIComponent(tag)}`)];
    } catch (error) {
      if (error.status !== 404) throw error;
      const recent = (await json(`${base}?per_page=10`)).filter(r => !r.draft);
      const normalizeTag = value => value.toLowerCase().replace(/^v(?=\d)/, '');
      const matching = recent.filter(r => normalizeTag(r.tag_name) === normalizeTag(tag));
      // Only floating tags can fall back across versions. Never substitute a pinned binary.
      releases = matching.length || /^v?\d/i.test(tag) ? matching : recent;
    }
    for (const release of releases) {
      const asset = release.assets?.find(a => a.browser_download_url && pattern.test(a.name));
      if (!asset) continue;
      return {
        ok: true, repo, tagName: release.tag_name, publishedAt: release.published_at ?? null,
        assetName: asset.name, downloadUrl: asset.browser_download_url, sizeBytes: asset.size ?? 0,
        htmlUrl: release.html_url || `https://github.com/${repo}/releases`, digest: asset.digest ?? null,
      };
    }
    return { ok: false, repo, error: `Không có tệp phù hợp với bản ${tag}.` };
  } catch (error) {
    return { ok: false, repo, error: errorText(error) };
  }
}

function item(fields) {
  return {
    author: '', summary: '', version: null, updatedAt: null, endorsements: 0, downloads: 0,
    pictureUrl: null, category: null, adult: false, matchedRecipeId: null,
    downloadMode: 'ghd-direct', directUrl: null, compatibilityHint: 'CHECK_MANUALLY',
    compatibilityNoteVi: 'Kiểm tra phiên bản game và yêu cầu của mod trước khi cài.',
    ...fields,
  };
}

function safeNexusPicture(value) {
  if (typeof value !== 'string' || !value) return null;
  try {
    const u = new URL(value);
    if (u.protocol === 'https:' && (u.hostname === 'staticdelivery.nexusmods.com' || u.hostname === 'images.nexusmods.com')) {
      return u.toString();
    }
  } catch {}
  return null;
}

export async function searchGithubMods(query, gameEntry) {
  const gameName = gameEntry.displayName.replaceAll('"', '').trim();
  const q = `"${gameName}" ${(query || '').trim() || 'mod'}`;
  const params = new URLSearchParams({ q, sort: 'stars', order: 'desc', per_page: '8' });
  try {
    const data = await json(`${GITHUB}/search/repositories?${params}`);
    return await Promise.all(data.items.slice(0, 8).map(async repo => {
      const id = repo.full_name;
      // A repository can exist without any release. In that case link only to its page.
      const release = validRepo(id) ? await json(`${releaseUrl(id)}/latest`).catch(() => null) : null;
      const asset = release?.assets?.find(a => a.browser_download_url);
      return item({
        source: 'github', externalId: id, name: repo.name || id, author: repo.owner?.login || '',
        summary: repo.description || '', version: release?.tag_name ?? null,
        updatedAt: release?.published_at || repo.updated_at || repo.pushed_at || null,
        endorsements: repo.stargazers_count ?? 0, downloads: asset?.download_count ?? 0,
        pageUrl: release?.html_url || repo.html_url || `https://github.com/${id}`,
        directUrl: asset?.browser_download_url ?? null,
      });
    }));
  } catch {
    return [];
  }
}

const nexusPage = (domain, id) => `https://www.nexusmods.com/${domain}/mods/${id}`;

export async function searchNexusMods(query, gameEntry, { apiKey } = {}) {
  const domain = gameEntry.nexusDomain;
  if (!domain) return [];
  // Public GraphQL never needs the v1 REST key. WILDCARD performs substring matching itself.
  const name = (query || '').trim();
  const operation = `query SearchMods($domain: String!${name ? ', $name: String!' : ''}) {
    mods(filter: {
      gameDomainName: [{value: $domain, op: EQUALS}]
      ${name ? 'name: [{value: $name, op: WILDCARD}]' : ''}
    }, sort: {endorsements: {direction: DESC}}, count: 15) {
      nodes { modId name author summary version updatedAt endorsements downloads }
    }
  }`;
  const variables = name ? { domain, name } : { domain };
  try {
    const result = await json(`${NEXUS}/v2/graphql`, { body: JSON.stringify({ query: operation, variables }) });
    return result.data.mods.nodes.slice(0, 15).map(mod => item({
      source: 'nexus', externalId: String(mod.modId), name: mod.name, author: mod.author || '',
      summary: mod.summary || '', version: mod.version ?? null, updatedAt: mod.updatedAt ?? null,
      endorsements: mod.endorsements ?? 0, downloads: mod.downloads ?? 0,
      pageUrl: nexusPage(domain, mod.modId), downloadMode: 'nexus-free-browser',
    }));
  } catch (error) {
    return { ok: false, error: errorText(error), items: [] };
  }
}

export async function getNexusModFiles(nexusDomain, modId, { apiKey } = {}) {
  const modUrl = nexusPage(nexusDomain, modId);
  const links = { modUrl, filesUrl: `${modUrl}?tab=files` };
  if (!apiKey || !/^[a-z0-9_-]+$/i.test(nexusDomain) || !/^\d+$/.test(modId)) {
    return { ok: false, ...links, files: [] };
  }
  try {
    const data = await json(`${NEXUS}/v1/games/${nexusDomain}/mods/${modId}/files.json`, { apiKey });
    return { ok: true, ...links, files: structuredClone(data.files || []) };
  } catch (error) {
    return { ok: false, ...links, files: [], error: errorText(error) };
  }
}

function curatedItem(recipe) {
  const source = recipe.source || {};
  const nexus = source.type === 'nexus-free';
  const page = nexus ? nexusPage(source.nexusDomain, source.nexusModId)
    : source.repo ? `https://github.com/${source.repo}` : source.directUrl;
  return item({
    source: 'curated', externalId: recipe.id, name: recipe.name,
    author: source.repo?.split('/')[0] || 'ModForge', summary: recipe.summaryVi || '',
    version: source.tag || recipe.version || null, updatedAt: recipe.updatedAt || source.updatedAt || null,
    pageUrl: source.homepageUrl || page || null, downloadMode: nexus ? 'nexus-free-browser' : 'ghd-direct',
    directUrl: recipe.tier === 'skip' ? null : source.directUrl || null,
    compatibilityNoteVi: recipe.skipReasonVi || recipe.caveatVi || 'Đối chiếu với bản game đang cài.',
  });
}

const BROWSE_SORTS = new Set(['endorsements', 'downloads', 'updatedAt', 'createdAt']);

export async function browseNexusMods({
  gameEntry, query = '', sort = 'endorsements', offset = 0, count = 24, includeAdult = false,
} = {}) {
  const domain = gameEntry?.nexusDomain;
  if (!domain) return { ok: true, totalCount: 0, items: [], error: null };
  const safeSort = BROWSE_SORTS.has(sort) ? sort : 'endorsements';
  const safeOffset = Math.max(0, Math.min(5000, Math.trunc(Number(offset) || 0)));
  const safeCount = Math.max(1, Math.min(48, Math.trunc(Number(count) || 24)));
  const name = String(query || '').trim();
  const filterParts = [
    'gameDomainName: [{value: $domain, op: EQUALS}]',
    ...(includeAdult ? [] : ['adultContent: [{value: false, op: EQUALS}]']),
    ...(name ? ['name: [{value: $name, op: WILDCARD}]'] : []),
  ];
  const operation = `query BrowseMods($domain: String!${name ? ', $name: String!' : ''}, $count: Int!, $offset: Int!) {
    mods(filter: { ${filterParts.join(', ')} }, sort: { ${safeSort}: { direction: DESC } }, count: $count, offset: $offset) {
      totalCount
      nodes { modId gameId name author summary version updatedAt endorsements downloads pictureUrl adult modCategory { name } }
    }
  }`;
  const variables = { domain, count: safeCount, offset: safeOffset, ...(name ? { name } : {}) };
  try {
    const result = await json(`${NEXUS}/v2/graphql`, { body: JSON.stringify({ query: operation, variables }) });
    const block = result?.data?.mods || {};
    const nodes = Array.isArray(block.nodes) ? block.nodes : [];
    return {
      ok: true,
      totalCount: Number(block.totalCount ?? nodes.length),
      error: null,
      items: nodes.map(mod => item({
        source: 'nexus', externalId: String(mod.modId), nexusGameId: mod.gameId ?? null,
        name: mod.name || `Mod #${mod.modId}`,
        author: mod.author || '', summary: mod.summary || '', version: mod.version ?? null,
        updatedAt: mod.updatedAt ?? null, endorsements: mod.endorsements ?? 0, downloads: mod.downloads ?? 0,
        pictureUrl: safeNexusPicture(mod.pictureUrl), category: mod.modCategory?.name || null,
        adult: Boolean(mod.adult), pageUrl: nexusPage(domain, mod.modId),
        downloadMode: 'nexus-free-browser',
      })),
    };
  } catch (error) {
    return { ok: false, totalCount: 0, items: [], error: errorText(error) };
  }
}

const FILE_CATEGORIES = {
  1: 'Bản chính',
  2: 'Bản cập nhật',
  3: 'Tùy chọn',
  4: 'Bản cũ',
  5: 'Khác',
};

export async function getNexusPublicModFiles({ nexusDomain, nexusGameId = null, modId }) {
  if (!nexusDomain || !/^\d+$/.test(String(modId))) {
    return { ok: false, files: [], error: 'Thiếu thông tin domain hoặc modId Nexus.' };
  }
  try {
    let gameIdNum = nexusGameId ? Number(nexusGameId) : null;
    if (!gameIdNum) {
      const gQuery = `query ResolveGame($domain: String!) { game(domainName: $domain) { id } }`;
      const gRes = await json(`${NEXUS}/v2/graphql`, { body: JSON.stringify({ query: gQuery, variables: { domain: nexusDomain } }) });
      gameIdNum = Number(gRes?.data?.game?.id || 0);
    }
    if (!gameIdNum) return { ok: false, files: [], error: `Không tìm thấy gameId cho ${nexusDomain}.` };
    const fQuery = `query ModFiles($m: ID!, $g: ID!) {
      modFiles(modId: $m, gameId: $g) { fileId name version sizeInBytes categoryId primary description }
    }`;
    const fRes = await json(`${NEXUS}/v2/graphql`, {
      body: JSON.stringify({ query: fQuery, variables: { m: String(modId), g: String(gameIdNum) } }),
    });
    const raw = Array.isArray(fRes?.data?.modFiles) ? fRes.data.modFiles : [];
    const files = raw
      .filter(f => f && ![6, 7].includes(Number(f.categoryId)))
      .sort((a, b) => (Number(b.primary || 0) - Number(a.primary || 0)) || (Number(a.categoryId || 9) - Number(b.categoryId || 9)) || (Number(b.fileId || 0) - Number(a.fileId || 0)))
      .map(f => ({
        fileId: Number(f.fileId),
        name: f.name || `File #${f.fileId}`,
        version: f.version || null,
        sizeBytes: Number(f.sizeInBytes || 0),
        categoryId: Number(f.categoryId || 5),
        categoryLabelVi: FILE_CATEGORIES[Number(f.categoryId)] || 'Tệp mod',
        primary: Boolean(f.primary),
        description: f.description || '',
        downloadPageUrl: `${nexusPage(nexusDomain, modId)}?tab=files&file_id=${encodeURIComponent(f.fileId)}`,
      }));
    return { ok: true, nexusGameId: gameIdNum, modId: Number(modId), files };
  } catch (error) {
    return { ok: false, files: [], error: errorText(error) };
  }
}

export async function resolveNexusDownloadLink({ nexusDomain, modId, fileId, apiKey }) {
  if (!apiKey || !/^[a-z0-9_-]+$/i.test(nexusDomain) || !/^\d+$/.test(String(modId)) || !/^\d+$/.test(String(fileId))) {
    return { ok: false, requiresFreeBrowser: true };
  }
  try {
    const data = await json(`${NEXUS}/v1/games/${nexusDomain}/mods/${modId}/files/${fileId}/download_link.json`, { apiKey });
    const first = Array.isArray(data) ? data.find(d => d?.URI) : null;
    if (!first?.URI) return { ok: false, requiresFreeBrowser: true };
    return { ok: true, downloadUrl: first.URI };
  } catch (error) {
    return { ok: false, requiresFreeBrowser: error.status === 403, error: errorText(error) };
  }
}

export async function browseGameMods({
  gameEntry, liveScan, query = '', sort = 'endorsements', source = 'all', offset = 0, count = 24, includeAdult = false,
} = {}) {
  const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
  const safeCount = Math.max(1, Math.min(48, Math.trunc(Number(count) || 24)));
  const wantNexus = source === 'all' || source === 'nexus';
  const wantGithub = safeOffset === 0 && (source === 'github' || (source === 'all' && Boolean(String(query || '').trim())));

  const [nexusRes, githubItems] = await Promise.all([
    wantNexus ? browseNexusMods({ gameEntry, query, sort, offset: safeOffset, count: safeCount, includeAdult }) : { ok: true, totalCount: 0, items: [], error: null },
    wantGithub ? searchGithubMods(query, gameEntry) : [],
  ]);

  const recipes = gameEntry?.recipes || [];
  const render = path.normalize(gameEntry?.renderExeRel || '').toLowerCase();
  const primary = liveScan?.executables?.find(exe => path.normalize(exe.relPath || '').toLowerCase() === render);
  const exeDate = Date.parse(primary?.peTimestampUtc);
  const kernelNames = (liveScan?.kernelDrivers || []).map(d => d.name).filter(Boolean);

  const combined = [...nexusRes.items, ...githubItems];
  for (const entry of combined) {
    const matched = recipes.find(r =>
      (entry.source === 'nexus' && r.source?.nexusModId != null && String(r.source.nexusModId) === String(entry.externalId))
      || (entry.source === 'github' && r.source?.repo && r.source.repo.toLowerCase() === String(entry.externalId).toLowerCase())
    );
    if (matched) entry.matchedRecipeId = matched.id;

    const modDate = Date.parse(entry.updatedAt);
    if (Number.isFinite(exeDate) && Number.isFinite(modDate)) {
      if (modDate < exeDate) {
        entry.compatibilityHint = 'OLDER_THAN_EXE';
        entry.compatibilityNoteVi = `Cập nhật trước bản EXE (${primary.peTimestampUtc.slice(0, 10)}) — kiểm tra kỹ trước khi cài.`;
      } else {
        entry.compatibilityHint = 'OK';
        entry.compatibilityNoteVi = `Cập nhật sau bản EXE (${primary.peTimestampUtc.slice(0, 10)}).`;
      }
    }
    if (kernelNames.length && !matched) {
      entry.compatibilityNoteVi = `${entry.compatibilityNoteVi} Lưu ý game nạp ${kernelNames.join(', ')} (tránh mod chèn DLL chưa kiểm chứng).`;
    }
  }

  const nextOffset = safeOffset + nexusRes.items.length;
  const hasMore = wantNexus && nexusRes.ok && nextOffset < nexusRes.totalCount;
  return {
    ok: true,
    gameId: gameEntry.id,
    nexusDomain: gameEntry.nexusDomain || null,
    totalNexusCount: nexusRes.totalCount,
    offset: safeOffset,
    count: safeCount,
    nextOffset,
    hasMore,
    nexusError: nexusRes.error,
    items: combined,
  };
}

export async function searchAllProviders({ query, gameEntry, liveScan, apiKey }) {
  const term = (query || '').trim().toLowerCase();
  const curated = (gameEntry.recipes || []).filter(recipe =>
    [recipe.id, recipe.name, recipe.category, recipe.summaryVi].some(s => s?.toLowerCase().includes(term))
  ).map(curatedItem);
  const [nexus, github] = await Promise.all([
    searchNexusMods(query, gameEntry, { apiKey }), searchGithubMods(query, gameEntry),
  ]);
  const render = path.normalize(gameEntry.renderExeRel || '').toLowerCase();
  const primary = liveScan?.executables?.find(exe => path.normalize(exe.relPath || '').toLowerCase() === render);
  const exeDate = Date.parse(primary?.peTimestampUtc);
  const results = [...curated, ...(Array.isArray(nexus) ? nexus : nexus.items), ...github];
  for (const result of results) {
    const modDate = Date.parse(result.updatedAt);
    if (modDate < exeDate) {
      result.compatibilityHint = 'OLDER_THAN_EXE';
      result.compatibilityNoteVi = `Mod cập nhật trước bản EXE hiện tại (${primary.peTimestampUtc.slice(0, 10)}), có thể không tương thích. ${result.compatibilityNoteVi}`;
    } else if (modDate >= exeDate) {
      result.compatibilityHint = 'OK';
    }
  }
  return results;
}
