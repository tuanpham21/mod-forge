import { win32 as path } from 'node:path';

export const MONITORED_SLOTS = Object.freeze([
  'dxgi.dll', 'd3d12.dll', 'd3d11.dll', 'd3d9.dll', 'dwmapi.dll',
  'version.dll', 'dsound.dll', 'winmm.dll', 'bink2w64.dll', 'dbghelp.dll',
]);

const key = value => path.normalize(value || '').toLowerCase();
const renderDir = game => path.dirname(game.renderExeRel || '');

// Match files, not merely mod.proxySlot: an add-on may use a proxy owned by a different mod.
function claimsFor(game, manifest) {
  const claims = new Map();
  if (!manifest || (manifest.gameId && manifest.gameId !== game.id)) return claims;
  for (const mod of manifest.installedMods || []) {
    const id = mod.modId || mod.recipeId || mod.id;
    const recipe = game.recipes?.find(r => r.id === id);
    const ownerName = mod.name || mod.modName || recipe?.name || id;
    const kind = recipe?.install?.kind || mod.install?.kind || mod.kind;
    const reshade = kind === 'reshade-addon' || /\breshade\b/i.test(`${ownerName} ${id}`);
    for (const file of mod.files || []) {
      if (!file.relPath || !MONITORED_SLOTS.includes(path.basename(file.relPath).toLowerCase())) continue;
      claims.set(key(file.relPath), { ownerName: ownerName || file.ownerModId || 'ModForge', reshade, file });
    }
  }
  return claims;
}

function slotsFor(game, scan, manifest) {
  const claims = claimsFor(game, manifest);
  const occupied = new Map();
  for (const file of scan?.proxyDlls || []) {
    const slot = (file.name || path.basename(file.relPath)).toLowerCase();
    const relPath = file.relPath || slot;
    const claim = claims.get(key(relPath));
    const managed = Boolean(claim) || file.owner === 'modforge';
    // If both the launcher and render directories contain this DLL, never hide a lock.
    if (occupied.get(slot)?.locked) continue;
    occupied.set(slot, {
      slot, status: managed ? 'occupied-mod' : 'occupied-vanilla',
      ownerName: managed ? claim?.ownerName || 'ModForge' : 'Game / launcher',
      relPath, sizeBytes: file.sizeBytes ?? 0, locked: !managed,
      noteVi: managed ? 'ModForge quản lý tệp này.' : 'Tệp có sẵn của game hoặc launcher, không được ghi đè.',
    });
  }
  const slots = MONITORED_SLOTS.map(slot => occupied.get(slot) || {
    slot, status: 'free', ownerName: null, relPath: path.join(renderDir(game), slot),
    sizeBytes: 0, locked: false, noteVi: 'Khe trống.',
  });
  return { slots, claims };
}

export function computeSlotMap(catalogEntry, liveScan, installedManifest) {
  return slotsFor(catalogEntry, liveScan, installedManifest).slots;
}

export function evaluateRecipeCompatibility(catalogEntry, recipe, liveScan, installedManifest) {
  const { install = {} } = recipe;
  const reasonsVi = [];
  let slotConflict = null;
  if (recipe.tier === 'skip') reasonsVi.push(recipe.skipReasonVi || 'Công thức này không được hỗ trợ.');
  if (liveScan?.exists === false) reasonsVi.push('Không tìm thấy thư mục game.');

  const primary = liveScan?.executables?.find(exe => key(exe.relPath) === key(catalogEntry.renderExeRel));
  const required = install.requiredArch;
  if (required && required !== 'any') {
    const mismatch = [primary?.arch, catalogEntry.arch].find(arch => arch && arch !== required);
    if (mismatch) reasonsVi.push(`Mod yêu cầu ${required}, nhưng game dùng ${mismatch}. Hãy chọn bản ${mismatch}.`);
  }
  if (install.allowedOnKernelDriver === false && liveScan?.kernelDrivers?.length) {
    const names = liveScan.kernelDrivers.map(d => d.name || d.relPath).join(', ');
    reasonsVi.push(`Không cho phép cài mod này khi game có trình điều khiển nhân (${names}).`);
  }
  if (catalogEntry.id === 'cod-mw2-cr' && /\bh2[-_ ]?(?:specops[-_ ]?)?mod\b/i.test(`${recipe.id} ${recipe.name} ${recipe.source?.repo}`)
      && primary && primary.sizeBytes !== 14_803_144) {
    reasonsVi.push(`h2-mod cần MW2CR.exe đúng 14,803,144 byte, tệp hiện tại là ${primary.sizeBytes?.toLocaleString('en-US') ?? 'không rõ'} byte.`);
  }

  if (install.proxySlot) {
    const slot = install.proxySlot.toLowerCase();
    const { slots, claims } = slotsFor(catalogEntry, liveScan, installedManifest);
    const current = slots.find(s => s.slot === slot);
    if (!current) {
      reasonsVi.push(`Khe ${slot} không nằm trong danh sách được kiểm tra.`);
    } else if (current.status !== 'free') {
      const target = path.join(install.targetSubdir ?? renderDir(catalogEntry), slot);
      const claim = claims.get(key(current.relPath));
      const canChain = !current.locked && install.kind === 'reshade-addon' &&
        (slot === 'dxgi.dll' || slot === 'd3d9.dll') && claim?.reshade && key(target) === key(current.relPath);
      if (!canChain) {
        slotConflict = { slot, currentOwner: current.ownerName };
        reasonsVi.push(current.locked
          ? `${current.relPath} là tệp của game hoặc launcher. Không được ghi đè.`
          : `${current.ownerName} đang dùng ${current.relPath}. Hãy gỡ mod đó trước khi cài ${recipe.name || recipe.id}.`);
      }
    }
  }
  if (reasonsVi.length) return { verdict: 'BLOCK', reasonsVi, slotConflict };

  const warning = [recipe.caveatVi, recipe.notesVi, recipe.summaryVi].find(note =>
    /thử nghiệm|chưa (?:được )?(?:xác minh|kiểm chứng|xác nhận|kiểm thử)|experimental|unverified/i.test(note));
  if (warning || recipe.experimental || recipe.verified === false) {
    reasonsVi.push(warning || 'Mod chưa được xác minh, cần xác nhận trước khi cài.');
  }
  return { verdict: reasonsVi.length ? 'WARN' : 'ALLOW', reasonsVi, slotConflict };
}
