import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  LLM_PROVIDERS,
  validateLlmBaseUrl,
  resolveLlmConfig,
  createLlmAdapter,
  checkLlmStatus,
} from '../src/core/ai/adapter.mjs';
import {
  adviseMods,
  summarizeMod,
  analyzeModPackage,
  collectRecentGameLogs,
  diagnoseIssue,
} from '../src/core/ai/mod-advisor.mjs';
import { getCatalogById } from '../src/data/catalog.mjs';
import { computeSlotMap } from '../src/core/slots.mjs';

describe('LLM Service Adapter v1 (6 Providers + Security)', () => {
  it('validates loopback HTTP and public HTTPS while blocking LAN, metadata, credentialed, and file URLs', () => {
    assert.equal(LLM_PROVIDERS.length, 6);
    assert.equal(validateLlmBaseUrl('http://127.0.0.1:8080/v1/').baseUrl, 'http://127.0.0.1:8080/v1');
    assert.equal(validateLlmBaseUrl('http://localhost:11434').isLoopback, true);
    assert.equal(validateLlmBaseUrl('https://api.openai.com/v1').ok, true);
    assert.equal(validateLlmBaseUrl('https://user:pass@api.openai.com/v1').ok, false);
    assert.equal(validateLlmBaseUrl('http://192.168.1.10:8080/v1').ok, false);
    assert.equal(validateLlmBaseUrl('https://169.254.169.254/v1').ok, false);
    assert.equal(validateLlmBaseUrl('https://127.0.0.1/v1').ok, false);
    assert.equal(validateLlmBaseUrl('file:///C:/Windows').ok, false);
  });

  it('resolves legacy settings, explicit none override, and workstation env fallback cleanly', () => {
    // Legacy settings without llmProvider infers openai-compatible
    assert.equal(resolveLlmConfig({ llmBaseUrl: 'http://127.0.0.1:8080/v1', llmModel: 'local-demo-model' }, {}).provider, 'openai-compatible');
    // Explicit none ignores env fallback
    assert.equal(resolveLlmConfig({ llmProvider: 'none' }, { WORKSTATION_LLM_BASE_URL: 'http://127.0.0.1:8080/v1' }).provider, 'none');
    // Empty settings inherits WORKSTATION_LLM_* env fallback
    const fromEnv = resolveLlmConfig({}, { WORKSTATION_LLM_BASE_URL: 'http://127.0.0.1:8080/v1', WORKSTATION_LLM_MODEL: 'local-demo-model' });
    assert.equal(fromEnv.provider, 'openai-compatible');
    assert.equal(fromEnv.baseUrl, 'http://127.0.0.1:8080/v1');
    assert.equal(fromEnv.model, 'local-demo-model');
  });

  it('supports none, ollama, openai-compatible, openai, anthropic, and gemini (header-only auth)', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: 'llama3.1:8b' }] });
      if (url.endsWith('/api/chat')) return Response.json({ model: 'llama3.1:8b', message: { content: '<think>x</think>Ollama OK' } });
      if (url.includes('api.anthropic.com/v1/models')) return Response.json({ data: [{ id: 'claude-3-5-haiku-latest' }] });
      if (url.includes('api.anthropic.com/v1/messages')) return Response.json({ model: 'claude-3-5-haiku-latest', content: [{ type: 'text', text: 'Claude OK' }] });
      if (url.includes('generativelanguage.googleapis.com/v1beta/models') && init.method === 'GET') {
        return Response.json({ models: [{ name: 'models/gemini-2.5-flash' }] });
      }
      if (url.includes(':generateContent')) {
        return Response.json({ candidates: [{ content: { parts: [{ text: 'Gemini OK' }] } }] });
      }
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-4o-mini' }] });
      return Response.json({ model: 'gpt-4o-mini', choices: [{ message: { content: 'OpenAI OK' } }] });
    });

    // 1. none
    const noneStatus = await checkLlmStatus({ provider: 'none' });
    assert.equal(noneStatus.configured, false);
    await assert.rejects(() => createLlmAdapter({ provider: 'none' }).complete({ messages: [{ role: 'user', content: 'hi' }] }));

    // 2. ollama
    const ol = createLlmAdapter({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434' });
    assert.equal((await ol.checkHealth()).model, 'llama3.1:8b');
    assert.equal((await ol.complete({ messages: [{ role: 'user', content: 'hi' }] })).text, 'Ollama OK');

    // 3. anthropic
    const ant = createLlmAdapter({ provider: 'anthropic', apiKey: 'ant-secret' });
    assert.equal((await ant.checkHealth()).available, true);
    assert.equal((await ant.complete({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] })).text, 'Claude OK');
    const antCall = calls.find(c => c.url.includes('/v1/messages'));
    assert.equal(antCall.init.headers['x-api-key'], 'ant-secret');
    assert.equal(antCall.init.redirect, 'error');
    assert.equal(JSON.parse(antCall.init.body).system, 'sys');

    // 4. gemini (verify x-goog-api-key header & NEVER in URL query string!)
    const gem = createLlmAdapter({ provider: 'gemini', apiKey: 'gem-secret' });
    assert.equal((await gem.checkHealth()).model, 'gemini-2.5-flash');
    assert.equal((await gem.complete({ messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] })).text, 'Gemini OK');
    const gemCall = calls.find(c => c.url.includes(':generateContent'));
    assert.equal(gemCall.url.includes('gem-secret'), false);
    assert.equal(gemCall.init.headers['x-goog-api-key'], 'gem-secret');
    assert.equal(gemCall.init.redirect, 'error');

    // 5. openai (never sends chat_template_kwargs)
    const oai = createLlmAdapter({ provider: 'openai', apiKey: 'oai-secret' });
    assert.equal((await oai.complete({ messages: [{ role: 'user', content: 'hi' }] })).text, 'OpenAI OK');
    const oaiCall = calls.find(c => c.url.includes('api.openai.com/v1/chat/completions'));
    assert.equal(JSON.parse(oaiCall.init.body).chat_template_kwargs, undefined);
  });

  it('ModForge advisor grounds prompts in real EXE/DLL scan and collects game log tail cleanly', async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'modforge-logs-'));
    try {
      await fs.writeFile(path.join(tmp, 'ReShade.log'), 'INIT\nERROR: shader failed\n');
      await fs.writeFile(path.join(tmp, 'notes.txt'), 'IGNORE');
      const excerpt = await collectRecentGameLogs(tmp, 'MW2CR.exe');
      assert.match(excerpt, /shader failed/);
      assert.doesNotMatch(excerpt, /IGNORE/);

      const fetchMock = t.mock.method(globalThis, 'fetch', async () => Response.json({
        model: 'local-demo-model',
        choices: [{ message: { content: '<think>check</think>- Giữ nguyên version.dll.' } }],
      }));
      const wukong = getCatalogById('black-myth-wukong');
      const liveScan = {
        exists: true,
        executables: [{ relPath: 'b1\\Binaries\\Win64\\b1-Win64-Shipping.exe', arch: 'x64', peTimestampUtc: '2025-12-30T00:00:00Z', sizeBytes: 100 }],
        proxyDlls: [{ relPath: 'b1\\Binaries\\Win64\\version.dll', name: 'version.dll', sizeBytes: 136704 }],
        kernelDrivers: [{ name: 'hyperkd.sys' }],
      };
      const slots = computeSlotMap(wukong, liveScan, null);
      const llmConfig = { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', model: 'local-demo-model' };

      const adv = await adviseMods({ llmConfig, gameEntry: wukong, liveScan, slots, manifest: null, availableMods: [], userPrompt: 'Tư vấn' });
      assert.equal(adv.text, '- Giữ nguyên version.dll.');
      const body = JSON.parse(fetchMock.mock.calls[0].arguments[1].body);
      assert.match(body.messages[1].content, /version\.dll: occupied-vanilla/);
      assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });

      assert.equal((await summarizeMod({ llmConfig, gameEntry: wukong, liveScan, slots, modItem: { name: 'Map', source: 'nexus' } })).ok, true);
      assert.equal((await analyzeModPackage({ llmConfig, gameEntry: wukong, liveScan, slots, plan: { modName: 'X', verdict: 'BLOCK', strategyLabelVi: 'Render', reasonsVi: [], files: [] } })).ok, true);
      assert.equal((await diagnoseIssue({ llmConfig, gameEntry: getCatalogById('cod-mw2-cr'), liveScan: { executables: [], kernelDrivers: [] }, slots: [], manifest: null, issueText: 'crash', logExcerpts: excerpt })).ok, true);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
