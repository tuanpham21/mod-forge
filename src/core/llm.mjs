import fs from 'node:fs/promises';
import { win32 as path } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateLlmBaseUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: true, baseUrl: '', isLoopback: false };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Địa chỉ API LLM không đúng định dạng URL.' };
  }
  const host = u.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(host);
  if (u.protocol === 'https:') {
    if (/^(?:169\.254\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)) {
      return { ok: false, error: 'Không cho phép gọi địa chỉ mạng nội bộ qua HTTPS tùy ý.' };
    }
    return { ok: true, baseUrl: trimmed, isLoopback };
  }
  if (u.protocol === 'http:' && isLoopback) {
    return { ok: true, baseUrl: trimmed, isLoopback: true };
  }
  return { ok: false, error: 'Chỉ chấp nhận http://127.0.0.1 (hoặc localhost) cho LLM nội bộ, hoặc https:// cho dịch vụ đám mây.' };
}

function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

function authHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'ModForge-Local/2.3' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

export async function checkLlmStatus({ baseUrl = '', model = '', apiKey = '' } = {}) {
  const checked = validateLlmBaseUrl(baseUrl);
  if (!checked.ok) {
    return { configured: Boolean(baseUrl), available: false, baseUrl: '', model: '', models: [], error: checked.error };
  }
  if (!checked.baseUrl) {
    return { configured: false, available: false, baseUrl: '', model: '', models: [], error: null };
  }
  try {
    const res = await fetch(`${checked.baseUrl}/models`, {
      method: 'GET',
      headers: authHeaders(apiKey),
      signal: AbortSignal.timeout(2000),
      redirect: apiKey ? 'error' : 'follow',
    });
    if (!res.ok) {
      return { configured: true, available: false, baseUrl: checked.baseUrl, model: model || '', models: [], error: `HTTP ${res.status}` };
    }
    const json = await res.json().catch(() => null);
    const models = (Array.isArray(json?.data) ? json.data : [])
      .map(m => m?.id || m?.name)
      .filter(Boolean)
      .slice(0, 30);
    const chosen = model || models[0] || '';
    return { configured: true, available: true, baseUrl: checked.baseUrl, model: chosen, models, error: null };
  } catch (err) {
    return {
      configured: true,
      available: false,
      baseUrl: checked.baseUrl,
      model: model || '',
      models: [],
      error: err?.name === 'TimeoutError' ? 'Hết thời gian chờ kết nối LLM.' : 'Không kết nối được máy chủ LLM.',
    };
  }
}

export async function chatCompletion({ baseUrl = '', model = '', apiKey = '', messages = [], maxTokens = 900, temperature = 0.25 } = {}) {
  const checked = validateLlmBaseUrl(baseUrl);
  if (!checked.ok || !checked.baseUrl) {
    throw new Error(checked.error || 'Chưa cấu hình máy chủ LLM. Hãy mở Cài đặt → Trợ lý AI để kết nối.');
  }
  let targetModel = String(model || '').trim();
  if (!targetModel) {
    const st = await checkLlmStatus({ baseUrl: checked.baseUrl, apiKey });
    targetModel = st.model;
  }
  if (!targetModel) {
    throw new Error('Không xác định được tên model LLM. Hãy nhập tên model trong Cài đặt.');
  }
  const payload = {
    model: targetModel,
    messages,
    max_tokens: maxTokens,
    temperature,
    ...(checked.isLoopback ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  };
  const res = await fetch(`${checked.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: authHeaders(apiKey),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(45_000),
    redirect: apiKey ? 'error' : 'follow',
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`LLM trả về HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`);
  }
  const json = await res.json();
  const msg = json?.choices?.[0]?.message;
  const text = stripThinking(msg?.content || msg?.reasoning_content || '');
  if (!text) throw new Error('LLM không trả về nội dung.');
  return { ok: true, text, model: json?.model || targetModel, usage: json?.usage || null };
}

export function buildGameContextSnapshot({ gameEntry, liveScan, slots, manifest }) {
  const renderNorm = String(gameEntry?.renderExeRel || '').replaceAll('/', '\\').toLowerCase();
  const primaryExe = (liveScan?.executables || []).find(
    e => String(e.relPath || '').replaceAll('/', '\\').toLowerCase() === renderNorm
  ) || liveScan?.executables?.[0];
  const busySlots = (slots || []).filter(s => s.status !== 'free').map(s => `${s.slot}: ${s.status} (${s.ownerName || 'unknown'})`);
  const kernelDrivers = (liveScan?.kernelDrivers || []).map(d => d.name).filter(Boolean);
  const installed = (manifest?.installedMods || []).map(m => `${m.name || m.modId}${m.proxySlot ? ` [${m.proxySlot}]` : ''}`);
  const curated = (gameEntry?.recipes || []).map(r => `[${r.tier}] ${r.name}${r.install?.proxySlot ? ` (${r.install.proxySlot})` : ''}${r.skipReasonVi ? ` — BỎ QUA: ${r.skipReasonVi}` : r.caveatVi ? ` — Lưu ý: ${r.caveatVi}` : ''}`);
  return [
    `Game: ${gameEntry.displayName}`,
    `Engine / API / Arch: ${gameEntry.engine} | ${gameEntry.graphicsApi} | ${primaryExe?.arch || gameEntry.arch}`,
    `Primary EXE: ${primaryExe?.relPath || gameEntry.renderExeRel} | PE build: ${primaryExe?.peTimestampUtc || 'unknown'} | size: ${primaryExe?.sizeBytes ?? 'unknown'} B`,
    `Occupied DLL slots: ${busySlots.length ? busySlots.join('; ') : 'none (all 10 slots free)'}`,
    `Kernel drivers detected: ${kernelDrivers.length ? kernelDrivers.join(', ') : 'none'}`,
    `Installed mods via ModForge: ${installed.length ? installed.join(', ') : 'none'}`,
    `Machine notes: ${gameEntry.notesVi || 'none'}`,
    `Curated recipes:\n${curated.map(c => `- ${c}`).join('\n') || '- none'}`,
  ].join('\n');
}

const BASE_SYSTEM = [
  'Bạn là trợ lý kỹ thuật mod game PC chạy cục bộ bên trong ứng dụng ModForge.',
  'NGUYÊN TẮC BẮT BUỘC:',
  '1. TUYỆT ĐỐI KHÔNG tiết lộ cốt truyện (zero spoilers) của bất kỳ game nào.',
  '2. Trả lời bằng tiếng Việt ngắn gọn, rõ ràng, thực dụng: dùng mục tiêu đề ngắn và gạch đầu dòng "- ", KHÔNG dùng bảng Markdown dạng "|---|" và không lạm dụng emoji.',
  '3. Chỉ dựa trên dữ liệu quét máy thực tế được cung cấp (ngày build PE EXE, kiến trúc x86/x64, 10 khe DLL, driver nhân Randgrid.sys/brynhildr.sys/hyperkd.sys, mod đã cài).',
  '4. TUYỆT ĐỐI KHÔNG khuyên ghi đè khe DLL gốc đang bị khóa (occupied-vanilla) hoặc chèn DLL trên game nạp Randgrid.sys/brynhildr.sys.',
  '5. Không bịa ra tên tệp, mã mod hoặc link không có trong dữ liệu.',
].join('\n');

export async function adviseMods({ llmConfig, gameEntry, liveScan, slots, manifest, availableMods = [], userPrompt }) {
  const ctx = buildGameContextSnapshot({ gameEntry, liveScan, slots, manifest });
  const topMods = (availableMods || []).slice(0, 18).map(m =>
    `- [${m.source}] ${m.name} (v${m.version || '?'}, cập nhật ${m.updatedAt ? String(m.updatedAt).slice(0, 10) : '?'}, ★${m.endorsements ?? 0}, ↓${m.downloads ?? 0}, ${m.compatibilityHint || '?'}) — ${String(m.summary || '').slice(0, 140)}`
  ).join('\n');
  const prompt = [
    '=== TRẠNG THÁI MÁY HIỆN TẠI ===',
    ctx,
    topMods ? `\n=== DANH SÁCH MOD HIỆN CÓ TRONG KHO ===\n${topMods}` : '',
    `\n=== CÂU HỎI CỦA NGƯỜI CHƠI ===\n${String(userPrompt || '').slice(0, 1200)}`,
  ].join('\n');
  return chatCompletion({
    ...llmConfig,
    messages: [
      { role: 'system', content: BASE_SYSTEM },
      { role: 'user', content: prompt },
    ],
    maxTokens: 750,
    temperature: 0.25,
  });
}

export async function summarizeMod({ llmConfig, gameEntry, liveScan, slots, modItem }) {
  const ctx = buildGameContextSnapshot({ gameEntry, liveScan, slots, manifest: null });
  const prompt = [
    '=== THÔNG TIN GAME TRÊN MÁY ===',
    ctx,
    '\n=== THÔNG TIN MOD CẦN TÓM TẮT & ĐÁNH GIÁ ===',
    `Tên: ${modItem.name || ''}`,
    `Nguồn: ${modItem.source || ''} | Tác giả: ${modItem.author || ''} | Danh mục: ${modItem.category || ''}`,
    `Phiên bản: ${modItem.version || '?'} | Cập nhật: ${modItem.updatedAt || '?'} | Đề cử: ${modItem.endorsements ?? 0} | Lượt tải: ${modItem.downloads ?? 0}`,
    `Gợi ý tương thích tự động: ${modItem.compatibilityHint || '?'} (${modItem.compatibilityNoteVi || ''})`,
    `Mô tả gốc: ${String(modItem.summary || '').slice(0, 1500)}`,
    '\nHãy trả lời ngắn gọn đúng 3 gạch đầu dòng tiếng Việt: (1) Mod này làm gì (dịch dễ hiểu nếu là tiếng Anh/Trung), (2) Độ tương thích & rủi ro với bản EXE/khe DLL/driver trên máy này, (3) Yêu cầu đi kèm hoặc bước cần lưu ý nếu cài.',
  ].join('\n');
  return chatCompletion({
    ...llmConfig,
    messages: [
      { role: 'system', content: BASE_SYSTEM },
      { role: 'user', content: prompt },
    ],
    maxTokens: 450,
    temperature: 0.2,
  });
}

export async function extractReadmeExcerpts(extractedFiles = [], maxTotalChars = 5000) {
  const textExts = new Set(['.txt', '.md', '.ini', '.cfg', '.json']);
  const candidates = (extractedFiles || [])
    .filter(f => f?.fullPath && textExts.has(path.extname(f.relPath || '').toLowerCase()))
    .sort((a, b) => {
      const score = f => /readme|install|note|guide/i.test(f.relPath) ? 0 : 1;
      return score(a) - score(b);
    })
    .slice(0, 3);
  const parts = [];
  let total = 0;
  for (const file of candidates) {
    if (total >= maxTotalChars) break;
    try {
      const buf = await fs.readFile(file.fullPath);
      const text = buf.subarray(0, Math.min(buf.length, 3000)).toString('utf8').replace(/\0/g, '').trim();
      if (!text) continue;
      const slice = text.slice(0, maxTotalChars - total);
      parts.push(`--- ${file.relPath} ---\n${slice}`);
      total += slice.length;
    } catch {}
  }
  return parts.join('\n\n');
}

export async function analyzeModPackage({ llmConfig, gameEntry, liveScan, slots, plan, readmeExcerpts = '' }) {
  const ctx = buildGameContextSnapshot({ gameEntry, liveScan, slots, manifest: null });
  const fileList = (plan?.files || []).slice(0, 35).map(f => `- ${f.destRelPath} (${f.sizeBytes} B${f.isProxySlot ? `, DLL slot: ${f.slotStatus}` : ''})`).join('\n');
  const prompt = [
    '=== THÔNG TIN GAME TRÊN MÁY ===',
    ctx,
    '\n=== KẾ HOẠCH CÀI ĐẶT TỰ ĐỘNG CỦA MODFORGE ===',
    `Mod: ${plan.modName} | Verdict hệ thống: ${plan.verdict} | Chiến lược: ${plan.strategyLabelVi}`,
    `Cảnh báo tự động: ${(plan.reasonsVi || []).join(' ') || 'Không có'}`,
    `Danh sách tệp (${plan.files?.length || 0} tệp):\n${fileList}`,
    readmeExcerpts ? `\n=== TRÍCH ĐOẠN README / CONFIG TRONG GÓI ===\n${readmeExcerpts}` : '',
    '\nHãy tóm tắt gọn đúng 3 ý tiếng Việt: (1) Gói mod này thay đổi gì, (2) Có an toàn khi cài vào đường dẫn dự kiến trên máy này không (tuyệt đối tôn trọng Verdict BLOCK nếu có), (3) Sau khi cài người chơi cần bật/tắt tùy chọn gì trong game.',
  ].join('\n');
  return chatCompletion({
    ...llmConfig,
    messages: [
      { role: 'system', content: BASE_SYSTEM },
      { role: 'user', content: prompt },
    ],
    maxTokens: 550,
    temperature: 0.2,
  });
}

export async function collectRecentGameLogs(gameDir, renderExeRel = '', maxTotalChars = 6000) {
  if (!gameDir) return '';
  const dirs = new Set([gameDir]);
  const rDir = path.dirname(renderExeRel || '');
  if (rDir && rDir !== '.') dirs.add(path.join(gameDir, rDir));
  const found = [];
  for (const dir of dirs) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!/(?:reshade|crash|error|ue4ss|optiscaler|d3d|dxgi|mod).*\.log$/i.test(ent.name)) continue;
      const fullPath = path.join(dir, ent.name);
      try {
        const st = await fs.stat(fullPath);
        found.push({ name: ent.name, fullPath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {}
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const parts = [];
  let total = 0;
  for (const log of found.slice(0, 3)) {
    if (total >= maxTotalChars) break;
    try {
      const fh = await fs.open(log.fullPath, 'r');
      try {
        const readLen = Math.min(log.size, 3200);
        const startPos = Math.max(0, log.size - readLen);
        const buf = Buffer.alloc(readLen);
        const { bytesRead } = await fh.read(buf, 0, readLen, startPos);
        const text = buf.subarray(0, bytesRead).toString('utf8').replace(/\0/g, '').trim();
        if (!text) continue;
        const slice = text.slice(-(maxTotalChars - total));
        parts.push(`--- ${log.name} (cuối tệp) ---\n${slice}`);
        total += slice.length;
      } finally {
        await fh.close();
      }
    } catch {}
  }
  return parts.join('\n\n');
}

export async function diagnoseIssue({ llmConfig, gameEntry, liveScan, slots, manifest, issueText, logExcerpts = '' }) {
  const ctx = buildGameContextSnapshot({ gameEntry, liveScan, slots, manifest });
  const prompt = [
    '=== TRẠNG THÁI GAME & MOD ĐÃ CÀI ===',
    ctx,
    logExcerpts ? `\n=== LOG GẦN ĐÂY TRONG THƯ MỤC GAME ===\n${logExcerpts}` : '\n(Không tìm thấy tệp log ReShade/crash trong thư mục game.)',
    `\n=== MÔ TẢ LỖI / MÃ LỖI TỪ NGƯỜI CHƠI ===\n${String(issueText || '').slice(0, 2500)}`,
    '\nHãy chẩn đoán ngắn gọn theo 3 mục tiếng Việt: (1) Nguyên nhân khả dĩ nhất dựa trên log/khe DLL/mod đã cài, (2) Bước khắc phục ngay trong ModForge (nên gỡ mod nào hoặc đổi thiết lập nào), (3) Cách kiểm chứng nhanh sau khi sửa.',
  ].join('\n');
  return chatCompletion({
    ...llmConfig,
    messages: [
      { role: 'system', content: BASE_SYSTEM },
      { role: 'user', content: prompt },
    ],
    maxTokens: 750,
    temperature: 0.2,
  });
}
