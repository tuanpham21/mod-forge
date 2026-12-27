import fs from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { MONITORED_SLOTS, computeSlotMap } from './slots.mjs';

const GAME_ROOT_DIRS = new Set([
  'b1', 'engine', 'thecallistoprotocol', 'asset_archive', 'uncharted4_data',
  'players', 'players2', 'player', 'sp22', 'sp23', 'sp24', 'sp26',
  'reshade-shaders', 'mods', 'content', 'binaries', 'zone', 'main',
]);

const OVERSTRIKE_EXTS = new Set(['.smpcmod', '.suit', '.stage', '.modular']);
const UE_PAK_EXTS = new Set(['.pak', '.utoc', '.ucas']);
const ADDON_EXTS = new Set(['.addon64', '.addon32', '.addon']);
const INJECT_EXTS = new Set(['.dll', '.asi', '.addon64', '.addon32', '.addon']);

function normSlash(p) {
  return String(p || '').replaceAll('\\', '/').replace(/^\/+/, '');
}

function isJunkEntry(rel) {
  const lower = normSlash(rel).toLowerCase();
  return lower.startsWith('__macosx/') || lower.endsWith('/.ds_store') || lower === '.ds_store' || lower.endsWith('/thumbs.db') || lower === 'thumbs.db';
}

function stripWrapper(files) {
  const rels = files.map(f => normSlash(f.relPath));
  const firstSegs = rels.map(r => (r.includes('/') ? r.split('/')[0] : null));
  const common = firstSegs[0] && firstSegs.every(s => s === firstSegs[0]) ? firstSegs[0] : null;
  if (common && !GAME_ROOT_DIRS.has(common.toLowerCase())) {
    return files.map((f, i) => ({ ...f, cleanRel: rels[i].slice(common.length + 1) }));
  }
  return files.map((f, i) => ({ ...f, cleanRel: rels[i] }));
}

async function looksLikeReshadePreset(fullPath) {
  try {
    const buf = await fs.readFile(fullPath);
    const sample = buf.subarray(0, 4096).toString('utf8');
    return /(?:^|\n)\s*(?:Techniques|PreprocessorDefinitions|TechniqueSorting)\s*=/i.test(sample);
  } catch {
    return false;
  }
}

function slugify(value) {
  return String(value || 'custom-mod')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'custom-mod';
}

function joinRel(subdir, rel) {
  const sub = normSlash(subdir).replace(/\/+$/, '');
  const clean = normSlash(rel);
  if (!sub) return clean.replaceAll('/', '\\');
  if (clean.toLowerCase().startsWith(`${sub.toLowerCase()}/`)) return clean.replaceAll('/', '\\');
  return `${sub}/${clean}`.replaceAll('/', '\\');
}

export async function planCustomInstall({
  catalogEntry,
  liveScan,
  manifest,
  ingested,
  modName,
  modId,
  overrideTargetSubdir = null,
}) {
  const rawFiles = (ingested?.extractedFiles || []).filter(f => f?.relPath && !isJunkEntry(f.relPath));
  if (!rawFiles.length) {
    return {
      ok: false,
      verdict: 'BLOCK',
      reasonsVi: ['Không tìm thấy tệp hợp lệ bên trong gói tải về.'],
      files: [],
    };
  }

  const files = stripWrapper(rawFiles);
  const renderDir = path.dirname(catalogEntry.renderExeRel || '');
  const renderDirClean = renderDir === '.' ? '' : normSlash(renderDir);
  const exts = new Set(files.map(f => path.extname(f.cleanRel).toLowerCase()));
  const names = files.map(f => path.basename(f.cleanRel).toLowerCase());
  const relsLower = files.map(f => f.cleanRel.toLowerCase());

  let strategy = 'game-root';
  let strategyLabelVi = 'Cài vào thư mục game';
  let installKind = 'archive-extract';
  let targetSubdir = renderDirClean;
  const reasonsVi = [];

  const hasOverstrike = [...exts].some(e => OVERSTRIKE_EXTS.has(e));
  const hasUePak = [...exts].some(e => UE_PAK_EXTS.has(e));
  const hasAddon = [...exts].some(e => ADDON_EXTS.has(e));
  const hasAsi = exts.has('.asi');
  const hasDll = exts.has('.dll');
  const hasShaders = relsLower.some(r => r.startsWith('reshade-shaders/') || r.includes('/reshade-shaders/'));
  const hasGameRootPrefix = relsLower.some(r => {
    const seg = r.split('/')[0];
    return ['b1', 'engine', 'thecallistoprotocol', 'uncharted4_data', 'players', 'players2', 'player', 'sp22', 'sp23', 'sp24', 'sp26'].includes(seg);
  });

  let hasReshadeIni = false;
  for (const f of files) {
    if (f.cleanRel.toLowerCase().endsWith('.ini') && await looksLikeReshadePreset(f.fullPath)) {
      hasReshadeIni = true;
      break;
    }
  }

  const onlyExes = files.every(f => ['.exe', '.txt', '.md', '.ini', '.json', '.cfg'].includes(path.extname(f.cleanRel).toLowerCase()))
    && exts.has('.exe') && !hasGameRootPrefix && !hasDll && !hasUePak;
  const onlyCodCfgs = files.every(f => ['.cfg', '.txt', '.md'].includes(path.extname(f.cleanRel).toLowerCase())) && exts.has('.cfg');

  if (catalogEntry.id === 'spider-man-remastered' && hasOverstrike) {
    strategy = 'overstrike-stage';
    strategyLabelVi = 'Đưa vào thư mục mod của Overstrike (_MOD_VAULT\\tools\\Overstrike\\mods)';
    installKind = 'external-tool';
    targetSubdir = '_tools/Overstrike/mods';
    reasonsVi.push('Spider-Man Remastered dùng Overstrike để ghép gói .smpcmod/.suit an toàn mà không làm hỏng asset_archive\\toc. Sau khi đưa vào kho, mở Overstrike để kích hoạt.');
  } else if ((catalogEntry.id === 'black-myth-wukong' || catalogEntry.id === 'callisto-protocol') && hasUePak) {
    strategy = 'ue-pak';
    installKind = 'pak-mod';
    const pakDir = catalogEntry.id === 'black-myth-wukong'
      ? 'b1/Content/Paks/~mods'
      : 'TheCallistoProtocol/Content/Paks/~mods';
    targetSubdir = hasGameRootPrefix ? '' : pakDir;
    strategyLabelVi = `Cài gói Unreal Engine (.pak) vào ${targetSubdir || 'thư mục gốc game'}`;
  } else if (onlyExes) {
    strategy = 'external-tool';
    installKind = 'external-tool';
    targetSubdir = `_tools/${slugify(modName || modId)}`;
    strategyLabelVi = `Đặt công cụ rời ngoài thư mục game (_MOD_VAULT\\tools\\${slugify(modName || modId)})`;
  } else if (hasGameRootPrefix) {
    strategy = 'game-root-structured';
    installKind = hasAddon ? 'reshade-addon' : hasDll ? 'proxy-dll' : 'archive-extract';
    targetSubdir = '';
    strategyLabelVi = 'Gói đã có sẵn cấu trúc thư mục game — giữ nguyên vị trí gốc';
  } else if (hasAddon || hasReshadeIni || hasShaders || hasAsi || hasDll) {
    strategy = 'render-dir';
    installKind = hasAddon ? 'reshade-addon' : hasDll ? 'proxy-dll' : 'archive-extract';
    targetSubdir = renderDirClean;
    strategyLabelVi = targetSubdir
      ? `Cài vào thư mục chứa EXE dựng hình (${targetSubdir})`
      : 'Cài vào thư mục gốc chứa EXE game';
  } else if (onlyCodCfgs && catalogEntry.id.startsWith('cod-')) {
    strategy = 'cod-config';
    installKind = 'archive-extract';
    targetSubdir = ['cod-mw2-cr', 'cod-mw3-2011'].includes(catalogEntry.id) ? 'players2' : 'players';
    strategyLabelVi = `Cài tệp cấu hình CoD vào thư mục ${targetSubdir}`;
  } else {
    strategy = 'generic-review';
    installKind = 'archive-extract';
    targetSubdir = renderDirClean;
    strategyLabelVi = targetSubdir
      ? `Cài vào thư mục ${targetSubdir} (kiểm tra danh sách tệp trước khi xác nhận)`
      : 'Cài vào thư mục gốc game (kiểm tra danh sách tệp trước khi xác nhận)';
    reasonsVi.push('Cấu trúc gói mod không thuộc mẫu .pak / ReShade / Overstrike chuẩn — hãy xem kỹ đường dẫn đích bên dưới trước khi cài.');
  }

  if (overrideTargetSubdir !== null && overrideTargetSubdir !== undefined && installKind !== 'external-tool') {
    targetSubdir = normSlash(overrideTargetSubdir).replace(/\/+$/, '');
  }

  // Safety checks: Authenticode, PE arch, 10 DLL slots, kernel drivers
  const safetyReport = ingested?.safetyReport || [];
  let verdict = reasonsVi.length ? 'WARN' : 'ALLOW';
  const raise = (level, msg) => {
    if (msg && !reasonsVi.includes(msg)) reasonsVi.push(msg);
    if (level === 'BLOCK') verdict = 'BLOCK';
    else if (level === 'WARN' && verdict === 'ALLOW') verdict = 'WARN';
  };

  if (liveScan?.exists === false) {
    raise('BLOCK', 'Không tìm thấy thư mục game trên ổ đĩa.');
  }

  const badSig = safetyReport.find(r => r.authenticode?.status === 'HashMismatch');
  if (badSig) {
    raise('BLOCK', `Tệp ${path.basename(badSig.filePath)} có chữ ký số không khớp (HashMismatch) — từ chối cài.`);
  }

  const primaryExe = liveScan?.executables?.find(e => normSlash(e.relPath).toLowerCase() === normSlash(catalogEntry.renderExeRel).toLowerCase());
  const gameArch = primaryExe?.arch || catalogEntry.arch;
  if (installKind !== 'external-tool' && gameArch) {
    for (const item of safetyReport) {
      if (item.pe?.valid && item.pe.arch && item.pe.arch !== gameArch) {
        raise('BLOCK', `Tệp ${path.basename(item.filePath)} là bản ${item.pe.arch}, không khớp game ${gameArch}.`);
      }
    }
  }

  const slotMap = computeSlotMap(catalogEntry, liveScan, manifest);
  const detectedProxySlots = [];
  const plannedFiles = files.map(f => {
    const destRelPath = installKind === 'external-tool'
      ? joinRel(targetSubdir, f.cleanRel)
      : joinRel(targetSubdir, f.cleanRel);
    const base = path.basename(destRelPath).toLowerCase();
    const isProxy = installKind !== 'external-tool' && MONITORED_SLOTS.includes(base);
    let slotStatus = null;
    if (isProxy) {
      detectedProxySlots.push(base);
      const slotInfo = slotMap.find(s => s.slot === base);
      slotStatus = slotInfo?.status || 'free';
      if (slotInfo && slotInfo.status === 'occupied-vanilla') {
        raise('BLOCK', `Khe ${base} là tệp gốc/launcher (${slotInfo.relPath}) — bị khóa, không được ghi đè.`);
      } else if (slotInfo && slotInfo.status === 'occupied-mod') {
        const allowShare = installKind === 'reshade-addon' && /^(dxgi|d3d9)\.dll$/i.test(base);
        if (!allowShare) {
          raise('BLOCK', `Khe ${base} đang được dùng bởi "${slotInfo.ownerName}". Hãy gỡ mod đó trước khi cài.`);
        }
      }
    }
    return {
      srcPath: f.fullPath,
      relPath: f.cleanRel,
      destRelPath,
      sizeBytes: f.sizeBytes ?? 0,
      isProxySlot: isProxy,
      slotStatus,
    };
  });

  const hasInjectable = [...exts].some(e => INJECT_EXTS.has(e)) || names.some(n => MONITORED_SLOTS.includes(n));
  const kernelDrivers = (liveScan?.kernelDrivers || []).map(d => d.name).filter(Boolean);
  const strictKernel = kernelDrivers.filter(n => /randgrid|brynhildr/i.test(n));
  if (installKind !== 'external-tool' && hasInjectable && strictKernel.length) {
    raise('BLOCK', `Game nạp driver nhân ${strictKernel.join(', ')} — chặn cài tệp DLL/ASI để tránh lỗi khởi chạy.`);
  } else if (installKind !== 'external-tool' && hasInjectable && kernelDrivers.length) {
    raise('WARN', `Game có driver nhân (${kernelDrivers.join(', ')}) — chỉ cài nếu bạn chắc chắn mod hỗ trợ bản này.`);
  }

  const unsignedBinaries = safetyReport.filter(r => !r.authenticode?.isSigned);
  if (unsignedBinaries.length && verdict === 'ALLOW') {
    raise('WARN', `Gói có ${unsignedBinaries.length} tệp nhị phân cộng đồng chưa ký số (bình thường với mod PC, đã quét SHA-256).`);
  }

  const customModId = `custom-${slugify(modId || modName || path.basename(ingested.sourcePath || 'mod'))}`;
  return {
    ok: true,
    verdict,
    reasonsVi,
    strategy,
    strategyLabelVi,
    installKind,
    targetSubdir,
    proxySlot: detectedProxySlots[0] || null,
    customModId,
    modName: modName || path.basename(ingested.sourcePath || 'Mod tùy chỉnh'),
    sha256: ingested.sha256,
    safetyReport,
    files: plannedFiles,
    syntheticRecipe: {
      id: customModId,
      gameId: catalogEntry.id,
      name: modName || path.basename(ingested.sourcePath || 'Mod tùy chỉnh'),
      tier: 'tier2',
      install: {
        kind: installKind,
        targetSubdir,
        proxySlot: detectedProxySlots[0] || null,
        requiredArch: installKind === 'external-tool' ? 'any' : (gameArch || 'any'),
        allowedOnKernelDriver: !strictKernel.length || !hasInjectable,
      },
    },
  };
}
