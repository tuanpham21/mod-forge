import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { createAppServer } from "../src/server.mjs";

function makeMinimalPeBuffer({ arch = "x64", timestampSec = 1700000000 } = {}) {
  const buf = Buffer.alloc(512, 0);
  buf.write("MZ", 0, "ascii");
  buf.writeUInt32LE(0x80, 0x3c); // e_lfanew
  buf.write("PE\0\0", 0x80, "ascii");
  buf.writeUInt16LE(arch === "x86" ? 0x014c : 0x8664, 0x84);
  buf.writeUInt32LE(timestampSec, 0x88);
  return buf;
}

describe("ModForge HTTP API Integration", () => {
  let tmpRoot;
  let gamesRoot;
  let vaultRoot;
  let savesRoot;
  let server;
  let baseUrl;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "modforge-api-test-"));
    gamesRoot = path.join(tmpRoot, "Games");
    vaultRoot = path.join(tmpRoot, "_MOD_VAULT");
    savesRoot = path.join(tmpRoot, "_SAVES_BACKUP");

    // Seed synthetic games mirroring real local collision & build constraints
    const wukongWin64 = path.join(gamesRoot, "Black Myth - Wukong", "b1", "Binaries", "Win64");
    await fs.mkdir(wukongWin64, { recursive: true });
    await fs.writeFile(path.join(wukongWin64, "b1-Win64-Shipping.exe"), makeMinimalPeBuffer({ arch: "x64" }));
    await fs.writeFile(path.join(wukongWin64, "version.dll"), Buffer.from("LAUNCHER_VERSION_DLL"));

    const mw3Dir = path.join(gamesRoot, "Call of Duty - Modern Warfare 3");
    await fs.mkdir(path.join(mw3Dir, "players2"), { recursive: true });
    await fs.writeFile(path.join(mw3Dir, "iw5sp.exe"), makeMinimalPeBuffer({ arch: "x86", timestampSec: 1354295660 }));
    await fs.writeFile(path.join(mw3Dir, "players2", "config.cfg"), 'seta cg_fov "65"\n');

    const unchartedDir = path.join(gamesRoot, "UNCHARTED - Legacy of Thieves Collection");
    await fs.mkdir(path.join(unchartedDir, "Uncharted4_data"), { recursive: true });
    await fs.writeFile(path.join(unchartedDir, "u4.exe"), makeMinimalPeBuffer({ arch: "x64", timestampSec: 1666073045 }));
    await fs.writeFile(path.join(unchartedDir, "tll.exe"), makeMinimalPeBuffer({ arch: "x64", timestampSec: 1666075713 }));
    await fs.writeFile(path.join(unchartedDir, "Uncharted4_data", "screeninfo.cfg"), "width=5120\n");

    const callistoWin64 = path.join(gamesRoot, "The Callisto Protocol", "TheCallistoProtocol", "Binaries", "Win64");
    await fs.mkdir(callistoWin64, { recursive: true });
    await fs.writeFile(
      path.join(callistoWin64, "TheCallistoProtocol-Win64-Shipping.exe"),
      makeMinimalPeBuffer({ arch: "x64", timestampSec: 1697245914 })
    );

    server = createAppServer({
      checkDrs: false,
      overrides: { gamesRoot, vaultRoot, savesBackupRoot: savesRoot },
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("serves GET /api/health and GET /api/games with live slot collisions", async () => {
    const hRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(hRes.status, 200);
    const health = await hRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.gamesRoot, gamesRoot);

    const gRes = await fetch(`${baseUrl}/api/games`);
    assert.equal(gRes.status, 200);
    const data = await gRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.games.length, 14);

    const wukong = data.games.find((g) => g.catalog.id === "black-myth-wukong");
    assert.ok(wukong);
    const versionSlot = wukong.slots.find((s) => s.slot === "version.dll");
    assert.equal(versionSlot.status, "occupied-vanilla");
    assert.equal(versionSlot.locked, true);
    assert.equal(wukong.recipeStatuses["wukong-csharploader-skip"].verdict, "BLOCK");
  });

  it("refuses blocked recipe install with HTTP 409", async () => {
    const res = await fetch(`${baseUrl}/api/mods/install-recipe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: "black-myth-wukong", recipeId: "wukong-csharploader-skip" }),
    });
    assert.equal(res.status, 409);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.blocked, true);
  });

  it("returns Nexus Free assisted download URL when localArchivePath is omitted", async () => {
    const res = await fetch(`${baseUrl}/api/mods/install-recipe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: "callisto-protocol", recipeId: "callisto-fov-hud-34" }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.needsManualNexusDownload, true);
    assert.match(json.filesUrl, /nexusmods\.com\/callistoprotocol\/mods\/34\?tab=files/);
  });

  it("backs up saves and ingests/installs/rolls back a local archive end-to-end", async () => {
    // 1. Save backup on MW3
    const bRes = await fetch(`${baseUrl}/api/games/cod-mw3-2011/backup-saves`, { method: "POST" });
    assert.equal(bRes.status, 200);
    const bJson = await bRes.json();
    assert.equal(bJson.ok, true);
    assert.ok(bJson.snapshot.totalFiles >= 1);

    // 2. Install local dummy addon from confined inbox into Uncharted + rollback
    const inboxDir = path.join(vaultRoot, "inbox");
    await fs.mkdir(inboxDir, { recursive: true });
    const dummyAddon = path.join(inboxDir, "renodx-unchartedlotc.addon64");
    await fs.writeFile(dummyAddon, Buffer.from("DUMMY_ADDON_PAYLOAD"));
    const iRes = await fetch(`${baseUrl}/api/mods/install-recipe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        gameId: "uncharted-lot",
        recipeId: "uncharted-renodx-hdr",
        localArchivePath: dummyAddon,
        skipCompanions: true,
      }),
    });
    assert.equal(iRes.status, 200);
    const iJson = await iRes.json();
    assert.equal(iJson.ok, true);

    const installedPath = path.join(gamesRoot, "UNCHARTED - Legacy of Thieves Collection", "renodx-unchartedlotc.addon64");
    assert.equal((await fs.readFile(installedPath, "utf8")), "DUMMY_ADDON_PAYLOAD");

    // 3. Rollback cleanly
    const rRes = await fetch(`${baseUrl}/api/mods/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: "uncharted-lot" }),
    });
    assert.equal(rRes.status, 200);
    const rJson = await rRes.json();
    assert.equal(rJson.ok, true);
    assert.equal(rJson.rollback.removedCount, 1);
    await assert.rejects(() => fs.stat(installedPath));
  });

  it("blocks cross-site CSRF, non-JSON POST, and arbitrary out-of-inbox paths", async () => {
    const csrfRes = await fetch(`${baseUrl}/api/mods/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
      body: JSON.stringify({ gameId: "uncharted-lot" }),
    });
    assert.equal(csrfRes.status, 403);

    const ctRes = await fetch(`${baseUrl}/api/mods/rollback`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ gameId: "uncharted-lot" }),
    });
    assert.equal(ctRes.status, 415);

    const outsidePath = path.join(tmpRoot, "outside.addon64");
    await fs.writeFile(outsidePath, Buffer.from("OUTSIDE"));
    const inspRes = await fetch(`${baseUrl}/api/inbox/inspect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ filePath: outsidePath }),
    });
    assert.equal(inspRes.status, 500);
    const inspJson = await inspRes.json();
    assert.match(inspJson.error, /inbox|Downloads/i);
  });

  it("blocks untrusted host in /api/system/open-url", async () => {
    const res = await fetch(`${baseUrl}/api/system/open-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://evil.example.com/payload" }),
    });
    assert.equal(res.status, 403);
  });
});
