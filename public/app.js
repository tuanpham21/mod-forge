const byId = id => document.getElementById(id);
const root = document.documentElement;
const groups = new Map([
  ['cod-classic', 'Call of Duty — Cổ điển'],
  ['g9-32-9', 'Siêu rộng 32:9 QD-OLED'],
  ['aaa-16-9', 'AAA 4K 16:9'],
  ['cod-modern', 'Call of Duty — Hiện đại'],
]);
const categoryIcons = {
  hdr: ['sun', 'HDR'],
  ultrawide: ['monitor', '32:9'],
  qol: ['settings', 'QoL'],
  gameplay: ['layers', 'Lối chơi'],
  upscaler: ['chip', 'DLSS / FSR'],
  config: ['settings', 'Config'],
  tool: ['folder', 'Công cụ'],
};
const number = new Intl.NumberFormat('vi-VN');
const count = value => value == null ? 'Chưa rõ' : number.format(value);
const bytes = value => code(value == null ? 'Chưa rõ' : `${count(value)} B`);
const humanSize = value => {
  const n = Number(value || 0);
  if (!n) return 'Chưa rõ';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};
const date = (iso, time = false) => !iso || Number.isNaN(Date.parse(iso)) ? 'Chưa rõ' :
  new Date(iso).toLocaleString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric', ...(time && { hour: '2-digit', minute: '2-digit', second: '2-digit' }) });
const gamePath = game => `/api/games/${encodeURIComponent(game.catalog.id)}`;
const coverUrl = id => `/covers/${encodeURIComponent(id)}.jpg`;
const installed = game => game.manifest?.installedMods ?? [];
const modId = mod => mod.modId || mod.recipeId || mod.id;
const findInstalled = (game, recipe) => installed(game).find(mod => mod.recipeId === recipe.id || modId(mod) === recipe.id);
const modName = (game, mod) => mod.name || mod.modName || game.catalog.recipes.find(r => r.id === (mod.recipeId || modId(mod)))?.name || modId(mod);
const isNexus = r => r.source.type === 'nexus-free';
let health = {}, library = {}, active, writing = false, savingSettings = false;
let searchRequest, inboxRequest, inboxFiles, selectedRecipe, toastTimer;
let browseRequest, browseTimer;
let browseState = { items: [], totalNexusCount: 0, nextOffset: 0, hasMore: false, loading: false, error: null };
const receipts = new Map();
const inspections = new Map();

function postNative(payload) {
  try {
    window.ipc?.postMessage?.(JSON.stringify(payload));
  } catch {}
}

// API strings are always text nodes, including file names, provider results and errors.
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter(value => value != null && value !== false));
  return node;
}
const code = text => el('code', '', text);
const muted = text => el('p', 'muted', text);
const pill = (value, tone = '') => el('span', `pill ${tone}`, value);
function icon(name, tone = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', 'stroke-width': '1.75', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
  if (tone) svg.classList.add(tone);
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
for (const stub of document.querySelectorAll('[data-icon]')) stub.replaceWith(icon(stub.dataset.icon));
function button(label, symbol, action, style = '') {
  const btn = el('button', style, symbol && icon(symbol), label);
  btn.type = 'button';
  if (action) btn.addEventListener('click', action);
  else btn.disabled = true;
  return btn;
}
function mutation(label, symbol, action, style) {
  const btn = button(label, symbol, action, style);
  btn.dataset.write = '';
  return btn;
}
function toast(message, tone = 'safe') {
  clearTimeout(toastTimer);
  byId('toast').replaceChildren(icon(tone, tone), el('span', '', message));
  toastTimer = setTimeout(() => byId('toast').replaceChildren(), tone === 'safe' ? 4800 : 10000);
}
async function api(path, body, signal) {
  const options = { cache: 'no-store', signal };
  if (body !== undefined) Object.assign(options, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let response;
  try { response = await fetch(path, options); }
  catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('Mất kết nối với ModForge. Hãy kiểm tra ứng dụng trên máy.');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.ok) {
    throw new Error(result?.messageVi || result?.error || `Phản hồi không hợp lệ (HTTP ${response.status}).`, { cause: result });
  }
  return result;
}
function confirmAction(title, message, action, danger = true) {
  const dialog = byId('confirm-dialog');
  byId('confirm-title').textContent = title;
  byId('confirm-message').textContent = message;
  byId('confirm-action').className = danger ? 'danger' : 'primary';
  byId('confirm-action').textContent = action;
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const answer = dialog.returnValue;
      dialog.returnValue = '';
      resolve(answer === 'confirm');
    }, { once: true });
    dialog.showModal();
  });
}
function syncLocks() {
  for (const control of document.querySelectorAll('[data-write]')) {
    control.disabled = writing || control.hasAttribute('data-unavailable');
  }
}
async function write(task) {
  if (writing) return;
  writing = true;
  syncLocks();
  try { await task(); }
  catch (error) { toast(`${error.message} Quét lại thư viện để kiểm tra trạng thái trước khi thử lại.`, 'block'); }
  finally { writing = false; syncLocks(); }
}

function applyTheme(theme) {
  root.dataset.theme = theme;
  const toggle = byId('theme');
  toggle.title = theme === 'dark' ? 'Chuyển sang giao diện sáng' : 'Chuyển sang giao diện tối';
  toggle.setAttribute('aria-label', toggle.title);
  toggle.replaceChildren(icon(theme === 'dark' ? 'sun' : 'moon'));
  postNative({ type: 'theme', theme });
}
function renderHealth() {
  const gpus = (library.gpus ?? health.gpus ?? []).map(gpu => [gpu.name || gpu, gpu.driverVersion].filter(Boolean).join(' · '));
  const gpu = gpus[0] || 'Chưa rõ GPU';
  byId('gpu').replaceChildren(el('span', 'wide-gpu', gpu), el('span', 'short-gpu', gpu.replace(/^(NVIDIA GeForce |AMD Radeon )/i, '')));
  byId('gpu').title = gpus.length ? `GPU và trình điều khiển: ${gpus.join(', ')}` : 'Không đọc được thông tin GPU';
  const ghd = health.ghd;
  byId('ghd').className = `pill ${ghd?.available ? 'safe' : 'warn'}`;
  byId('ghd').textContent = !ghd ? 'Chưa rõ ghd' : ghd.available ? 'ghd sẵn sàng' : 'ghd ngoại tuyến';
  byId('nexus').textContent = health.hasNexusApiKey == null ? 'Nexus' : health.hasNexusApiKey ? 'Nexus có khóa API' : 'Nexus Free';
  const llm = health.llm;
  const aiPill = byId('ai-pill');
  if (!llm?.configured) {
    aiPill.className = 'pill';
    aiPill.textContent = 'AI chưa bật';
  } else if (llm.available) {
    aiPill.className = 'pill safe';
    aiPill.textContent = `AI: ${llm.model || 'sẵn sàng'}`;
  } else {
    aiPill.className = 'pill warn';
    aiPill.textContent = 'AI ngoại tuyến';
  }
  aiPill.title = llm?.configured ? `${llm.baseUrl || ''} (${llm.error || llm.model || 'sẵn sàng'})` : 'Mở Cài đặt để kết nối LLM nội bộ hoặc đám mây';
}
const settings = byId('settings-dialog');
const keyInput = byId('api-key');
const clearKey = byId('clear-key');
const llmProviderSelect = byId('llm-provider');
const llmUrlInput = byId('llm-url');
const llmModelInput = byId('llm-model');
const llmKeyInput = byId('llm-key');
const clearLlmKey = byId('clear-llm-key');
const DEFAULT_LLM_PROVIDERS = [
  { id: 'none', label: 'Tắt Trợ lý AI', defaultBaseUrl: '', defaultModel: '', requiresKey: false, needsBaseUrl: false },
  { id: 'ollama', label: 'Ollama (Local)', defaultBaseUrl: 'http://127.0.0.1:11434', defaultModel: '', requiresKey: false, needsBaseUrl: true },
  { id: 'openai-compatible', label: 'OpenAI-compatible (Local / OpenRouter)', defaultBaseUrl: 'http://127.0.0.1:1234/v1', defaultModel: '', requiresKey: false, needsBaseUrl: true },
  { id: 'openai', label: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o-mini', requiresKey: true, needsBaseUrl: false },
  { id: 'anthropic', label: 'Anthropic Claude', defaultBaseUrl: 'https://api.anthropic.com', defaultModel: 'claude-3-5-haiku-latest', requiresKey: true, needsBaseUrl: false },
  { id: 'gemini', label: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com', defaultModel: 'gemini-2.5-flash', requiresKey: true, needsBaseUrl: false },
];
const providerMeta = id => (health.llmProviders || DEFAULT_LLM_PROVIDERS).find(p => p.id === id) || DEFAULT_LLM_PROVIDERS[0];

function syncProviderOptions() {
  const list = health.llmProviders?.length ? health.llmProviders : DEFAULT_LLM_PROVIDERS;
  const current = llmProviderSelect.value;
  llmProviderSelect.replaceChildren(...list.map(p => new Option(p.label, p.id)));
  if (list.some(p => p.id === current)) llmProviderSelect.value = current;
}

function syncLlmFieldVisibility(isProviderChange = false) {
  const savedProv = health.llmProvider || (health.llmBaseUrl ? 'openai-compatible' : 'none');
  const meta = providerMeta(llmProviderSelect.value);
  const enabled = meta.id !== 'none';
  byId('llm-fields').hidden = !enabled;
  byId('llm-url-wrap').hidden = !meta.needsBaseUrl;
  byId('llm-key-hint').textContent = meta.requiresKey ? '(bắt buộc với dịch vụ đám mây)' : '(bỏ trống nếu dùng local)';
  llmModelInput.placeholder = meta.defaultModel ? `Mặc định: ${meta.defaultModel}` : 'Để trống để tự nhận model đầu tiên';
  llmUrlInput.placeholder = meta.defaultBaseUrl ? `VD: ${meta.defaultBaseUrl}` : '';
  llmKeyInput.placeholder = (health.hasLlmApiKey && meta.id === savedProv)
    ? 'Để trống để giữ nguyên khóa đã lưu'
    : (meta.requiresKey ? 'Nhập khóa API…' : 'Không bắt buộc với LLM nội bộ');
  if (isProviderChange) {
    if (meta.id === savedProv) {
      llmUrlInput.value = health.llmBaseUrl || meta.defaultBaseUrl || '';
      llmModelInput.value = health.llmModel || meta.defaultModel || '';
    } else {
      llmUrlInput.value = meta.needsBaseUrl ? meta.defaultBaseUrl : '';
      llmModelInput.value = meta.defaultModel || '';
    }
  }
}

llmProviderSelect.onchange = () => {
  byId('llm-test-status').textContent = '';
  syncLlmFieldVisibility(true);
};

byId('settings').onclick = () => {
  byId('settings-error').textContent = '';
  byId('llm-test-status').textContent = '';
  byId('scheme').value = root.dataset.theme;
  byId('clear-label').hidden = !health.hasNexusApiKey;
  syncProviderOptions();
  const activeProv = health.llmProvider || (health.llmBaseUrl ? 'openai-compatible' : 'none');
  llmProviderSelect.value = activeProv;
  llmUrlInput.value = health.llmBaseUrl || '';
  llmModelInput.value = health.llmModel || '';
  byId('clear-llm-label').hidden = !health.hasLlmApiKey;
  syncLlmFieldVisibility(false);
  settings.showModal();
};
settings.addEventListener('close', () => {
  byId('settings-form').reset();
  keyInput.disabled = false;
  llmKeyInput.disabled = false;
});
clearKey.onchange = () => { keyInput.disabled = clearKey.checked; };
clearLlmKey.onchange = () => { llmKeyInput.disabled = clearLlmKey.checked; };
byId('cancel-settings').onclick = () => settings.close();
byId('test-llm').onclick = async () => {
  const st = byId('llm-test-status');
  st.className = 'muted';
  st.textContent = 'Đang kiểm tra kết nối…';
  try {
    const res = await api('/api/ai/test', {
      llmProvider: llmProviderSelect.value,
      llmBaseUrl: llmUrlInput.value.trim(),
      llmModel: llmModelInput.value.trim(),
      llmApiKey: llmKeyInput.value.trim(),
    });
    const m = res.llm?.model || res.llm?.models?.[0] || '';
    if (m && !llmModelInput.value.trim()) llmModelInput.value = m;
    st.className = 'safe';
    st.textContent = `Kết nối tốt (${m || 'OK'}${res.llm?.models?.length > 1 ? ` · ${res.llm.models.length} model` : ''})`;
  } catch (error) {
    st.className = 'block';
    st.textContent = error.message;
  }
};
async function saveSettings(patch) {
  if (savingSettings) return;
  savingSettings = true;
  const controls = [byId('theme'), byId('settings'), byId('settings-form').querySelector('[type="submit"]')];
  controls.forEach(control => { control.disabled = true; });
  try {
    const result = await api('/api/system/settings', patch);
    health.hasNexusApiKey = result.hasNexusApiKey ?? health.hasNexusApiKey;
    health.hasLlmApiKey = result.hasLlmApiKey ?? health.hasLlmApiKey;
    if (result.llmProvider !== undefined) health.llmProvider = result.llmProvider;
    if (result.llmBaseUrl !== undefined) health.llmBaseUrl = result.llmBaseUrl;
    if (result.llmModel !== undefined) health.llmModel = result.llmModel;
    if (result.llm !== undefined) health.llm = result.llm;
    applyTheme(patch.theme);
    try { localStorage.setItem('modforge-theme', patch.theme); } catch {}
    renderHealth();
    if (settings.open) settings.close();
    toast('Đã lưu cài đặt trên máy này.');
  } catch (error) {
    const message = `${error.message} Kiểm tra quyền ghi vào thư mục ModForge rồi lưu lại.`;
    if (settings.open) byId('settings-error').textContent = message;
    else toast(message, 'block');
  } finally {
    savingSettings = false;
    controls.forEach(control => { control.disabled = false; });
  }
}
byId('theme').onclick = () => saveSettings({ theme: root.dataset.theme === 'dark' ? 'light' : 'dark' });
byId('settings-form').onsubmit = event => {
  event.preventDefault();
  const provider = llmProviderSelect.value;
  const meta = providerMeta(provider);
  const patch = {
    theme: byId('scheme').value,
    llmProvider: provider,
    llmBaseUrl: meta.needsBaseUrl ? llmUrlInput.value.trim() : meta.defaultBaseUrl,
    llmModel: provider === 'none' ? '' : llmModelInput.value.trim(),
  };
  if (clearKey.checked || keyInput.value.trim()) patch.nexusApiKey = clearKey.checked ? '' : keyInput.value.trim();
  if (clearLlmKey.checked || llmKeyInput.value.trim()) patch.llmApiKey = clearLlmKey.checked ? '' : llmKeyInput.value.trim();
  saveSettings(patch);
};
byId('quit').onclick = async () => {
  if (!await confirmAction('Thoát ModForge?', 'Ứng dụng và máy chủ cục bộ sẽ dừng. Các mod đã cài vẫn được giữ nguyên.', 'Thoát')) return;
  write(async () => {
    await api('/api/system/shutdown', {});
    postNative({ type: 'quit' });
    document.querySelector('.layout').replaceChildren(el('p', 'panel', 'Đã thoát ModForge. Bạn có thể đóng cửa sổ này.'));
    byId('toast').replaceChildren();
  });
};

const drawer = byId('drawer');
const narrow = matchMedia('(width < 960px)');
function placeLibrary() {
  if (!narrow.matches && drawer.open) drawer.close();
  (narrow.matches ? drawer : byId('rail-host')).append(byId('library'));
}
narrow.addEventListener('change', placeLibrary);
placeLibrary();
byId('choose-game').onclick = () => drawer.showModal();
byId('close-library').onclick = () => drawer.close();
byId('game-filter').oninput = renderRail;
function renderRail() {
  const query = byId('game-filter').value.trim().toLocaleLowerCase('vi');
  const games = (library.games || []).filter(({ catalog }) => catalog.displayName.toLocaleLowerCase('vi').includes(query));
  const list = byId('game-list');
  byId('game-count').textContent = query ? `${games.length}/${library.games?.length || 0}` : games.length;
  list.replaceChildren();
  for (const [id, title] of groups) {
    const entries = games.filter(g => g.catalog.group === id).sort((a, b) => a.catalog.playOrder - b.catalog.playOrder);
    if (!entries.length) continue;
    list.append(el('h3', '', title));
    for (const game of entries) {
      const { catalog, scan, slots } = game;
      const thumb = el('img', 'thumb');
      thumb.src = coverUrl(catalog.id);
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.decoding = 'async';
      const titleNode = el('span', 'name', catalog.displayName);
      titleNode.title = catalog.displayName;
      const row = button(thumb, null, () => {
        if (drawer.open) drawer.close();
        if (game !== active) selectGame(game);
        list.querySelector('[aria-current="true"]')?.focus({ preventScroll: true });
      }, 'game');
      row.append(titleNode);
      row.setAttribute('aria-current', String(game === active));
      const benignSystemDlls = new Set(['bink2w64.dll', 'dbghelp.dll']);
      const warnings = [
        ...slots.filter(s => s.status === 'occupied-vanilla' && !benignSystemDlls.has(s.slot.toLowerCase())).map(s => `${s.slot} đã khóa`),
        ...scan.kernelDrivers.map(d => d.name),
      ];
      if (!scan.exists) warnings.push('Không tìm thấy thư mục game');
      if (warnings.length) {
        const dot = el('span', 'dot warn');
        dot.title = warnings.join(', ');
        dot.setAttribute('role', 'img');
        dot.setAttribute('aria-label', dot.title);
        row.append(dot);
      }
      const total = installed(game).length;
      if (total) {
        const badge = pill(total, 'installed');
        badge.title = `Đã cài ${total} mod`;
        row.append(badge);
      }
      row.append(el('span', 'monitor', id === 'g9-32-9' ? '32:9' : '4K'));
      list.append(row);
    }
  }
  if (!games.length) list.append(muted(query ? 'Không có game phù hợp. Hãy thử tên khác.' : 'Chưa có game trong thư viện.'));
}
// Register the on-demand Studio panel before binding the shared tab navigation.
const studioTab = byId('tab-studio');
studioTab.setAttribute('role', 'tab');
byId('studio').setAttribute('role', 'tabpanel');
studioTab.hidden = false;
const tabs = [...document.querySelectorAll('[role="tab"]')];
function activate(tab, focus = false) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected));
    item.tabIndex = selected ? 0 : -1;
    const panel = byId(item.getAttribute('aria-controls'));
    if (selected) panel.removeAttribute('hidden');
    else panel.setAttribute('hidden', 'until-found');
  }
  if (focus) tab.focus({ preventScroll: true });
  tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (tab.id === 'tab-installed' && !inboxFiles && !inboxRequest) refreshInbox();
  if (tab === studioTab) refreshStudio();
}
tabs.forEach((tab, index) => {
  tab.onclick = () => activate(tab, false);
  byId(tab.getAttribute('aria-controls')).addEventListener('beforematch', () => activate(tab));
  tab.onkeydown = event => {
    const target = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (target == null) return;
    event.preventDefault();
    activate(tabs[target], true);
  };
});
function renderGame() {
  const { catalog, scan } = active;
  const exe = scan.executables.find(item => item.relPath === catalog.renderExeRel) || scan.executables[0];
  const profiles = library.drsProfiles || health.drsProfiles || {};
  const profile = Array.isArray(profiles) ? profiles.find(p => (p.name || p) === catalog.drsProfile) : profiles[catalog.drsProfile] ?? profiles[catalog.id];
  const hasDrs = Boolean(profile?.exists ?? profile?.found ?? profile);
  byId('current-name').textContent = `${catalog.displayName} (${library.games.length})`;
  byId('game-title').textContent = catalog.displayName;
  const cover = byId('game-cover');
  cover.src = coverUrl(catalog.id);
  cover.hidden = false;
  const note = byId('game-note');
  note.textContent = catalog.notesVi || '';
  note.title = catalog.notesVi || '';
  document.title = `${catalog.displayName} · ModForge`;
  const drsActive = profile?.settings?.DLSS_DLL_OVERRIDE?.value === '0x00000001';
  const metaItems = [
    el('span', '', icon('monitor'), catalog.monitor),
    el('span', '', icon('chip'), `${catalog.engine} · ${exe?.arch || catalog.arch}`),
    el('span', '', icon('date'), 'PE', code(date(exe?.peTimestampUtc))),
  ];
  if (drsActive) metaItems.push(pill('DLSS 4.5 DRS: Đang bật', 'safe'));
  else if (hasDrs) metaItems.push(pill('NVIDIA DRS: sẵn sàng', 'safe'));
  byId('game-meta').replaceChildren(...metaItems);
  if (!scan.exists) byId('game-meta').append(pill('Không tìm thấy thư mục game', 'warn'));
  byId('open-folder').disabled = !scan.exists;
  byId('backup').toggleAttribute('data-unavailable', !scan.exists);
  byId('rollback').toggleAttribute('data-unavailable', !installed(active).length || !scan.exists);
  renderRail();
  renderRecipes();
  renderSystem();
  renderInstalled();
  renderInbox();
  syncLocks();
}
function selectGame(game) {
  const switched = game.catalog.id !== active?.catalog.id;
  if (switched) {
    studioTier = 0;
    searchRequest?.abort();
    browseRequest?.abort();
    clearTimeout(browseTimer);
    selectedRecipe = null;
    byId('query').value = '';
    byId('catalog-query').value = '';
    byId('results').replaceChildren();
    byId('search-status').textContent = 'Nhập tên mod hoặc tính năng để tìm cho game này.';
    document.querySelector('main').scrollTop = 0;
    if (narrow.matches) window.scrollTo(0, 0);
  }
  active = game;
  renderGame();
  if (switched && studioData) renderStudioGames();
  if (switched) loadBrowseCatalog(false);
}
async function loadGames(rescan = false) {
  const btn = byId('rescan');
  btn.setAttribute('aria-busy', 'true');
  const label = btn.querySelector('span');
  const original = [...label.childNodes];
  label.textContent = 'Đang quét…';
  byId('scan-info').textContent = 'Đang quét thư viện…';
  try {
    const games = await (rescan ? api('/api/games/rescan', {}) : api('/api/games'));
    library = games;
    const game = games.games.find(g => g.catalog.id === active?.catalog.id) || games.games.find(g => g.scan.exists) || games.games[0];
    byId('loading').hidden = Boolean(game);
    byId('workspace').hidden = !game;
    byId('scan-info').textContent = `Quét ${date(games.scannedAtUtc, true)}${games.diskFreeGb == null ? '' : ` · Trống ${count(games.diskFreeGb)} GB`}`;
    renderHealth();
    if (game) selectGame(game);
    else {
      active = null;
      renderRail();
      byId('loading').textContent = 'Chưa có game. Kiểm tra thư mục rồi quét lại.';
    }
    if (rescan) toast(`Đã quét lại ${games.games.length} game.`);
  } catch (error) {
    byId('scan-info').textContent = 'Quét không thành công. Hãy thử lại.';
    if (!active) byId('loading').textContent = `${error.message} Hãy quét lại thư viện.`;
    throw error;
  } finally {
    label.replaceChildren(...original);
    btn.removeAttribute('aria-busy');
  }
}
async function loadHealth() {
  try {
    health = await api('/api/health');
    if (['light', 'dark'].includes(health.theme) && !savingSettings) applyTheme(health.theme);
    renderHealth();
    if (active) renderGame();
  } catch (error) { toast(`${error.message} Không đọc được trạng thái hệ thống.`, 'warn'); }
}
byId('rescan').onclick = () => write(async () => { await loadGames(true); await loadHealth(); });

// Trust the live verdict, never infer permission from a free-looking DLL slot.
const verdicts = { ALLOW: ['An toàn', 'safe'], WARN: ['Cần lưu ý', 'warn'], BLOCK: ['Bị chặn', 'block'] };
function compatibility(game, recipe) {
  const live = game.recipeStatuses?.[recipe.id];
  const reasons = [...(live?.reasonsVi || [])];
  let verdict = live?.verdict;
  if (!Object.hasOwn(verdicts, verdict)) {
    verdict = 'BLOCK';
    reasons.push('Chưa có kết quả kiểm tra. Hãy quét lại thư viện.');
  }
  if (recipe.tier === 'skip' || !game.scan.exists) {
    verdict = 'BLOCK';
    if (recipe.skipReasonVi) reasons.push(recipe.skipReasonVi);
    if (!game.scan.exists) reasons.push('Không tìm thấy thư mục game.');
  }
  if (!reasons.length && live?.slotConflict) reasons.push(`${live.slotConflict.slot} đã bị chiếm bởi ${live.slotConflict.currentOwner}.`);
  return { verdict, reason: [...new Set(reasons)].join(' '), slot: live?.slotConflict?.slot };
}
function canAttach(game, recipe) {
  return isNexus(recipe) && !findInstalled(game, recipe) && compatibility(game, recipe).verdict !== 'BLOCK';
}
function filesUrl(source) {
  return `https://www.nexusmods.com/${encodeURIComponent(source.nexusDomain)}/mods/${encodeURIComponent(source.nexusModId)}?tab=files`;
}
async function openPage(address, nexus = false) {
  try {
    const link = new URL(address);
    if (nexus) {
      const match = link.pathname.match(/^\/([\w-]+)\/mods\/(\d+)(?:\/|$)/);
      if (!match || !['www.nexusmods.com', 'nexusmods.com'].includes(link.hostname)) throw new Error('Thiếu địa chỉ tệp Nexus hợp lệ.');
      address = filesUrl({ nexusDomain: match[1], nexusModId: match[2] });
    }
    await api('/api/system/open-url', { url: address });
    toast(nexus ? 'Tải tệp trong trình duyệt rồi chọn tệp trong Hộp thư Nexus.' : 'Đã gửi liên kết đến trình duyệt.');
  } catch (error) { toast(`${error instanceof TypeError ? 'Liên kết không hợp lệ.' : error.message} Hãy kiểm tra lại nguồn mod.`, 'block'); }
}
function hashLine(label, hash) {
  return el('div', 'receipt', label, code(hash || 'Chưa có mã SHA-256'));
}
function renderRecipes() {
  const list = byId('recipe-list');
  const game = active;
  const buckets = { tier1: [], tier2: [], skip: [] };
  for (const recipe of game.catalog.recipes) {
    const mod = findInstalled(game, recipe);
    const status = compatibility(game, recipe);
    const [label, tone] = verdicts[status.verdict];
    const blocked = status.verdict === 'BLOCK';
    const { source, install } = recipe;
    const [catIcon, catLabel] = categoryIcons[recipe.category] || ['layers', 'Mod'];
    const tile = el('div', `cat-tile cat-${recipe.category || 'default'}`, icon(catIcon));
    tile.title = catLabel;
    const slot = install.proxySlot ? code(install.proxySlot) : ({ 'config-tweak': 'Cấu hình', 'external-tool': 'Công cụ', 'pak-mod': 'Gói PAK' }[install.kind] || 'Tệp game');
    const head = el('div', 'entry-head', el('h3', '', recipe.name), pill(slot, 'slot-tag'));
    if (mod) head.append(el('span', 'pill installed', icon('installed'), 'Đã cài'));
    else head.append(el('span', `pill ${tone}`, icon(tone), label));

    const text = el('div', 'entry-copy', head, el('p', '', recipe.summaryVi));
    if (recipe.caveatVi && (mod || !status.reason.includes(recipe.caveatVi))) {
      text.append(el('div', 'inline-note', icon('safe'), el('span', '', recipe.caveatVi)));
    }
    if (!mod && status.reason && status.reason !== recipe.summaryVi) {
      text.append(el('div', `inline-note ${tone}`, icon(tone), el('span', '', status.reason)));
    }
    const actions = el('div', 'actions');
    const row = el('article', 'entry', tile, text, actions);
    if (mod) {
      actions.append(removeButton(game, mod));
      const hashes = receipts.get(recipe.id);
      if (hashes) row.append(el('div', 'receipt', ...hashes.map(item => hashLine(item.label, item.hash))));
    } else if (blocked) {
      const denied = button(status.slot ? `Chặn: ${status.slot}` : 'Không thể cài', 'block');
      denied.title = status.reason;
      denied.setAttribute('aria-label', `Bị chặn: ${status.reason}`);
      actions.append(denied);
    } else if (isNexus(recipe)) {
      actions.append(button('Mở trang Nexus Free', 'open', () => openPage(filesUrl(source), true), 'primary'),
        button('Chọn file vừa tải', 'folder', () => {
          selectedRecipe = recipe.id;
          activate(byId('tab-installed'), true);
          refreshInbox();
          byId('refresh-inbox').scrollIntoView({ block: 'center' });
        }, 'ghost'));
    } else if (source.type === 'external-tool') {
      actions.append(button('Mở trang công cụ', 'open', () => openPage(source.homepageUrl)));
    } else {
      const config = source.type === 'config-tweak';
      const action = mutation(config ? 'Áp dụng Config' : 'Tải & Cài', config ? 'settings' : 'download', () => installMod(game, recipe, action), 'primary');
      actions.append(action);
    }
    buckets[blocked && !mod ? 'skip' : recipe.tier].push(row);
  }
  list.replaceChildren();
  for (const [key, title] of [['tier1', 'Đã kiểm chứng — Thiết yếu'], ['tier2', 'Đã kiểm chứng — Nâng cấp / Vui'], ['skip', 'Bỏ qua / Bị chặn']]) {
    const rows = buckets[key];
    if (!rows.length) continue;
    const skip = key === 'skip';
    const group = el('div', 'tier-list', ...rows);
    if (skip) {
      const summary = el('summary', '', icon('down'), title, el('span', 'count', rows.length));
      list.append(el('details', 'tier tier-skip', summary, group));
    } else {
      const heading = el('h2', '', title, el('span', 'count', rows.length));
      list.append(el('section', 'tier', heading, group));
    }
  }
  if (!list.childElementCount) list.append(muted('Chưa có công thức dựng sẵn. Xem toàn bộ kho mod bên dưới.'));
}

function browseCard(item, game) {
  const media = el('div', 'mod-card-media');
  if (item.pictureUrl) {
    const img = el('img', 'mod-thumb');
    img.src = item.pictureUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      img.remove();
      media.append(el('span', 'mod-media-fallback', icon('layers')));
    }, { once: true });
    media.append(img);
  } else {
    media.append(el('span', 'mod-media-fallback', icon(item.source === 'github' ? 'chip' : 'layers')));
  }
  const sourceTag = item.category || (item.source === 'github' ? 'GitHub' : 'Nexus Mods');
  const topOverlay = el('div', 'mod-media-top', el('span', 'mod-chip', sourceTag));
  const matched = item.matchedRecipeId && game.catalog.recipes.find(r => r.id === item.matchedRecipeId);
  const matchedSkip = matched?.tier === 'skip';
  if (matched) {
    const mod = findInstalled(game, matched);
    if (mod) topOverlay.append(el('span', 'mod-chip installed', 'Đã cài'));
    else if (matchedSkip) topOverlay.append(el('span', 'mod-chip warn', 'Nên bỏ qua'));
    else topOverlay.append(el('span', 'mod-chip safe', 'Đã kiểm chứng'));
  } else if (item.compatibilityHint === 'OLDER_THAN_EXE') {
    topOverlay.append(el('span', 'mod-chip warn', 'Cũ hơn EXE'));
  } else if (item.compatibilityHint === 'OK') {
    topOverlay.append(el('span', 'mod-chip safe', 'Khớp EXE'));
  }
  media.append(topOverlay);

  const title = el('h3', 'mod-card-title', item.name);
  title.title = item.name;
  const verText = item.version ? (/^v/i.test(item.version) ? item.version : `v${item.version}`) : null;
  const metaBits = [item.author && `bởi ${item.author}`, verText, item.updatedAt && date(item.updatedAt)].filter(Boolean);
  const summary = el('p', 'mod-card-summary', item.summary || item.compatibilityNoteVi || 'Mở trang nguồn để xem chi tiết cài đặt.');
  summary.title = item.summary || item.compatibilityNoteVi || '';

  const stats = el('div', 'mod-stats',
    el('span', '', icon('star'), count(item.endorsements)),
    el('span', '', icon('download'), count(item.downloads)));
  const isNexusItem = item.source === 'nexus';
  const actions = el('div', 'mod-card-actions');
  if (matched && !matchedSkip) {
    actions.append(button('Xem bản chuẩn', 'safe', () => byId('recipe-list').scrollIntoView({ behavior: 'smooth', block: 'start' })));
  }
  if (isNexusItem) {
    actions.append(mutation('Cài thẳng', 'download', () => startNexusInstallFlow(game, item), matchedSkip ? '' : 'primary'));
  } else if (item.directUrl) {
    actions.append(mutation('Cài thẳng', 'download', () => startDirectUrlInstallFlow(game, item), 'primary'));
  }
  const aiBtn = button('', 'spark', () => openAiModSummary(game, item), 'icon-button');
  aiBtn.title = 'AI dịch & đánh giá tương thích cho máy này';
  aiBtn.setAttribute('aria-label', aiBtn.title);
  actions.append(aiBtn);
  if (item.pageUrl) {
    const ext = button('', 'open', () => openPage(item.pageUrl, isNexusItem), 'icon-button');
    ext.title = isNexusItem ? 'Mở trang Nexus trong trình duyệt' : 'Mở trang GitHub';
    ext.setAttribute('aria-label', ext.title);
    actions.append(ext);
  }
  const body = el('div', 'mod-card-body', title, el('div', 'mod-card-meta', metaBits.join(' · ')), summary,
    el('div', 'mod-card-foot', stats, actions));
  return el('article', 'mod-card', media, body);
}

// ---- Direct In-App Install Flow (Nexus Files + Native Catcher + Smart Installer) ----
const installDialog = byId('install-dialog');
let pendingInstall = null;
byId('close-install').onclick = () => installDialog.close();
installDialog.addEventListener('close', () => { pendingInstall = null; });

function setInstallModal({ title, subtitle = '', bodyNodes = [], status = '', actionButtons = [] }) {
  byId('install-title').textContent = title;
  byId('install-subtitle').textContent = subtitle;
  byId('install-body').replaceChildren(...bodyNodes);
  byId('install-status').textContent = status;
  byId('install-actions').replaceChildren(...actionButtons);
  if (!installDialog.open) installDialog.showModal();
}

async function startNexusInstallFlow(game, item) {
  pendingInstall = { game, item };
  setInstallModal({
    title: `Cài mod: ${item.name}`,
    subtitle: `${game.catalog.displayName} · Nexus #${item.externalId}`,
    bodyNodes: [muted('Đang đọc danh sách tệp của mod từ Nexus Mods…')],
    actionButtons: [button('Đóng', null, () => installDialog.close())],
  });
  try {
    const params = new URLSearchParams({
      gameId: game.catalog.id,
      modId: String(item.externalId),
      ...(item.nexusGameId ? { nexusGameId: String(item.nexusGameId) } : {}),
    });
    const res = await api(`/api/nexus/mod-files?${params}`);
    const files = res.files || [];
    if (!files.length) {
      setInstallModal({
        title: `Cài mod: ${item.name}`,
        subtitle: `${game.catalog.displayName} · Không tìm thấy danh sách tệp công khai`,
        bodyNodes: [muted('Mod này không công khai tệp qua GraphQL. Bạn vẫn có thể mở trang Nexus tích hợp để tải và tự cài.')],
        actionButtons: [
          button('Đóng', null, () => installDialog.close()),
          button('Mở trang tải tích hợp', 'download', () => launchNexusCatcher(game, item, filesUrl({ nexusDomain: game.catalog.nexusDomain, nexusModId: item.externalId })), 'primary'),
        ],
      });
      return;
    }
    const rows = files.map(file => {
      const ver = file.version ? (/^v/i.test(file.version) ? file.version : `v${file.version}`) : null;
      const meta = [file.categoryLabelVi, ver, humanSize(file.sizeBytes)].filter(Boolean).join(' · ');
      const info = el('div', 'file-pick-info', el('h3', '', file.name), el('span', 'muted', meta));
      const pickBtn = mutation('Tải & Cài', 'download', () => triggerNexusFileDownload(game, item, file), file.primary ? 'primary' : '');
      return el('div', 'file-pick-row', info, pickBtn);
    });
    const tip = window.__MODFORGE_NATIVE
      ? 'Bấm “Tải & Cài” → cửa sổ Nexus tích hợp mở đúng tệp đó. Bạn bấm 1 lần Slow Download, ModForge sẽ tự bắt tệp, kiểm tra an toàn và cài thẳng vào game.'
      : 'Bạn đang chạy trên trình duyệt web: bấm “Tải & Cài” để mở đúng tệp trên Nexus, tải xong bấm “Cài thông minh” trong mục Hộp thư.';
    setInstallModal({
      title: `Chọn tệp cài đặt: ${item.name}`,
      subtitle: `${game.catalog.displayName} · ${files.length} tệp khả dụng`,
      bodyNodes: [muted(tip), ...rows],
      actionButtons: [button('Đóng', null, () => installDialog.close())],
    });
  } catch (error) {
    setInstallModal({
      title: `Cài mod: ${item.name}`,
      subtitle: game.catalog.displayName,
      bodyNodes: [el('p', 'block', error.message)],
      actionButtons: [
        button('Đóng', null, () => installDialog.close()),
        button('Mở trang Nexus trong app', 'download', () => launchNexusCatcher(game, item, `${item.pageUrl}?tab=files`), 'primary'),
      ],
    });
  }
}

async function triggerNexusFileDownload(game, item, file) {
  // If Nexus Premium API key exists, try 1-click ghd download first; otherwise open integrated Nexus catcher
  if (health.hasNexusApiKey) {
    setInstallModal({
      title: `Đang tải: ${file.name}`,
      subtitle: `${game.catalog.displayName} · Qua ghd (Nexus API)`,
      bodyNodes: [muted('Đang kiểm tra liên kết tải trực tiếp và tải về kho ModForge…')],
      actionButtons: [button('Đóng', null, () => installDialog.close())],
    });
    try {
      const direct = await api('/api/mods/install-direct', {
        gameId: game.catalog.id,
        source: 'nexus',
        modId: String(item.externalId),
        fileId: String(file.fileId),
        modName: item.name,
        planOnly: true,
      });
      if (direct.ok && direct.filePath && direct.plan) {
        showCustomPlanModal(game, { filePath: direct.filePath, modId: String(item.externalId), modName: item.name }, direct.plan);
        return;
      }
    } catch {}
  }
  launchNexusCatcher(game, item, file.downloadPageUrl);
}

function launchNexusCatcher(game, item, downloadPageUrl) {
  if (window.__MODFORGE_NATIVE && window.ipc?.postMessage) {
    setInstallModal({
      title: `Đang chờ tải từ Nexus: ${item.name}`,
      subtitle: game.catalog.displayName,
      bodyNodes: [
        muted('Cửa sổ tải Nexus tích hợp đã mở ngay bên trên. Nếu chưa đăng nhập, đăng nhập Nexus Free 1 lần (app sẽ nhớ cho các lần sau), rồi bấm Slow Download.'),
        muted('Ngay khi tải xong, cửa sổ phụ sẽ tự đóng và ModForge tự kiểm tra SHA-256 + cài vào đúng thư mục game.'),
      ],
      status: 'Đang chờ bạn bấm Slow Download trong cửa sổ tải Nexus…',
      actionButtons: [button('Hủy', null, () => installDialog.close())],
    });
    postNative({
      type: 'nexus-download',
      url: downloadPageUrl,
      gameId: game.catalog.id,
      modId: String(item.externalId || 'nexus'),
      modName: item.name,
    });
  } else {
    openPage(downloadPageUrl, false);
    installDialog.close();
    activate(byId('tab-installed'), false);
    refreshInbox();
  }
}

window.__modforgeDownloadProgress = fileName => {
  if (installDialog.open) {
    byId('install-status').textContent = `Đang tải tệp “${fileName}” trực tiếp vào kho ModForge…`;
  }
};
window.__modforgeNexusCancelled = () => {
  if (installDialog.open) {
    byId('install-status').textContent = 'Bạn đã đóng cửa sổ tải Nexus. Có thể chọn tệp khác hoặc đóng hộp thoại.';
  }
};
window.__modforgeNexusDownloaded = async payload => {
  if (!payload?.success || !payload.filePath) {
    toast('Tải tệp từ Nexus chưa thành công. Hãy thử lại.', 'warn');
    if (installDialog.open) byId('install-status').textContent = 'Tải tệp bị gián đoạn. Hãy thử bấm Tải & Cài lại.';
    return;
  }
  const game = library.games?.find(g => g.catalog.id === payload.gameId) || active;
  if (!game) return;
  await planAndShowCustomInstall(game, {
    filePath: payload.filePath,
    modId: payload.modId || 'nexus',
    modName: payload.modName || 'Mod từ Nexus',
  });
};

async function startDirectUrlInstallFlow(game, item) {
  setInstallModal({
    title: `Đang tải từ GitHub: ${item.name}`,
    subtitle: game.catalog.displayName,
    bodyNodes: [muted('Đang tải gói phát hành bằng ghd, kiểm tra SHA-256 và phân tích cấu trúc tệp…')],
    actionButtons: [button('Đóng', null, () => installDialog.close())],
  });
  try {
    const res = await api('/api/mods/install-direct', {
      gameId: game.catalog.id,
      directUrl: item.directUrl,
      modId: item.externalId,
      modName: item.name,
      planOnly: true,
    });
    showCustomPlanModal(game, { filePath: res.filePath, modId: item.externalId, modName: item.name }, res.plan);
  } catch (error) {
    setInstallModal({
      title: `Không thể cài: ${item.name}`,
      subtitle: game.catalog.displayName,
      bodyNodes: [el('p', 'block', error.message)],
      actionButtons: [button('Đóng', null, () => installDialog.close())],
    });
  }
}

async function planAndShowCustomInstall(game, meta, targetSubdir = null) {
  setInstallModal({
    title: `Đang phân tích: ${meta.modName}`,
    subtitle: game.catalog.displayName,
    bodyNodes: [muted('Đang giải nén vào vùng cách ly, kiểm tra SHA-256, chữ ký số, kiến trúc PE và 10 khe DLL…')],
    actionButtons: [button('Đóng', null, () => installDialog.close())],
  });
  try {
    const res = await api('/api/mods/plan-custom', {
      gameId: game.catalog.id,
      filePath: meta.filePath,
      modId: meta.modId,
      modName: meta.modName,
      ...(targetSubdir !== null ? { targetSubdir } : {}),
    });
    showCustomPlanModal(game, meta, res.plan);
  } catch (error) {
    setInstallModal({
      title: `Lỗi kiểm tra tệp: ${meta.modName}`,
      subtitle: game.catalog.displayName,
      bodyNodes: [el('p', 'block', error.message)],
      actionButtons: [button('Đóng', null, () => installDialog.close())],
    });
  }
}

function showCustomPlanModal(game, meta, plan) {
  const [label, tone] = verdicts[plan.verdict] || ['Cần lưu ý', 'warn'];
  const blocked = plan.verdict === 'BLOCK';
  const summary = el('div', 'plan-summary',
    el('div', 'badges', el('span', `pill ${tone}`, icon(tone), label), pill(plan.installKind === 'external-tool' ? 'Kho ngoài game' : 'Cài trong game')),
    el('div', '', plan.strategyLabelVi),
    el('div', 'muted', 'SHA-256: ', code(plan.sha256 || 'Chưa rõ')));
  for (const reason of plan.reasonsVi || []) {
    summary.append(el('div', `inline-note ${tone}`, icon(tone), el('span', '', reason)));
  }

  const fileRows = (plan.files || []).slice(0, 40).map(f => el('div', 'plan-file-row',
    code(f.destRelPath),
    el('span', 'muted', humanSize(f.sizeBytes))));
  if ((plan.files || []).length > 40) {
    fileRows.push(muted(`… và còn ${(plan.files.length - 40)} tệp khác.`));
  }
  const filesBox = el('div', 'plan-files', ...fileRows);

  const nodes = [summary, el('h3', '', `Danh sách tệp sẽ cài (${plan.files?.length || 0} tệp)`), filesBox];
  let subdirInput = null;
  if (plan.installKind !== 'external-tool') {
    subdirInput = el('input', '');
    subdirInput.type = 'text';
    subdirInput.value = plan.targetSubdir || '';
    subdirInput.placeholder = '(Để trống = thư mục gốc game)';
    const recheckBtn = button('Đổi đích & kiểm lại', 'scan', () => planAndShowCustomInstall(game, meta, subdirInput.value.trim()));
    nodes.push(el('label', 'target-field', 'Thư mục đích trong game (tùy chọn sửa nếu cần):', el('div', 'actions', subdirInput, recheckBtn)));
  }

  const aiBox = el('div', 'ai-output');
  const aiPkgBtn = button('AI đọc gói & README', 'spark', async () => {
    aiPkgBtn.disabled = true;
    aiBox.replaceChildren(muted('Trợ lý AI đang đọc danh sách tệp, README và đối chiếu khe DLL…'));
    try {
      const res = await api('/api/ai/analyze-package', {
        gameId: game.catalog.id,
        filePath: meta.filePath,
        modId: meta.modId,
        modName: meta.modName,
        ...(subdirInput ? { targetSubdir: subdirInput.value.trim() } : {}),
      });
      aiBox.replaceChildren(
        el('div', 'ai-meta', `Phân tích bởi ${res.model}${res.hasReadme ? ' · Đã đọc README trong gói' : ''}`),
        renderAiText(res.analysis),
      );
    } catch (error) {
      aiBox.replaceChildren(el('p', 'block', error.message));
    } finally {
      aiPkgBtn.disabled = false;
    }
  });
  nodes.push(aiBox);

  const actionButtons = [button('Hủy', null, () => installDialog.close()), aiPkgBtn];
  if (!blocked) {
    const installBtn = mutation('Xác nhận cài vào game', 'download', async () => {
      installBtn.disabled = true;
      byId('install-status').textContent = 'Đang sao lưu bản gốc và cài mod vào game…';
      await write(async () => {
        const res = await api('/api/mods/install-custom', {
          gameId: game.catalog.id,
          filePath: meta.filePath,
          modId: meta.modId,
          modName: meta.modName,
          ...(subdirInput ? { targetSubdir: subdirInput.value.trim() } : {}),
        });
        await updateGame(game, res);
        installDialog.close();
        toast(`Đã cài xong ${meta.modName} (${res.plan?.files?.length || 0} tệp) — có thể gỡ 1 chạm trong mục Đã Cài.`);
      });
    }, 'primary');
    actionButtons.push(installBtn);
  }
  setInstallModal({
    title: blocked ? `Đã chặn cài: ${meta.modName}` : `Sẵn sàng cài: ${meta.modName}`,
    subtitle: `${game.catalog.displayName} · Tự động sao lưu tệp gốc & hoàn tác 1 chạm`,
    bodyNodes: nodes,
    actionButtons,
  });
}

function renderBrowseCatalog() {
  const grid = byId('catalog-grid');
  const countEl = byId('catalog-count');
  const statusEl = byId('catalog-status');
  const moreBtn = byId('catalog-more');
  const { items, totalNexusCount, hasMore, loading, error } = browseState;
  const source = byId('catalog-source').value;
  const shownTotal = source === 'github' ? items.length : Math.max(totalNexusCount, items.length);
  countEl.textContent = loading && !items.length ? '…' : count(shownTotal);

  if (loading && !items.length) {
    statusEl.textContent = 'Đang tải danh sách mod trực tiếp từ Nexus Mods…';
    grid.replaceChildren(el('div', 'catalog-empty', 'Đang nạp toàn bộ kho mod khả dụng cho game này…'));
    moreBtn.hidden = true;
    return;
  }
  if (error && !items.length) {
    statusEl.textContent = `Không kết nối được Nexus (${error}).`;
    grid.replaceChildren(el('div', 'catalog-empty', `Không tải được kho mod trực tuyến (${error}). Kiểm tra mạng rồi thử lại.`));
    moreBtn.hidden = true;
    return;
  }
  if (!items.length) {
    statusEl.textContent = 'Không có kết quả khớp bộ lọc.';
    grid.replaceChildren(el('div', 'catalog-empty', 'Không tìm thấy mod phù hợp. Hãy xóa bớt từ khóa hoặc đổi nguồn.'));
    moreBtn.hidden = true;
    return;
  }
  statusEl.textContent = `Đang hiển thị ${count(items.length)} / ${count(shownTotal)} mod${error ? ` · Lưu ý: ${error}` : ''}`;
  grid.replaceChildren(...items.map(item => browseCard(item, active)));
  if (hasMore) {
    const remaining = Math.max(0, totalNexusCount - browseState.nextOffset);
    moreBtn.hidden = false;
    moreBtn.disabled = loading;
    moreBtn.textContent = loading ? 'Đang tải thêm…' : `Tải thêm mod (còn ${count(remaining)} mod)`;
  } else {
    moreBtn.hidden = true;
  }
}

async function loadBrowseCatalog(append = false) {
  if (!active) return;
  const game = active;
  browseRequest?.abort();
  const { signal } = browseRequest = new AbortController();
  const offset = append ? browseState.nextOffset : 0;
  browseState = append
    ? { ...browseState, loading: true }
    : { items: [], totalNexusCount: 0, nextOffset: 0, hasMore: false, loading: true, error: null };
  renderBrowseCatalog();
  try {
    const params = new URLSearchParams({
      q: byId('catalog-query').value.trim(),
      sort: byId('catalog-sort').value,
      source: byId('catalog-source').value,
      offset: String(offset),
      count: '24',
      adult: byId('catalog-adult').checked ? '1' : '0',
    });
    const res = await api(`${gamePath(game)}/browse?${params}`, undefined, signal);
    if (signal.aborted || game !== active) return;
    browseState = {
      items: append ? [...browseState.items, ...(res.items || [])] : (res.items || []),
      totalNexusCount: res.totalNexusCount ?? 0,
      nextOffset: res.nextOffset ?? 0,
      hasMore: Boolean(res.hasMore),
      loading: false,
      error: res.nexusError || null,
    };
    renderBrowseCatalog();
  } catch (error) {
    if (signal.aborted) return;
    browseState = { ...browseState, loading: false, error: error.message };
    renderBrowseCatalog();
  }
}

byId('catalog-controls').onsubmit = event => { event.preventDefault(); clearTimeout(browseTimer); loadBrowseCatalog(false); };
byId('catalog-query').oninput = () => { clearTimeout(browseTimer); browseTimer = setTimeout(() => loadBrowseCatalog(false), 320); };
byId('catalog-sort').onchange = () => loadBrowseCatalog(false);
byId('catalog-source').onchange = () => loadBrowseCatalog(false);
byId('catalog-adult').onchange = () => loadBrowseCatalog(false);
byId('catalog-more').onclick = () => loadBrowseCatalog(true);
byId('open-folder').onclick = async () => {
  if (!active) return;
  try { await api(`${gamePath(active)}/open-folder`, {}); }
  catch (error) { toast(error.message, 'block'); }
};

function renderInlineNodes(text) {
  const nodes = [];
  const re = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
  let last = 0;
  for (const m of String(text || '').matchAll(re)) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) nodes.push(el('strong', '', tok.slice(2, -2)));
    else nodes.push(code(tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderAiText(text) {
  const frag = document.createDocumentFragment();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^-{3,}$/.test(line)) continue;
    const h = line.match(/^#{1,4}\s+(.+)$/);
    if (h) {
      frag.append(el('div', 'ai-heading', ...renderInlineNodes(h[1])));
      continue;
    }
    const b = line.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
    if (b) {
      frag.append(el('div', 'ai-bullet', '• ', ...renderInlineNodes(b[1])));
      continue;
    }
    frag.append(el('p', '', ...renderInlineNodes(line)));
  }
  return frag;
}
const aiDialog = byId('ai-dialog');
let aiMode = 'advise';
byId('close-ai').onclick = () => aiDialog.close();

function setAiMode(mode) {
  aiMode = mode;
  byId('ai-mode-advise').setAttribute('aria-pressed', String(mode === 'advise'));
  byId('ai-mode-diagnose').setAttribute('aria-pressed', String(mode === 'diagnose'));
  byId('ai-logs-wrap').hidden = mode !== 'diagnose';
  const input = byId('ai-input');
  input.placeholder = mode === 'advise'
    ? 'VD: Gợi ý combo mod đẹp nhất và an toàn cho bản EXE hiện tại, không xung đột khe DLL…'
    : 'VD: Game bị văng mã 0xc0000005 hoặc đứng màn hình tải sau khi cài mod — dán mô tả hoặc log vào đây…';
  const chips = mode === 'advise'
    ? [
      'Gợi ý combo mod an toàn nhất cho game này trên máy tôi',
      'Mod nào giúp hình ảnh / HDR / 32:9 đẹp hơn mà không gây crash?',
      'Những khe DLL hay rủi ro nào cần tránh ở game này?',
    ]
    : [
      'Phân tích log hiện có và kiểm tra xung đột giữa các mod đã cài',
      'Game bị đứng màn hình tải map hoặc load rất lâu — nguyên nhân gì?',
      'Game crash thoát ra desktop (0xc0000005) — nên gỡ mod nào trước?',
    ];
  byId('ai-quick').replaceChildren(...chips.map(text => button(text, null, () => {
    input.value = text;
    byId('ai-form').requestSubmit();
  })));
}
byId('ai-mode-advise').onclick = () => setAiMode('advise');
byId('ai-mode-diagnose').onclick = () => setAiMode('diagnose');

function openAiDialog(mode = 'advise') {
  if (!active) return;
  byId('ai-title').textContent = `Trợ lý AI · ${active.catalog.displayName}`;
  const llm = health.llm;
  byId('ai-subtitle').textContent = llm?.available
    ? `Đang dùng ${llm.model} (dữ liệu quét EXE, 10 khe DLL & mod thật trên máy · không tiết lộ cốt truyện)`
    : 'Chưa kết nối máy chủ AI — vào Cài đặt để nhập địa chỉ LLM (VD: Ollama / llama.cpp / OpenAI).';
  byId('ai-output').replaceChildren();
  byId('ai-footer').replaceChildren(button('Đóng', null, () => aiDialog.close()));
  setAiMode(mode);
  if (!aiDialog.open) aiDialog.showModal();
}
byId('ai-assistant').onclick = () => openAiDialog('advise');

byId('ai-form').onsubmit = async event => {
  event.preventDefault();
  if (!active) return;
  const text = byId('ai-input').value.trim();
  if (!text) return;
  const btn = byId('ai-submit');
  const out = byId('ai-output');
  btn.disabled = true;
  out.replaceChildren(muted(aiMode === 'diagnose' ? 'Đang đọc log game, đối chiếu khe DLL và phân tích lỗi…' : 'Trợ lý AI đang đối chiếu bản EXE, khe DLL và kho mod…'));
  try {
    if (aiMode === 'diagnose') {
      const res = await api('/api/ai/diagnose', {
        gameId: active.catalog.id,
        issueText: text,
        includeLogs: byId('ai-include-logs').checked,
      });
      out.replaceChildren(
        el('div', 'ai-meta', `Chẩn đoán bởi ${res.model}${res.readLogs ? ' · Đã đọc log trong thư mục game' : ' · Không thấy log lỗi mới'}`),
        renderAiText(res.diagnosis),
      );
    } else {
      const res = await api('/api/ai/advise', {
        gameId: active.catalog.id,
        prompt: text,
        availableMods: browseState.items.slice(0, 18),
      });
      out.replaceChildren(
        el('div', 'ai-meta', `Tư vấn bởi ${res.model}`),
        renderAiText(res.answer),
      );
    }
  } catch (error) {
    out.replaceChildren(el('p', 'block', error.message));
  } finally {
    btn.disabled = false;
  }
};

async function openAiModSummary(game, item) {
  openAiDialog('advise');
  byId('ai-title').textContent = `AI đánh giá: ${item.name}`;
  const out = byId('ai-output');
  out.replaceChildren(muted('Đang dịch mô tả và kiểm tra độ tương thích với bản game trên máy…'));
  const footerBtns = [button('Đóng', null, () => aiDialog.close())];
  if (item.source === 'nexus') {
    footerBtns.push(mutation('Cài thẳng mod này', 'download', () => { aiDialog.close(); startNexusInstallFlow(game, item); }, 'primary'));
  } else if (item.directUrl) {
    footerBtns.push(mutation('Cài thẳng mod này', 'download', () => { aiDialog.close(); startDirectUrlInstallFlow(game, item); }, 'primary'));
  }
  byId('ai-footer').replaceChildren(...footerBtns);
  try {
    const res = await api('/api/ai/summarize-mod', { gameId: game.catalog.id, mod: item });
    out.replaceChildren(
      el('div', 'ai-meta', `Tóm tắt & đối chiếu bởi ${res.model}`),
      renderAiText(res.summary),
    );
  } catch (error) {
    out.replaceChildren(el('p', 'block', error.message));
  }
}
async function updateGame(game, result) {
  const fresh = result.game || (await api(gamePath(game))).game;
  const index = library.games.indexOf(game);
  if (!fresh || index < 0) throw new Error('Không đọc được dữ liệu game sau khi cập nhật.');
  library.games[index] = fresh;
  if (game === active) selectGame(fresh);
  else renderRail();
  return fresh;
}
async function installMod(game, recipe, btn, file) {
  const { verdict, reason } = compatibility(game, recipe);
  if (verdict === 'BLOCK' || findInstalled(game, recipe) || writing) return;
  if (file || verdict === 'WARN') {
    const lines = [game.catalog.displayName, recipe.name, file?.fullPath, recipe.caveatVi, reason,
      file && 'Chỉ tiếp tục nếu tệp này đúng với mod đã chọn.'];
    const message = [...new Set(lines.filter(Boolean))].join('\n');
    if (!await confirmAction('Xác nhận cài mod', message, 'Tiếp tục cài', false)) return;
  }
  await write(async () => {
    const original = [...btn.childNodes];
    btn.setAttribute('aria-busy', 'true');
    btn.textContent = file ? 'Đang kiểm tra và cài…' : recipe.source.type === 'config-tweak' ? 'Đang áp dụng…' : 'Đang tải và cài…';
    try {
      const payload = { gameId: game.catalog.id, recipeId: recipe.id };
      if (file) payload.localArchivePath = file.fullPath;
      const result = await api('/api/mods/install-recipe', payload);
      const hashes = (result.downloadReceipts || []).filter(r => r.sha256).map(r => ({ label: 'SHA-256 tệp tải về', hash: r.sha256 }));
      const mod = result.game && findInstalled(result.game, recipe);
      for (const f of mod?.files ?? result.deployment?.verifiedFiles ?? []) {
        if (f.afterSha256 || f.sha256) hashes.push({ label: `SHA-256 sau khi cài · ${f.relPath || recipe.name}`, hash: f.afterSha256 || f.sha256 });
      }
      receipts.set(recipe.id, hashes);
      if (selectedRecipe === recipe.id) selectedRecipe = null;
      await updateGame(game, result);
      toast(`Đã cài ${recipe.name}. ${hashes.length ? 'Xem SHA-256 trong Đề xuất chuẩn.' : 'Kiểm tra tệp trong mục Đã Cài.'}`);
    } finally {
      btn.removeAttribute('aria-busy');
      btn.replaceChildren(...original);
    }
  });
}
function removeButton(game, mod) {
  if (!modId(mod)) return button('Thiếu mã mod', 'block');
  return mutation('Gỡ mod này', 'undo', () => rollback(game, mod), 'danger');
}
async function rollback(game, mod) {
  const name = mod ? modName(game, mod) : game.catalog.displayName;
  const title = mod ? 'Gỡ mod này?' : 'Hoàn tác về gốc?';
  const scope = mod ? 'Gỡ các tệp của mod này' : 'Gỡ toàn bộ mod do ModForge cài cho game này';
  if (!await confirmAction(title, `${name}\n${scope} và khôi phục tệp gốc. ModForge sẽ bỏ qua tệp đã bị sửa ngoài ứng dụng.`, mod ? 'Gỡ mod' : 'Hoàn tác về gốc')) return;
  write(async () => {
    const payload = { gameId: game.catalog.id };
    if (mod) payload.modId = modId(mod);
    const result = await api('/api/mods/rollback', payload);
    const stats = result.rollback || result;
    const skipped = stats.skippedModified?.length ?? stats.skippedModified ?? 0;
    for (const item of mod ? [mod] : installed(game)) receipts.delete(item.recipeId || modId(item));
    await updateGame(game, result);
    toast(`${name}: đã khôi phục ${count(stats.restoredCount)} tệp, gỡ ${count(stats.removedCount)} tệp.${skipped ? ` Bỏ qua ${skipped} tệp đã sửa. Kiểm tra lại trước khi gỡ.` : ''}`, skipped ? 'warn' : 'safe');
  });
}
byId('rollback').onclick = () => rollback(active);
byId('backup').onclick = () => write(async () => {
  const game = active;
  const result = await api(`${gamePath(game)}/backup-saves`, {});
  await updateGame(game, result);
  toast(`Đã sao lưu ${count(result.snapshot.totalFiles)} tệp Save của ${game.catalog.displayName}.`);
});

// Provider text is not displayed as markup or used to trigger direct downloads.
function searchRow(item, game) {
  const source = { nexus: 'Nexus Mods', github: 'GitHub', curated: 'Đề xuất' }[item.source];
  const tile = el('div', 'cat-tile', icon(item.source === 'nexus' ? 'open' : 'layers'));
  const head = el('div', 'entry-head', el('h3', '', item.name), pill(source));
  if (item.version) head.append(pill(`v${item.version}`, 'slot-tag'));
  if (item.compatibilityHint === 'OLDER_THAN_EXE') head.append(el('span', 'pill warn', icon('warn'), 'Cũ hơn ngày build EXE'));
  else if (item.compatibilityHint === 'CHECK_MANUALLY') head.append(pill('Kiểm tra thủ công', 'warn'));
  const details = [item.author, item.updatedAt && date(item.updatedAt), item.endorsements != null && `${count(item.endorsements)} lượt đề cử`, item.downloads != null && `${count(item.downloads)} lượt tải`].filter(Boolean);
  const description = el('div', 'entry-copy', head, details.length && el('p', '', details.join(' · ')),
    item.compatibilityNoteVi && el('div', 'inline-note', icon('safe'), el('span', '', item.compatibilityNoteVi)));
  const nexus = item.source === 'nexus' || item.downloadMode === 'nexus-free-browser';
  const recipe = game.catalog.recipes.find(r => r.id === item.externalId);
  let address = item.pageUrl || recipe?.source.homepageUrl;
  if (nexus && recipe && isNexus(recipe)) address = filesUrl(recipe.source);
  const action = address ? button(nexus ? 'Mở trang Nexus Free' : 'Xem Release / Tải', 'open', () => openPage(address, nexus)) :
    button('Xem đề xuất', 'layers', () => activate(byId('tab-recipes'), true));
  return el('article', 'entry', tile, description, el('div', 'actions', action));
}
byId('search-form').onsubmit = async event => {
  event.preventDefault();
  const query = byId('query').value.trim();
  const status = byId('search-status');
  searchRequest?.abort();
  byId('results').replaceChildren();
  if (!query) { status.textContent = 'Hãy nhập từ khóa tìm kiếm.'; return; }
  const game = active;
  const { signal } = searchRequest = new AbortController();
  status.textContent = 'Đang tìm trong đề xuất, GitHub và Nexus…';
  try {
    const params = new URLSearchParams({ gameId: game.catalog.id, q: query });
    const { results } = await api(`/api/search?${params}`, undefined, signal);
    if (signal.aborted) return;
    byId('results').replaceChildren(...results.map(item => searchRow(item, game)));
    status.textContent = results.length ? `${count(results.length)} kết quả cho “${query}”` : 'Không tìm thấy mod. Hãy thử từ khóa ngắn hơn.';
  } catch (error) {
    if (!signal.aborted) status.textContent = `${error.message} Kiểm tra kết nối mạng rồi tìm lại.`;
  }
};

// Inspector and local files
function tableRow(...values) {
  return el('tr', '', ...values.map(value => el('td', '', value ?? 'Không có')));
}
function renderSystem() {
  const { slots, scan } = active;
  const states = {
    free: ['Trống', 'safe', 'is-free', 'Trống'],
    'occupied-vanilla': ['Gốc / Launcher — Đã khóa', 'warn', 'is-locked', 'Khóa gốc'],
    'occupied-mod': ['ModForge đang dùng', 'installed', 'is-mod', 'ModForge'],
  };
  byId('slot-strip').replaceChildren(...slots.map(item => {
    const [, , chipClass, shortState] = states[item.status] || ['Chưa rõ', 'warn', 'is-locked', 'Chưa rõ'];
    const chip = el('div', `slot-chip ${chipClass}`,
      el('span', 'slot-chip-name', el('span', 'dot'), code(item.slot)),
      el('span', 'slot-chip-state', shortState));
    chip.title = `${item.slot} · ${item.ownerName || 'Trống'} · ${item.noteVi || ''}`.trim();
    return chip;
  }));
  byId('slot-rows').replaceChildren(...slots.map(item => {
    const [text, tone] = states[item.status] || ['Chưa rõ', 'warn'];
    return tableRow(code(item.slot), pill(text, tone), item.ownerName || 'Không có',
      item.sizeBytes == null ? 'Không có' : bytes(item.sizeBytes), item.noteVi || 'Không có');
  }));
  const metadata = byId('metadata');
  const grid = el('div', 'bento-grid');
  metadata.replaceChildren(el('h2', '', 'Thông tin hệ thống'), grid);
  function field(label, values, wide = false) {
    grid.append(el('dl', wide ? 'info info-wide' : 'info', el('dt', '', label), el('dd', '', ...(values.length ? values : ['Không tìm thấy']))));
  }
  function binary(item) {
    return el('div', '', code(item.relPath || item.name), el('div', 'meta', bytes(item.sizeBytes), item.arch,
      item.peTimestampUtc && el('span', '', 'Dấu thời gian PE', code(item.peTimestampUtc))));
  }
  field('Thư mục game', [code(scan.path)], true);
  field('Tệp thực thi', scan.executables.map(binary));
  field('DLL nâng độ phân giải', scan.upscalers.map(binary));
  field('Trình điều khiển nhân', scan.kernelDrivers.map(binary));
  field('Thư mục Save', scan.saveLocations.map(item => el('div', '', code(item.resolvedPath),
    muted(item.exists ? `${count(item.fileCount)} tệp` : 'Chưa có thư mục'))));
}
function renderInstalled() {
  const game = active;
  const mods = installed(game);
  byId('mods').replaceChildren(...mods.map(mod => el('div', 'row',
    el('div', '', el('h3', '', modName(game, mod)), el('div', 'meta', date(mod.installedAtUtc, true), mod.proxySlot && code(mod.proxySlot))),
    removeButton(game, mod))));
  if (!mods.length) byId('mods').append(muted('Chưa có mod nào do ModForge cài cho game này.'));
  const rows = mods.flatMap(mod => (mod.files || []).map(file => {
    const hash = el('div', '');
    if (file.beforeSha256) hash.append(hashLine('Gốc', file.beforeSha256));
    hash.append(hashLine('Sau khi cài', file.afterSha256));
    return tableRow(code(file.relPath), modName(game, mod), file.beforeSha256 || file.action === 'replaced' ? 'Thay thế' : 'Thêm mới', hash);
  }));
  byId('manifest').hidden = !rows.length;
  byId('file-rows').replaceChildren(...rows);
  const snapshots = byId('snapshots');
  snapshots.replaceChildren();
  if (health.savesBackupRoot) snapshots.append(el('div', 'row', el('span', 'muted', code(`${health.savesBackupRoot}\\${game.catalog.id}`))));
  if (!game.saveBackups.length) snapshots.append(muted('Chưa có bản sao lưu. Chọn “Sao lưu Save” để tạo bản đầu tiên.'));
  for (const snapshot of game.saveBackups) {
    snapshots.append(el('div', 'row', date(snapshot.timestampUtc, true), `${count(snapshot.totalFiles)} tệp`, bytes(snapshot.totalBytes)));
  }
}
function inspection(report) {
  const result = el('div', 'receipt', hashLine('SHA-256 của tệp', report.sha256));
  const risks = { low: ['Rủi ro thấp', 'safe'], medium: ['Cần lưu ý', 'warn'], high: ['Rủi ro cao', 'block'] };
  for (const item of report.safetyReport || []) {
    const [label, tone] = risks[item.riskLevel] || ['Chưa đánh giá', 'warn'];
    const signature = item.authenticode;
    const signed = signature?.status === 'HashMismatch' ? 'Chữ ký không khớp' : signature?.isSigned ? 'Có chữ ký' : 'Chưa xác nhận chữ ký';
    result.append(el('div', 'badges', pill(label, tone), signed, signature?.signerSubject), code(item.filePath),
      el('div', 'meta', item.pe?.valid ? `PE ${item.pe.arch}` : 'Không có thông tin PE', item.pe?.peTimestampUtc && code(item.pe.peTimestampUtc)));
    for (const warning of item.warningsVi || []) result.append(el('p', 'warn', warning));
  }
  if (!report.safetyReport?.length) result.append(muted('Không có kết quả kiểm tra PE.'));
  if (report.extractedFiles?.length) {
    const details = el('details', '', el('summary', '', `Tệp bên trong (${report.extractedFiles.length})`));
    for (const file of report.extractedFiles) details.append(code(file.relPath));
    result.append(details);
  }
  return result;
}
function inboxRow(game, file, recipes) {
  const identity = JSON.stringify([file.fullPath, file.sizeBytes, file.mtimeUtc]);
  const row = el('article', 'inbox-file', el('h3', '', code(file.name)),
    el('div', 'meta', file.source === 'inbox' ? 'Hộp thư' : 'Thư mục tải xuống', bytes(file.sizeBytes), date(file.mtimeUtc, true)), muted(code(file.fullPath)));
  const output = el('div', '');
  const inspect = button('Kiểm tra SHA-256 & PE', 'safe', async () => {
    inspect.disabled = true;
    output.replaceChildren(muted('Đang kiểm tra tệp…'));
    try {
      const { report } = await api('/api/inbox/inspect', { filePath: file.fullPath });
      inspections.set(identity, report);
      output.replaceChildren(inspection(report));
    } catch (error) {
      output.replaceChildren(el('p', 'block', `${error.message} Làm mới Hộp thư rồi kiểm tra lại.`));
    } finally { inspect.disabled = false; }
  });
  const smartInstall = mutation('Cài thông minh', 'download', () => {
    planAndShowCustomInstall(game, {
      filePath: file.fullPath,
      modId: file.name,
      modName: file.name.replace(/\.(?:zip|7z|rar)$/i, ''),
    });
  }, 'primary');
  const actions = el('div', 'actions', smartInstall, inspect);
  if (recipes.length) {
    const select = el('select', '');
    select.setAttribute('aria-label', `Chọn mod Nexus cho ${file.name}`);
    select.add(new Option('Chọn mod Nexus', ''));
    for (const recipe of recipes) select.add(new Option(recipe.name, recipe.id));
    if (recipes.some(r => r.id === selectedRecipe)) select.value = selectedRecipe;
    const attach = mutation('Cài từ tệp', 'download', () => {
      const target = recipes.find(recipe => recipe.id === select.value);
      if (target) installMod(game, target, attach, file);
    }, 'primary');
    select.onchange = () => {
      attach.toggleAttribute('data-unavailable', !select.value);
      attach.disabled = writing || !select.value;
    };
    select.onchange();
    actions.append(select, attach);
  }
  if (inspections.has(identity)) output.append(inspection(inspections.get(identity)));
  row.append(actions, output);
  return row;
}
function renderInbox() {
  const inbox = byId('inbox');
  if (!inboxFiles) return;
  const recipes = active.catalog.recipes.filter(recipe => canAttach(active, recipe));
  inbox.replaceChildren();
  if (!inboxFiles.length) {
    inbox.append(muted('Chưa có tệp. Tải xong, hãy chọn “Làm mới”.'));
    return;
  }
  for (const file of inboxFiles) inbox.append(inboxRow(active, file, recipes));
}
async function refreshInbox() {
  if (inboxRequest) return;
  inboxRequest = true;
  byId('refresh-inbox').disabled = true;
  inboxFiles = null;
  byId('inbox').replaceChildren(muted('Đang tìm tệp tải về…'));
  try {
    const result = await api('/api/inbox');
    inboxFiles = result.files;
    renderInbox();
  } catch (error) {
    byId('inbox').replaceChildren(el('p', 'block', `${error.message} Kiểm tra thư mục tải xuống rồi làm mới.`));
  } finally {
    inboxRequest = false;
    byId('refresh-inbox').disabled = false;
  }
}
byId('refresh-inbox').onclick = refreshInbox;

// Catalog IDs select the focused card; commands always use the fleet ID.
let studioData, studioBusy = false, studioTier = 0;
const studioVerdicts = new Map([
  ['VERIFIED_UPGRADED', ['Đã nâng chuẩn', 'safe']],
  ['PENDING_LIVE', ['Đang chờ live', 'warn']],
  ['AUTO_REVERTED', ['Đã hoàn tác', 'installed']],
  ['INFRA_BLOCKED', ['Hạ tầng bị chặn', 'block']],
]);
const studioActions = { scan: 'Quét đội hình', 'nvdrs-probe': 'Kiểm tra NVDRS', apply: 'Nâng chuẩn', revert: 'Hoàn tác', verify: 'Kiểm tra' };
const studioStatus = byId('studio-status');
const studioScan = byId('studio-scan');
const studioProbe = byId('studio-probe');
studioScan.onclick = () => studioAction('scan');
studioProbe.onclick = () => studioAction('nvdrs-probe');
const tierButtons = byId('studio-filters').querySelectorAll('button');
for (const btn of tierButtons) btn.onclick = () => {
  studioTier = Number(btn.dataset.tier);
  renderStudioGames();
};

function studioComparison(game) {
  const dialog = byId('studio-dialog');
  const viewer = byId('studio-image');
  const status = byId('studio-image-status');
  const full = byId('studio-full');
  const crop = byId('studio-crop');
  byId('studio-image-title').textContent = game.title;
  full.disabled = !game.compare_full_rel;
  crop.disabled = !game.compare_crop_rel;
  function show(detail) {
    full.setAttribute('aria-pressed', String(!detail));
    crop.setAttribute('aria-pressed', String(detail));
    const image = el('img');
    image.alt = `${game.title} · ${detail ? crop.textContent : full.textContent}`;
    status.textContent = 'Đang tải ảnh…';
    image.onload = () => { if (image.isConnected) status.textContent = ''; };
    image.onerror = () => {
      if (!image.isConnected) return;
      image.remove();
      status.textContent = 'Không mở được ảnh. Hãy kiểm tra lại dữ liệu so sánh.';
    };
    viewer.replaceChildren(image);
    image.src = `/api/studio/image?${new URLSearchParams({ path: detail ? game.compare_crop_rel : game.compare_full_rel })}`;
  }
  full.onclick = () => show(false);
  crop.onclick = () => show(true);
  dialog.onclose = () => viewer.replaceChildren();
  dialog.showModal();
  show(full.disabled);
}

function studioMetrics(metrics = {}) {
  const list = el('dl', 'studio-metrics');
  for (const [label, before, after, unit] of [
    ['1% Low', 'fps_1pct_low_before', 'fps_1pct_low_after', ' fps'],
    ['P99', 'frametime_p99_ms_before', 'frametime_p99_ms_after', ' ms'],
    ['p10', 'vanilla_p10', 'mod_p10', ''],
    ['white_clip', 'vanilla_white_clip_pct', 'mod_white_clip_pct', '%'],
  ]) {
    const values = [metrics?.[before], metrics?.[after]];
    if (!values.some(Number.isFinite)) continue;
    const pair = values.map(v => Number.isFinite(v) ? count(v) : '—').join(' → ');
    list.append(el('div', '', el('dt', '', label), el('dd', '', pair + unit)));
  }
  return list;
}

function studioCard(game, focused) {
  const [label, tone] = studioVerdicts.get(game.live_verdict) ?? [game.live_verdict || 'Chưa kiểm tra', ''];
  const verdict = pill(label, tone);
  verdict.title = game.live_verdict || label;
  const display = game.target_display === 'G91SD' ? 'G91SD 32:9' :
    game.target_display === 'LG' ? 'LG 4K' : game.target_display || 'Chưa rõ màn hình';
  const heading = el('div', 'badges', focused && pill('Đang chọn', 'installed'),
    el('h3', '', game.title), game.tier && pill(`Tầng ${game.tier}`), pill(display));
  const version = v => v?.replace(/^(\d+\.\d+\.\d+)\.0$/, '$1') || '—';
  const dlss = game.dlss_version_current || game.dlss_version_baseline
    ? `${version(game.dlss_version_baseline)} → ${version(game.dlss_version_current)}` : 'Chưa có';
  const hdr = game.renodx_verified ? 'Đã xác minh' : game.renodx_installed ? 'Đã cài' : 'Chưa cài';
  const layers = el('div', 'badges studio-layers', pill(`DLSS · ${dlss}`), pill(`RenoDX HDR · ${hdr}`));
  if (game.framegen_3090_supported) {
    layers.append(pill(`Frame Gen 3090 · ${game.framegen_3090_installed ? game.framegen_3090_mode || 'Đã cài' : 'Chưa cài'}`));
  }
  const controls = el('div', 'actions');
  for (const action of ['apply', 'revert', 'verify']) {
    const btn = mutation(studioActions[action], action === 'revert' ? 'undo' : null, () => studioAction(action, game),
      action === 'apply' && focused ? 'primary' : '');
    const noBackup = action === 'revert' && !game.has_backup;
    if (noBackup) btn.title = 'Chưa có bản sao lưu để hoàn tác.';
    btn.toggleAttribute('data-unavailable', !studioData.toolPresent || noBackup);
    controls.append(btn);
  }
  if (game.compare_full_rel || game.compare_crop_rel) {
    const compare = button('Xem ảnh Gốc | Mod', 'monitor', () => studioComparison(game));
    compare.setAttribute('aria-haspopup', 'dialog');
    controls.append(compare);
  }
  const card = el('article', 'studio-card', el('div', 'line', heading, verdict), layers, studioMetrics(game.metrics), controls);
  if (focused) card.setAttribute('aria-current', 'true');
  return card;
}

function renderStudioGames() {
  const games = studioData.fleet?.games ?? [];
  const selected = games.find(g => (g.modforge_id || g.game_id) === active?.catalog.id);
  const visible = games.filter(g => !studioTier || g.tier === studioTier);
  for (const btn of tierButtons) btn.setAttribute('aria-pressed', String(Number(btn.dataset.tier) === studioTier));
  const list = byId('studio-games');
  list.replaceChildren();
  if (visible.includes(selected)) list.append(studioCard(selected, true));
  for (const game of visible) if (game !== selected) list.append(studioCard(game, false));
  if (games.length && !visible.length) list.append(muted('Không có game ở tầng này. Chọn “Tất cả” để xem đội hình.'));
  syncLocks();
}

function studioNvdrsStatus(nvdrs) {
  if (nvdrs?.probe_rc?.save_rc == null || nvdrs.user_writable == null) {
    return ['NVDRS · Chưa xác minh quyền lưu', 'warn'];
  }
  return nvdrs.user_writable ? ['NVDRS · Ghi được', 'safe'] : ['NVDRS · Chỉ đọc', 'warn'];
}

function renderStudio(data) {
  studioData = data;
  const { fleet, toolPresent, error } = data;
  const games = fleet?.games ?? [];
  for (const btn of [studioScan, studioProbe]) btn.toggleAttribute('data-unavailable', !toolPresent);
  byId('studio-count').textContent = games.length;
  byId('studio-updated').textContent = fleet?.generated_utc ? `Cập nhật ${date(fleet.generated_utc, true)}` : '';
  const hardware = byId('studio-hardware');
  hardware.replaceChildren();
  if (fleet) {
    const donor = fleet.donor_dlss;
    hardware.append(pill(`${fleet.host_gpu || 'Chưa rõ GPU'} · Driver ${fleet.driver_version || '—'}`),
      pill(`DLSS ${donor?.version || '—'} · NVIDIA ${donor?.authenticode || 'Chưa xác minh'}`),
      pill(...studioNvdrsStatus(fleet.nvdrs)));
  }
  studioStatus.textContent = error || (!toolPresent ? 'Thiếu tools/pc_fleet_uplift.py trong kho ModForge. Các thao tác đang tắt.' : '');
  byId('studio-empty').hidden = games.length > 0;
  byId('studio-tools').hidden = !games.length;
  const summary = byId('studio-summary');
  summary.replaceChildren();
  for (const [key, [label, tone]] of studioVerdicts) {
    const total = games.filter(g => g.live_verdict === key).length;
    if (key !== 'INFRA_BLOCKED' || total) summary.append(el('span', '', el('strong', tone, total), ` ${label}`));
  }
  renderStudioGames();
}

async function refreshStudio() {
  if (studioBusy) return;
  studioBusy = true;
  studioStatus.textContent = 'Đang đọc đội hình…';
  try { renderStudio(await api('/api/studio/fleet')); }
  catch (error) { renderStudio({ fleet: null, toolPresent: false, error: error.message }); }
  finally { studioBusy = false; }
}

function studioAction(action, game) {
  if (studioBusy) return;
  return write(async () => {
    studioBusy = true;
    const label = [studioActions[action], game?.title].filter(Boolean).join(' · ');
    studioStatus.textContent = `${label}…`;
    try {
      const body = { action, gameId: game?.game_id };
      if (action === 'apply') {
        const layers = (game.layers_supported || []).filter(layer => layer !== 'nvdrs' && layer !== 'all');
        body.layers = layers.length ? layers : ['dlss'];
        body.preset = 'recommended';
      }
      const { result, fleet } = await api('/api/studio/action', body);
      renderStudio({ fleet, toolPresent: true });
      if (action === 'nvdrs-probe') {
        const probe = result.nvdrs ?? (result.user_writable != null ? result : fleet?.nvdrs);
        toast(...studioNvdrsStatus(probe));
      } else toast(result.messageVi || `${label}: đã chạy xong.`);
    } catch (error) {
      if (error.cause?.fleet) renderStudio({ fleet: error.cause.fleet, toolPresent: true });
      studioStatus.textContent = `${error.message} Hãy quét lại đội hình trước khi thử lại.`;
    } finally { studioBusy = false; }
  });
}

applyTheme(root.dataset.theme);
// First paint: the library renders immediately; health (LLM probe ≤2.5s + tasklist.exe) patches asynchronously.
// loadHealth is safe to overlap: it only assigns `health`, re-renders pills, and applies the saved theme.
write(async () => { await loadGames(); });
loadHealth();
