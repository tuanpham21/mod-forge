import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAME_CATALOG, GAME_GROUPS, getCatalogById, getRecipeById } from '../src/data/catalog.mjs';
import { MONITORED_SLOTS } from '../src/core/slots.mjs';

// ---- Schema guard (Shift-Left, Wave 2) ------------------------------------
// The catalog is 1,000+ lines of hand-edited curated data with no validation.
// A typo in install.kind / proxySlot / requiredArch / source.type silently
// disables safety checks in slots.mjs or reroutes deploys in vault.mjs.
// This guard keeps catalog, contract and runtime in lockstep. Zero I/O.

const INSTALL_KINDS = new Set([
  'reshade-addon', 'proxy-dll', 'archive-extract', 'pak-mod',
  'file-replace', 'config-tweak', 'external-tool',
]);
const SOURCE_TYPES = new Set(['github-release', 'direct-url', 'nexus-free', 'config-tweak', 'external-tool']);
const TIERS = new Set(['tier1', 'tier2', 'skip']);
const ARCHES = new Set(['x64', 'x86', 'any']);
const CATEGORIES = new Set(['hdr', 'ultrawide', 'upscaler', 'qol', 'gameplay', 'config', 'tool']);
const SAVE_ROOTS = new Set(['GAME', 'USERPROFILE', 'DOCS', 'LOCALAPPDATA', 'APPDATA']);

export function validateCatalog(catalog, groups = GAME_GROUPS) {
  const errors = [];
  const fail = (msg) => errors.push(msg);
  const gameIds = new Set();
  const recipeIds = new Set();
  const groupIds = new Set((groups || []).map(g => g.id));

  if (!Array.isArray(catalog) || !catalog.length) fail('GAME_CATALOG is empty or not an array.');

  for (const game of catalog || []) {
    const at = game?.id ? `game ${game.id}` : 'game <missing id>';
    if (typeof game.id !== 'string' || !/^[a-z0-9-]+$/.test(game.id)) fail(`${at}: id must be a lowercase slug.`);
    else if (gameIds.has(game.id)) fail(`${at}: duplicate game id.`);
    gameIds.add(game.id);
    for (const field of ['folder', 'displayName', 'renderExeRel']) {
      if (typeof game[field] !== 'string' || !game[field].trim()) fail(`${at}: required string "${field}" missing.`);
    }
    if (!groupIds.has(game.group)) fail(`${at}: group "${game.group}" is not a known GAME_GROUPS id.`);
    if (!Number.isInteger(game.playOrder) || game.playOrder < 1) fail(`${at}: playOrder must be a positive integer.`);
    if (!ARCHES.has(game.arch)) fail(`${at}: arch "${game.arch}" invalid.`);
    for (const save of game.savePaths || []) {
      const root = /^\{(\w+)\}/.exec(save.path || '');
      if (!save.id || !root || !SAVE_ROOTS.has(root[1])) fail(`${at}: savePath "${save.path}" lacks a known {ROOT} template.`);
    }
    if (!Array.isArray(game.recipes) || !game.recipes.length) fail(`${at}: recipes must be a non-empty array.`);

    for (const recipe of game.recipes || []) {
      const where = `${at} / recipe ${recipe?.id || '<missing id>'}`;
      if (typeof recipe.id !== 'string' || !recipe.id.trim()) fail(`${where}: id missing.`);
      else if (recipeIds.has(recipe.id)) fail(`${where}: duplicate recipe id (must be unique across the catalog).`);
      recipeIds.add(recipe.id);
      if (recipe.gameId !== game.id) fail(`${where}: gameId "${recipe.gameId}" does not match owning game "${game.id}".`);
      if (typeof recipe.name !== 'string' || !recipe.name.trim()) fail(`${where}: name missing.`);
      if (!TIERS.has(recipe.tier)) fail(`${where}: tier "${recipe.tier}" invalid.`);
      if (!CATEGORIES.has(recipe.category)) fail(`${where}: category "${recipe.category}" invalid.`);
      if (typeof recipe.summaryVi !== 'string' || !recipe.summaryVi.trim()) fail(`${where}: summaryVi missing.`);
      if (recipe.tier === 'skip' && (typeof recipe.skipReasonVi !== 'string' || !recipe.skipReasonVi.trim())) {
        fail(`${where}: tier "skip" requires a non-empty skipReasonVi.`);
      }

      const source = recipe.source;
      if (!source || !SOURCE_TYPES.has(source.type)) fail(`${where}: source.type "${source?.type}" invalid.`);
      if (source?.type === 'nexus-free' && (!source.nexusDomain || !/^\d+$/.test(String(source.nexusModId)))) {
        fail(`${where}: nexus-free source requires nexusDomain + numeric nexusModId.`);
      }
      for (const comp of source?.companionDownloads || []) {
        if (!/^https:\/\//i.test(comp.directUrl || '')) fail(`${where}: companion "${comp.label || comp.renameTo}" needs an https directUrl.`);
        const base = String(comp.renameTo || '');
        if (!base || /[\\/]/.test(base)) fail(`${where}: companion renameTo "${base}" must be a bare filename.`);
        if (MONITORED_SLOTS.includes(base.toLowerCase()) && recipe.install?.kind !== 'reshade-addon') {
          fail(`${where}: companion writes locked slot ${base} but install.kind is "${recipe.install?.kind}", not "reshade-addon".`);
        }
      }

      const install = recipe.install;
      if (!install) { fail(`${where}: install block missing.`); continue; }
      if (!INSTALL_KINDS.has(install.kind)) fail(`${where}: install.kind "${install.kind}" invalid.`);
      if (install.proxySlot != null && !MONITORED_SLOTS.includes(String(install.proxySlot).toLowerCase())) {
        fail(`${where}: proxySlot "${install.proxySlot}" is not a MONITORED_SLOT.`);
      }
      if (install.requiredArch != null && !ARCHES.has(install.requiredArch)) {
        fail(`${where}: requiredArch "${install.requiredArch}" invalid.`);
      }
      if (typeof install.allowedOnKernelDriver !== 'boolean') fail(`${where}: allowedOnKernelDriver must be boolean.`);
      if (typeof install.targetSubdir !== 'string') fail(`${where}: targetSubdir must be a string.`);
    }
  }

  if (errors.length) throw new AggregateError(errors.map(e => new Error(e)), `Catalog schema guard: ${errors.length} violation(s).`);
  return { games: catalog.length, recipes: [...recipeIds].length };
}

test('real catalog passes the schema guard (ids unique, enums & slots valid)', () => {
  const result = validateCatalog(GAME_CATALOG, GAME_GROUPS);
  assert.ok(result.games >= 1 && result.recipes >= 1);
  assert.equal(getCatalogById('cod-mw2-cr')?.id, 'cod-mw2-cr');
  assert.equal(getRecipeById('cod-mw2-cr', 'nope'), null);
});

test('mutant proof: corrupted catalog fields are rejected, not silently ignored', () => {
  const mutants = [
    ['bad proxySlot', c => { c[0].recipes.find(r => r.install.proxySlot).install.proxySlot = 'dxgi32.dll'; }],
    ['bad install.kind', c => { c[0].recipes[0].install.kind = 'reshade_addon'; }],
    ['duplicate recipe id', c => { c[1].recipes[0].id = c[0].recipes[0].id; }],
    ['gameId mismatch', c => { c[0].recipes[0].gameId = 'other-game'; }],
    ['bad requiredArch', c => { c[0].recipes[0].install.requiredArch = 'x32'; }],
    ['skip without reason', c => { const r = c.flatMap(g => g.recipes).find(r => r.tier === 'skip'); r.skipReasonVi = ''; }],
    ['companion into slot from wrong kind', c => {
      const r = c.flatMap(g => g.recipes).find(r => r.install.kind === 'reshade-addon' && r.source.companionDownloads?.length);
      r.install.kind = 'archive-extract';
    }],
    ['bad source.type', c => { c[0].recipes[0].source.type = 'nexus-premium'; }],
    ['nexus-free missing modId', c => {
      const r = c.flatMap(g => g.recipes).find(r => r.source.type === 'nexus-free');
      r.source.nexusModId = null;
    }],
    ['unknown group', c => { c[0].group = 'cod-legacy'; }],
  ];
  for (const [label, mutate] of mutants) {
    const clone = structuredClone(GAME_CATALOG);
    mutate(clone);
    assert.throws(() => validateCatalog(clone, GAME_GROUPS), AggregateError, `mutant not caught: ${label}`);
  }
});