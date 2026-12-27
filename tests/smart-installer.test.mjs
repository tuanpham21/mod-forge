import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { getCatalogById } from "../src/data/catalog.mjs";
import { planCustomInstall } from "../src/core/smart-installer.mjs";
import { createAppServer } from "../src/server.mjs";

function makeMinimalPeBuffer({ arch = "x64", timestampSec = 1700000000 } = {}) {
  const buf = Buffer.alloc(512, 0);
  buf.write("MZ", 0, "ascii");
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write("PE\0\0", 0x80, "ascii");
  buf.writeUInt16LE(arch === "x86" ? 0x014c : 0x8664, 0x84);
  buf.writeUInt32LE(timestampSec, 0x88);
  return buf;
}

describe("Smart Custom Mod Installer", () => {
  let tmpRoot;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "modforge-smart-test-"));
  });

  after(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("routes UE5 .pak mods to b1\\Content\\Paks\\~mods on Wukong", async () => {
    const pakPath = path.join(tmpRoot, "CoolMod_P.pak");
    await fs.writeFile(pakPath, "PAKDATA");
    const plan = await planCustomInstall({
      catalogEntry: getCatalogById("black-myth-wukong"),
      liveScan: { exists: true, executables: [{ relPath: "b1\\Binaries\\Win64\\b1-Win64-Shipping.exe", arch: "x64" }], proxyDlls: [], kernelDrivers: [] },
      manifest: null,
      ingested: { sha256: "abc", sourcePath: pakPath, safetyReport: [], extractedFiles: [{ relPath: "CoolMod_v1/CoolMod_P.pak", fullPath: pakPath, sizeBytes: 7 }] },
      modName: "Cool Mod",
      modId: "123",
    });
    assert.equal(plan.verdict, "ALLOW");
    assert.equal(plan.strategy, "ue-pak");
    assert.equal(plan.files[0].destRelPath, "b1\\Content\\Paks\\~mods\\CoolMod_P.pak");
  });

  it("routes Spider-Man .suit/.smpcmod packages safely into Overstrike tools staging", async () => {
    const suitPath = path.join(tmpRoot, "TASM2.suit");
    await fs.writeFile(suitPath, "SUIT");
    const plan = await planCustomInstall({
      catalogEntry: getCatalogById("spider-man-remastered"),
      liveScan: { exists: true, executables: [{ relPath: "Spider-Man.exe", arch: "x64" }], proxyDlls: [], kernelDrivers: [] },
      manifest: null,
      ingested: { sha256: "abc", sourcePath: suitPath, safetyReport: [], extractedFiles: [{ relPath: "TASM2.suit", fullPath: suitPath, sizeBytes: 4 }] },
      modName: "Accurate TASM2 Suit",
      modId: "55",
    });
    assert.equal(plan.installKind, "external-tool");
    assert.equal(plan.strategy, "overstrike-stage");
    assert.match(plan.files[0].destRelPath, /^_tools\\Overstrike\\mods\\TASM2\.suit$/i);
  });

  it("blocks custom DLL overwriting locked vanilla version.dll on Wukong and blocks DLL on Randgrid.sys", async () => {
    const dllPath = path.join(tmpRoot, "version.dll");
    await fs.writeFile(dllPath, makeMinimalPeBuffer({ arch: "x64" }));
    const blockedSlot = await planCustomInstall({
      catalogEntry: getCatalogById("black-myth-wukong"),
      liveScan: {
        exists: true,
        executables: [{ relPath: "b1\\Binaries\\Win64\\b1-Win64-Shipping.exe", arch: "x64" }],
        proxyDlls: [{ relPath: "b1\\Binaries\\Win64\\version.dll", name: "version.dll", sizeBytes: 136704 }],
        kernelDrivers: [],
      },
      manifest: null,
      ingested: { sha256: "abc", sourcePath: dllPath, safetyReport: [], extractedFiles: [{ relPath: "version.dll", fullPath: dllPath, sizeBytes: 512 }] },
      modName: "Bad Loader",
      modId: "99",
    });
    assert.equal(blockedSlot.verdict, "BLOCK");
    assert.match(blockedSlot.reasonsVi.join(" "), /version\.dll/);

    const blockedKernel = await planCustomInstall({
      catalogEntry: getCatalogById("cod-mw2-2022"),
      liveScan: {
        exists: true,
        executables: [{ relPath: "sp22\\sp22-cod.exe", arch: "x64" }],
        proxyDlls: [],
        kernelDrivers: [{ name: "Randgrid.sys" }],
      },
      manifest: null,
      ingested: { sha256: "abc", sourcePath: dllPath, safetyReport: [], extractedFiles: [{ relPath: "dxgi.dll", fullPath: dllPath, sizeBytes: 512 }] },
      modName: "Random Hook",
      modId: "88",
    });
    assert.equal(blockedKernel.verdict, "BLOCK");
    assert.match(blockedKernel.reasonsVi.join(" "), /Randgrid\.sys/);
  });

  it("plans, installs, and rolls back a custom ReShade preset via HTTP API end-to-end", async () => {
    const gamesRoot = path.join(tmpRoot, "Games");
    const vaultRoot = path.join(tmpRoot, "_MOD_VAULT");
    const savesRoot = path.join(tmpRoot, "_SAVES_BACKUP");
    const mw2Dir = path.join(gamesRoot, "Call of Duty - Modern Warfare 2 CR");
    await fs.mkdir(mw2Dir, { recursive: true });
    await fs.writeFile(path.join(mw2Dir, "MW2CR.exe"), makeMinimalPeBuffer({ arch: "x64" }));
    const inboxDir = path.join(vaultRoot, "inbox");
    await fs.mkdir(inboxDir, { recursive: true });
    const presetPath = path.join(inboxDir, "Photorealistic.ini");
    await fs.writeFile(presetPath, "Techniques=CAS@CAS.fx,Clarity@Clarity.fx\r\nPreprocessorDefinitions=\r\n");

    const server = createAppServer({ checkDrs: false, overrides: { gamesRoot, vaultRoot, savesBackupRoot: savesRoot } });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const pRes = await fetch(`${baseUrl}/api/mods/plan-custom`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameId: "cod-mw2-cr", filePath: presetPath, modName: "Photorealistic Preset", modId: "12" }),
      });
      assert.equal(pRes.status, 200);
      const pJson = await pRes.json();
      assert.equal(pJson.plan.verdict, "ALLOW");
      assert.equal(pJson.plan.strategy, "render-dir");
      assert.equal(pJson.plan.files[0].destRelPath, "Photorealistic.ini");

      const iRes = await fetch(`${baseUrl}/api/mods/install-custom`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameId: "cod-mw2-cr", filePath: presetPath, modName: "Photorealistic Preset", modId: "12" }),
      });
      assert.equal(iRes.status, 200);
      const installedFile = path.join(mw2Dir, "Photorealistic.ini");
      assert.match(await fs.readFile(installedFile, "utf8"), /Techniques=CAS/);

      const rRes = await fetch(`${baseUrl}/api/mods/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gameId: "cod-mw2-cr" }),
      });
      assert.equal(rRes.status, 200);
      await assert.rejects(() => fs.stat(installedFile));
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
