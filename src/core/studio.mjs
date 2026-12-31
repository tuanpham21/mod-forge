import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const idPattern = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const actions = new Set(['scan', 'apply', 'revert', 'verify', 'nvdrs-probe']);
const layersAllowed = new Set(['dlss', 'nvdrs', 'renodx', 'framegen', 'all']);
const presets = new Set(['K', 'J', 'L', 'M', 'recommended']);
const studioDir = 'pc_studio_uplift';
const toolPath = root => path.join(root, 'tools', 'pc_fleet_uplift.py');
const isFile = file => fs.stat(file).then(s => s.isFile(), () => false);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => typeof id === 'string' && idPattern.test(id);

export class StudioError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Optional telemetry may be absent on the first scan. Never coerce IDs or flags.
function validFleet(fleet) {
  if (fleet?.schema_version !== 1 || !Array.isArray(fleet.games)) return false;
  if (fleet.nvdrs != null && (!record(fleet.nvdrs) ||
      (fleet.nvdrs.user_writable != null && typeof fleet.nvdrs.user_writable !== 'boolean'))) return false;
  if (fleet.donor_dlss != null && !record(fleet.donor_dlss)) return false;
  const hardware = [fleet.host_gpu, fleet.driver_version, fleet.donor_dlss?.version, fleet.donor_dlss?.authenticode];
  if (hardware.some(v => v != null && typeof v !== 'string')) return false;
  if (fleet.generated_utc != null && (typeof fleet.generated_utc !== 'string' || !Number.isFinite(Date.parse(fleet.generated_utc)))) return false;
  const ids = new Set();
  for (const game of fleet.games) {
    if (!validId(game?.game_id) || ids.has(game.game_id) || typeof game.title !== 'string' || !game.title.trim()) return false;
    ids.add(game.game_id);
    if (game.modforge_id != null && !validId(game.modforge_id)) return false;
    if (game.tier != null && ![1, 2].includes(game.tier)) return false;
    if (game.metrics != null && !record(game.metrics)) return false;
    for (const [key, value] of Object.entries(game.metrics ?? {})) {
      if (/^(vanilla_|mod_|fps_1pct_low_|frametime_p99_ms_)/.test(key) && value != null && !Number.isFinite(value)) return false;
    }
    for (const key of ['layers_active', 'layers_supported', 'dlss_slots', 'dlssd_slots']) {
      if (game[key] != null && (!Array.isArray(game[key]) || !game[key].every(v => typeof v === 'string'))) return false;
    }
    for (const key of ['has_backup', 'renodx_installed', 'renodx_verified', 'framegen_3090_supported', 'framegen_3090_installed']) {
      if (game[key] != null && typeof game[key] !== 'boolean') return false;
    }
    for (const key of ['live_verdict', 'target_display', 'dlss_version_baseline', 'dlss_version_current', 'framegen_3090_mode', 'compare_full_rel', 'compare_crop_rel']) {
      if (game[key] != null && typeof game[key] !== 'string') return false;
    }
  }
  return true;
}

export async function readStudioFleet({ vaultRoot }) {
  const toolPresent = await isFile(toolPath(vaultRoot));
  const empty = { available: false, toolPresent, fleet: null };
  try {
    const file = path.join(vaultRoot, 'games', studioDir, 'fleet_status.json');
    const fleet = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (validFleet(fleet)) return { available: true, toolPresent, fleet };
  } catch (error) {
    if (error.code === 'ENOENT') return empty;
  }
  return { ...empty, error: 'Không đọc được fleet_status.json theo định dạng v1. Hãy quét lại đội hình.' };
}

// Only expose the first diagnostic line, never paths, tracebacks or the launch command.
export function sanitizeError(message) {
  const line = message.split(/[\r\n]/, 1)[0].replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return line.replace(/(?:[a-z]:)?[\\/].*/i, '[đã ẩn đường dẫn]').slice(0, 240) || 'PC Studio từ chối thao tác.';
}

function runPython(args, execFileFn) {
  const options = { timeout: 60_000, windowsHide: true, shell: false, encoding: 'utf8' };
  return new Promise((resolve, reject) => {
    const child = execFileFn('python', args, options, (error, stdout) => {
      if (!error) return resolve(stdout);
      error.stdout ??= stdout;
      reject(error);
    });
    // The native runner uses the callback; injected async runners return a promise.
    if (child?.then) resolve(child);
  });
}

export async function runStudioAction({ vaultRoot, gamesRoot, action, gameId, layers, preset, dryRun = false, execFileFn = execFile }) {
  if (!actions.has(action)) throw new StudioError(400, 'Thao tác PC Studio không hợp lệ.');
  if ((gameId !== undefined || ['apply', 'revert', 'verify'].includes(action)) && !validId(gameId)) {
    throw new StudioError(400, 'Cần gameId hợp lệ.');
  }
  const selected = Array.isArray(layers) ? layers : [layers];
  if (layers !== undefined && (!selected.length || !selected.every(layer => layersAllowed.has(layer)) ||
      new Set(selected).size !== selected.length || (selected.length > 1 && selected.includes('all')))) {
    throw new StudioError(400, 'Danh sách layers không hợp lệ.');
  }
  if (preset !== undefined && !presets.has(preset)) throw new StudioError(400, 'Preset không hợp lệ.');
  if (typeof dryRun !== 'boolean') throw new StudioError(400, 'dryRun phải là true hoặc false.');

  const script = toolPath(vaultRoot);
  const args = ['-B', '-X', 'utf8', script, '--mode', action, '--games-root', gamesRoot, '--vault-root', vaultRoot, '--json'];
  if (gameId !== undefined) args.push('--game', gameId);
  if (layers !== undefined) args.push('--layers', selected.join(','));
  if (preset !== undefined) args.push('--preset', preset);
  if (dryRun) args.push('--dry-run');

  if (execFileFn === execFile && !(await isFile(script))) {
    throw new StudioError(503, 'Thiếu tools/pc_fleet_uplift.py trong kho ModForge.');
  }
  let stdout, exitOne = false;
  try {
    const output = await runPython(args, execFileFn);
    stdout = output?.stdout ?? output;
  } catch (error) {
    if (error.killed || error.code === 'ETIMEDOUT') throw new StudioError(504, 'PC Studio quá thời gian chờ 60 giây.');
    if (error.code !== 1) throw new StudioError(502, 'Không chạy được PC Studio. Kiểm tra Python và công cụ trong kho.');
    exitOne = true;
    stdout = error.stdout;
  }
  let result;
  try { result = JSON.parse(String(stdout).trim()); } catch { /* Invalid output is not a tool verdict. */ }
  if (!record(result) || (exitOne && result.ok !== false) || (result.ok === false && typeof result.error !== 'string')) {
    throw new StudioError(502, 'PC Studio trả về JSON không hợp lệ.');
  }
  const { fleet } = await readStudioFleet({ vaultRoot });
  if (result.ok === false) return { ok: false, error: sanitizeError(result.error), fleet };
  return { result, fleet };
}

export async function resolveStudioImagePath({ vaultRoot, relPath }) {
  const denied = new StudioError(403, 'Đường dẫn ảnh không được phép.');
  if (typeof relPath !== 'string' || /[:\x00-\x1f<>"|?*]/.test(relPath)) throw denied;
  const parts = relPath.replaceAll('\\', '/').split('/');
  if (parts.length < 3 || parts[0] !== 'games' || ![studioDir, 'multi_game_qa'].includes(parts[1]) ||
      parts.some(p => !p || /[. ]$/.test(p) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p))) throw denied;
  const ext = path.extname(parts.at(-1)).toLowerCase();
  if (!['.png', '.jpg', '.webp'].includes(ext)) throw denied;
  try {
    // Anchor at the canonical vault, not at a potentially redirected games/QA junction.
    const root = await fs.realpath(vaultRoot);
    const target = await fs.realpath(path.join(root, ...parts));
    const relative = path.relative(path.join(root, 'games', parts[1]), target);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`) ||
        path.extname(target).toLowerCase() !== ext) throw denied;
    if (!(await fs.stat(target)).isFile()) throw denied;
    return target;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) throw new StudioError(404, 'Không tìm thấy ảnh so sánh.');
    throw denied;
  }
}
