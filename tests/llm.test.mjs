import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import {
  validateLlmBaseUrl,
  checkLlmStatus,
  adviseMods,
  summarizeMod,
  analyzeModPackage,
  collectRecentGameLogs,
  diagnoseIssue,
} from '../src/core/llm.mjs';
import { getCatalogById } from '../src/data/catalog.mjs';
import { computeSlotMap } from '../src/core/slots.mjs';

describe('LLM Support (OpenAI-compatible)', () => {
  it('validates loopback HTTP and public HTTPS while blocking LAN/file URLs', () => {
    assert.equal(validateLlmBaseUrl('http://127.0.0.1:18090/v1/').baseUrl, 'http://127.0.0.1:18090/v1');
    assert.equal(validateLlmBaseUrl('http://localhost:11434/v1').isLoopback, true);
    assert.equal(validateLlmBaseUrl('https://api.openai.com/v1').ok, true);
    assert.equal(validateLlmBaseUrl('http://192.168.1.10:8080/v1').ok, false);
    assert.equal(validateLlmBaseUrl('https://169.254.169.254/v1').ok, false);
    assert.equal(validateLlmBaseUrl('file:///C:/Windows').ok, false);
    assert.equal(validateLlmBaseUrl('').baseUrl, '');
  });

  it('checks /models status and strips <think> tags cleanly on chat completions', async t => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async url => {
      if (url.endsWith('/models')) {
        return Response.json({ data: [{ id: 'qwen4-35b-a3b' }] });
      }
      return Response.json({
        model: 'qwen4-35b-a3b',
        choices: [{ message: { content: '<think>internal reasoning</think>\n- Khuyên giữ version.dll gốc.' } }],
      });
    });

    const st = await checkLlmStatus({ baseUrl: 'http://127.0.0.1:18090/v1' });
    assert.equal(st.available, true);
    assert.equal(st.model, 'qwen4-35b-a3b');

    const wukong = getCatalogById('black-myth-wukong');
    const liveScan = {
      exists: true,
      executables: [{ relPath: 'b1\\Binaries\\Win64\\b1-Win64-Shipping.exe', arch: 'x64', peTimestampUtc: '2025-12-30T00:00:00Z', sizeBytes: 100 }],
      proxyDlls: [{ relPath: 'b1\\Binaries\\Win64\\version.dll', name: 'version.dll', sizeBytes: 136704 }],
      kernelDrivers: [{ name: 'hyperkd.sys' }],
    };
    const slots = computeSlotMap(wukong, liveScan, null);
    const res = await adviseMods({
      llmConfig: { baseUrl: 'http://127.0.0.1:18090/v1', model: 'qwen4-35b-a3b' },
      gameEntry: wukong,
      liveScan,
      slots,
      manifest: null,
      availableMods: [{ source: 'nexus', name: 'SPF Redux', version: '4.5', endorsements: 2899, downloads: 263000 }],
      userPrompt: 'Nên cài mod nào?',
    });
    assert.equal(res.text, '- Khuyên giữ version.dll gốc.');
    const chatReq = JSON.parse(fetchMock.mock.calls[1].arguments[1].body);
    assert.match(chatReq.messages[1].content, /version\.dll: occupied-vanilla/);
    assert.deepEqual(chatReq.chat_template_kwargs, { enable_thinking: false });

    const sum = await summarizeMod({
      llmConfig: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', apiKey: 'test-key' },
      gameEntry: wukong,
      liveScan,
      slots,
      modItem: { name: 'Simple Map', source: 'nexus', summary: 'Adds map' },
    });
    assert.equal(sum.ok, true);
    const cloudReq = JSON.parse(fetchMock.mock.calls[2].arguments[1].body);
    assert.equal(cloudReq.chat_template_kwargs, undefined);
    assert.equal(fetchMock.mock.calls[2].arguments[1].headers.Authorization, 'Bearer test-key');

    const pkg = await analyzeModPackage({
      llmConfig: { baseUrl: 'http://127.0.0.1:18090/v1', model: 'qwen4-35b-a3b' },
      gameEntry: wukong,
      liveScan,
      slots,
      plan: { modName: 'Test', verdict: 'BLOCK', strategyLabelVi: 'Render dir', reasonsVi: ['version.dll locked'], files: [] },
      readmeExcerpts: 'Drop into Win64',
    });
    assert.equal(pkg.ok, true);
  });

  it('collects tail of recent ReShade/crash logs and diagnoses issues cleanly', async t => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'modforge-logs-'));
    try {
      await fs.writeFile(path.join(tmp, 'ReShade.log'), 'INIT\nERROR: failed to compile shader\n');
      await fs.writeFile(path.join(tmp, 'unrelated.txt'), 'IGNORE ME');
      const excerpt = await collectRecentGameLogs(tmp, 'MW2CR.exe');
      assert.match(excerpt, /ReShade\.log/);
      assert.match(excerpt, /failed to compile shader/);
      assert.doesNotMatch(excerpt, /IGNORE ME/);

      t.mock.method(globalThis, 'fetch', async () => Response.json({
        model: 'qwen4-35b-a3b',
        choices: [{ message: { content: '1. Lỗi biên dịch shader ReShade.\n2. Gỡ mod ReShade.' } }],
      }));
      const diag = await diagnoseIssue({
        llmConfig: { baseUrl: 'http://127.0.0.1:18090/v1', model: 'qwen4-35b-a3b' },
        gameEntry: getCatalogById('cod-mw2-cr'),
        liveScan: { executables: [], kernelDrivers: [] },
        slots: [],
        manifest: null,
        issueText: 'Crash 0xc0000005',
        logExcerpts: excerpt,
      });
      assert.match(diag.text, /ReShade/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
