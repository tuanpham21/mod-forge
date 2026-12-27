import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';

const publicDir = new URL('../public/', import.meta.url);
const [html, css, js, fonts] = await Promise.all(
  ['index.html', 'styles.css', 'app.js', 'fonts/fonts.css'].map(path => readFile(new URL(path, publicDir), 'utf8')),
);
const tags = (pattern) => html.match(pattern) ?? [];
const attr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]+)"`))?.[1];

function rule(selector) {
  const result = css.match(new RegExp(`(?:^|\\n)\\s*${RegExp.escape(selector)}\\s*\\{([^}]*)\\}`));
  assert.ok(result, `Không tìm thấy quy tắc ${selector}`);
  return result[1];
}

test('Vietnamese, local-only assets and both self-hosted font subsets', async () => {
  assert.match(html, /<html\b[^>]*lang="vi"/);
  assert.match(html, /<link\b[^>]*href="\/fonts\/fonts\.css"/);
  assert.match(html, /<script\b[^>]*type="module"[^>]*src="\/app\.js"/);
  assert.doesNotMatch(html + css + fonts, /(?:src=|href=|url\()\s*['"]?(?:https?:)?\/\//i);
  for (const family of ['Be Vietnam Pro', 'JetBrains Mono']) {
    assert.ok(css.includes(family));
    assert.ok(fonts.includes(family));
    for (const subset of ['latin', 'vietnamese']) {
      const file = `${family.toLowerCase().replaceAll(' ', '-')}-${subset}-400.woff2`;
      assert.ok(fonts.includes(file));
      await access(new URL(`fonts/${file}`, publicDir));
    }
  }
  assert.match(css, /font-variant-numeric:\s*tabular-nums/);
});

test('Dark default, manual light mode, native colors and persistent preference', () => {
  assert.match(html, /<meta name="color-scheme" content="dark light"/);
  assert.match(html, /<html\b[^>]*data-theme="dark"/);
  assert.match(rule(':root'), /color-scheme:\s*dark light/);
  for (const theme of ['dark', 'light']) assert.ok(rule(`:root[data-theme="${theme}"]`).includes(`color-scheme: ${theme}`));
  assert.match(css, /@media\s*\(prefers-color-scheme:/);
  assert.match(css, /light-dark\(/);
  assert.match(css, /accent-color:/);
  assert.match(css, /scrollbar-color:/);
  assert.doesNotMatch(css, /transition(?:-property)?:[^;}]*\b(?:scrollbar-color|all)\b/);
  assert.match(html + js, /localStorage\.getItem\('modforge-theme'\)/);
  assert.match(js, /localStorage\.setItem\('modforge-theme'/);
  assert.doesNotMatch(html + js, /(?:local|session)Storage\.setItem\([^)]*(?:apiKey|nexus|password)/i);
});

test('Native modal confirmation, safe default and no stale return value', () => {
  const dialogs = tags(/<dialog\b[^>]*>/g);
  assert.ok(dialogs.length >= 2);
  for (const tag of dialogs) {
    assert.doesNotMatch(tag, /\brole=|aria-modal/i);
    assert.ok(html.includes(`id="${attr(tag, 'aria-labelledby')}"`));
  }
  assert.match(html, /<dialog id="confirm-dialog" aria-labelledby="confirm-title"[^>]*>[\s\S]*?<button[^>]*autofocus[^>]*>Hủy<\/button>/);
  assert.match(js, /dialog\.showModal\(\)/);
  assert.match(js, /addEventListener\('close',\s*\(\)\s*=>\s*\{\s*const \w+ = dialog\.returnValue;\s*dialog\.returnValue = '';/);
  assert.doesNotMatch(js, /['"]Escape['"]|window\.confirm\(/);
  for (const selector of ['dialog:modal', 'dialog::backdrop']) assert.match(rule(selector), /overscroll-behavior:\s*contain/);
  assert.match(rule('dialog::backdrop'), /overflow:\s*hidden/);
  assert.doesNotMatch(rule('dialog'), /display:/);
  assert.match(rule('dialog[open]'), /display:\s*flex;\s*flex-direction:\s*column/);
});

test('Single-row tabs: keyboard, shape, searchable panels and matching labels', () => {
  assert.match(html, /role="tablist"/);
  const tabs = tags(/<button\b[^>]*role="tab"[^>]*>/g);
  const panels = tags(/<section\b[^>]*role="tabpanel"[^>]*>/g);
  assert.equal(tabs.length, 4);
  assert.equal(panels.length, 4);
  assert.equal(tabs.filter(tag => attr(tag, 'aria-selected') === 'true').length, 1);
  for (const tab of tabs) {
    const panel = panels.find(tag => attr(tag, 'id') === attr(tab, 'aria-controls'));
    assert.ok(panel);
    assert.equal(attr(tab, 'type'), 'button');
    assert.equal(attr(panel, 'aria-labelledby'), attr(tab, 'id'));
    const selected = attr(tab, 'aria-selected') === 'true';
    assert.equal(attr(panel, 'hidden'), selected ? undefined : 'until-found');
    if (!selected) assert.equal(attr(tab, 'tabindex'), '-1');
  }
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'beforematch']) assert.ok(js.includes(key));
  const list = rule('[role="tablist"]');
  assert.match(list, /display:\s*flex/);
  assert.match(list, /overflow-x:\s*auto/);
  assert.doesNotMatch(list, /flex-wrap:\s*wrap/);
  assert.match(rule('[role="tab"][aria-selected="true"]::after'), /border-block-end:\s*2px solid var\(--accent\)/);
  assert.doesNotMatch(css, /\[role="tabpanel"\][^{]*\{[^}]*(?:padding|background|margin|border)\s*:/);
});

test('DLL and manifest tables: named scroll regions, sticky headers and narrow layout', () => {
  const wrappers = tags(/<div\b[^>]*class="table-wrapper"[^>]*>/g);
  assert.equal(wrappers.length, 2);
  for (const wrapper of wrappers) {
    assert.equal(attr(wrapper, 'role'), 'region');
    assert.equal(attr(wrapper, 'tabindex'), '0');
    assert.ok(html.includes(`id="${attr(wrapper, 'aria-labelledby')}"`));
  }
  for (const tag of ['table', 'thead', 'tbody']) assert.equal(tags(new RegExp(`<${tag}\\b`, 'g')).length, 2);
  assert.equal(tags(/<th scope="col">/g).length, 9);
  assert.match(rule('.table-wrapper'), /container-type:\s*inline-size/);
  assert.match(rule('.table-wrapper'), /overflow:\s*auto/);
  assert.match(rule('th[scope="col"]'), /position:\s*sticky;\s*inset-block-start:\s*0/);
  assert.match(css, /@container\s*\(width < 580px\)[\s\S]*td::before\s*\{[^}]*var\(--label-/);
  assert.match(css, /grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(css, /min-width:\s*0/);
  assert.match(css, /@media\s*\(width < 960px\)/);
});

test('Each static element reference exists and user data never enters an HTML or script sink', () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of js.matchAll(/byId\('([^']+)'\)/g)) assert.ok(ids.includes(id), `Thiếu #${id}`);
  for (const [, icon] of html.matchAll(/data-icon="([^"]+)"/g)) assert.ok(ids.includes(`i-${icon}`));
  assert.doesNotMatch(html + js, /\b(?:eval|Function)\s*\(|\b(?:innerHTML|outerHTML|insertAdjacentHTML|srcdoc)\b|document\.write(?:ln)?\s*\(/i);
  assert.doesNotMatch(html, /\son\w+=/i);
  assert.match(js, /document\.createElement\(/);
  assert.match(js, /\.textContent\s*=/);
  assert.match(html, /role="status" aria-live="polite"/);
});

test('REST operations use the local contract and carry the selected recipe and file', () => {
  for (const route of ['health', 'games', 'games/rescan', 'search?', 'mods/install-recipe', 'mods/rollback', 'inbox', 'inbox/inspect', 'system/open-url', 'system/settings', 'system/shutdown']) {
    assert.ok(js.includes(`/api/${route}`), route);
  }
  assert.ok(js.includes('/backup-saves'));
  assert.match(js, /new URLSearchParams\(/);
  for (const key of ['recipeStatuses', 'reasonsVi', 'OLDER_THAN_EXE', 'recipeId', 'localArchivePath', 'filePath', 'afterSha256', 'beforeSha256', '?tab=files']) assert.ok(js.includes(key), key);
  assert.doesNotMatch(js, /force:\s*true|window\.open\s*\(/);
});
