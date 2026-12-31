// Stage 1/2 gate tests for the Switch-User menu research (docs/SWITCH-USER.md):
// a fake ps5debug server proves the 14.40 preflight only ever sends read-only
// opcodes, and the offline bundle gate fails closed instead of blessing a
// bundle it could not fully check. No console and no network needed.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PREFLIGHT = path.join(ROOT, "tools", "switch-user", "rnps_preflight.py");
const BUNDLE_CHECK = path.join(ROOT, "tools", "switch-user", "bundle_check.py");
const FW_AUDIT = path.join(ROOT, "tools", "switch-user", "fw1440_audit.py");

const MAGIC = 0xffaabbcc;
const SUCCESS = 0x80000000;
const READ_ONLY = new Set([0xbdaa0001, 0xbdaa0002, 0xbdaa0004, 0xbdaa000a]);
const SHELLUI_PID = 100;
const CORE_PID = 103;
const BASE = 0x100000000n;
const CORE_BASE = 0x200000000n;
// Planted "Sony server" strings in a fake libSceNpManager mapping. The third
// one straddles the 64 KiB read-chunk boundary on purpose (overlap logic).
const scanBuf = Buffer.alloc(0x20000);
scanBuf.write("https://ps5.%s.playstation.net/api/%s", 0x1000, "ascii");
scanBuf.write("asm.%s.community.playstation.net", 0x18000, "ascii");
scanBuf.write("cdn.rnps.dl.playstation.net", 0xfff0, "ascii");
// Party-daemon style error immediates (mov eax/ebx, imm32) for --scan-hex.
Buffer.from("b819375580", "hex").copy(scanBuf, 0x5000);
Buffer.from("bb21375580", "hex").copy(scanBuf, 0x9000);
// 13.60 guard bytes for libSceRnpsBundle.sprx (vendor reference). The 0x6f80
// site deliberately mismatches, simulating 14.40: the survey must report it,
// never "fix" it by writing.
const GUARDS = new Map([
  [0x4d1, Buffer.from("cc".repeat(15), "hex")],
  [0x124e, Buffer.from("e82d5d0000", "hex")],
  [0x12fa, Buffer.from("e8815c0000", "hex")],
  [0x6f80, Buffer.alloc(15, 0)],
]);

function nameField(text) {
  const buf = Buffer.alloc(32);
  buf.write(text, 0, "ascii");
  return buf;
}

function startFakePs5Debug() {
  const opcodes = [];
  const sockets = new Set();
  const server = createServer(sock => {
    sockets.add(sock);
    let buffer = Buffer.alloc(0);
    sock.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 12) return;
        const opcode = buffer.readUInt32LE(4);
        const len = buffer.readUInt32LE(8);
        if (buffer.length < 12 + len) return;
        const body = buffer.subarray(12, 12 + len);
        buffer = buffer.subarray(12 + len);
        opcodes.push(opcode);
        if (opcode === 0xbdaa0001) { // PROCESS_LIST
          const entries = [["SceShellUI", SHELLUI_PID], ["SceRNPSApp", 101], ["OtherProc", 102], ["SceShellCore", CORE_PID]];
          const payload = Buffer.alloc(4 + 4 + entries.length * 36);
          payload.writeUInt32LE(SUCCESS, 0);
          payload.writeUInt32LE(entries.length, 4);
          entries.forEach(([name, pid], i) => {
            nameField(name).copy(payload, 8 + i * 36);
            payload.writeInt32LE(pid, 8 + i * 36 + 32);
          });
          sock.write(payload);
        } else if (opcode === 0xbdaa000a) { // PROCESS_INFO
          const pid = body.readUInt32LE(0);
          const payload = Buffer.alloc(4 + 188);
          payload.writeUInt32LE(SUCCESS, 0);
          payload.writeUInt32LE(pid, 4);
          const names = { [SHELLUI_PID]: "SceShellUI", 101: "SceRNPSApp", [CORE_PID]: "SceShellCore" };
          payload.write(names[pid] || "OtherProc", 8, "ascii");
          sock.write(payload);
        } else if (opcode === 0xbdaa0004) { // PROCESS_MAPS
          const pid = body.readUInt32LE(0);
          const maps = pid === CORE_PID ? [
            ["libSceNpManager.sprx", CORE_BASE, CORE_BASE + 0x20000n, 0n, 5],
            ["libSceNpWebApi2.sprx", CORE_BASE + 0x300000n, CORE_BASE + 0x380000n, 0n, 5],
          ] : [
            ["libSceRnpsBundle.sprx", BASE, BASE + 0x20000n, 0n, 5],
            ["libSceShellUI.sprx", BASE + 0x300000n, BASE + 0x380000n, 0n, 5],
          ];
          const payload = Buffer.alloc(4 + 4 + maps.length * 58);
          payload.writeUInt32LE(SUCCESS, 0);
          payload.writeUInt32LE(maps.length, 4);
          maps.forEach(([name, start, end, offset, prot], i) => {
            const at = 8 + i * 58;
            nameField(name).copy(payload, at);
            payload.writeBigUInt64LE(start, at + 32);
            payload.writeBigUInt64LE(end, at + 40);
            payload.writeBigUInt64LE(offset, at + 48);
            payload.writeUInt16LE(prot, at + 56);
          });
          sock.write(payload);
        } else if (opcode === 0xbdaa0002) { // PROCESS_READ: status word, then data (real ps5debug + ps5debug-NG framing)
          const address = body.readBigUInt64LE(4);
          const length = body.readUInt32LE(12);
          const out = Buffer.alloc(length);
          for (const [off, bytes] of GUARDS) {
            if (address === BASE + BigInt(off)) bytes.copy(out);
          }
          if (address >= CORE_BASE && address < CORE_BASE + 0x20000n) {
            const off = Number(address - CORE_BASE);
            scanBuf.copy(out, 0, off, off + length);
          }
          const status = Buffer.alloc(4);
          status.writeUInt32LE(SUCCESS);
          sock.write(Buffer.concat([status, out]));
        } else {
          const payload = Buffer.alloc(4);
          payload.writeUInt32LE(0xdead, 0); // any write opcode must fail loudly
          sock.write(payload);
        }
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    resolve({
      port: server.address().port,
      opcodes,
      async close() {
        for (const s of sockets) s.destroy();
        await new Promise(r => server.close(r));
      },
    });
  }));
}

function runAsync(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args);
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

function syntheticBundle(magicOk = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "mypsn2-bundle-"));
  const file = path.join(dir, "NPXS40009.hbc");
  const data = Buffer.alloc(128);
  data.writeBigUInt64LE(magicOk ? 0x1f1903c103bc1fc6n : 0x0123456789abcdefn, 0);
  data.writeUInt32LE(89, 8);
  writeFileSync(file, data);
  return { dir, file };
}

test("14.40 preflight surveys ShellUI read-only and reports 13.60 guard mismatch", async () => {
  const fake = await startFakePs5Debug();
  try {
    const run = await runAsync("python3", [PREFLIGHT, "127.0.0.1", "--port", String(fake.port), "--firmware", "14.40"]);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.readOnly, true);
    assert.equal(report.mutations, 0);
    assert.equal(report.validatedOnTarget, false);
    assert.deepEqual(report.processes.sceShellUI, [SHELLUI_PID]);
    assert.deepEqual(report.processes.sceRNPSApp, [101]);
    const shell = report.shellui[0];
    assert.equal(shell.ok, true);
    assert.equal(shell.rnpsBundleLibrary.codeMappingsFound, 1);
    assert.equal(shell.rnpsBundleLibrary.guards1360Reference["0x4d1"].match1360, true);
    assert.equal(shell.rnpsBundleLibrary.guards1360Reference["0x6f80"].match1360, false);
    assert.equal(shell.rnpsBundleLibrary.guards1360AllMatch, false);
    assert.ok(report.findings.some(f => f.includes("must NOT be reused")));
    for (const op of fake.opcodes) assert.ok(READ_ONLY.has(op), `non-read-only opcode 0x${op.toString(16)} sent`);
    assert.ok(fake.opcodes.includes(0xbdaa0002), "guard reads should have happened");
  } finally {
    await fake.close();
  }
});

test("--scan-hosts finds Sony host strings in ShellCore modules, read-only", async () => {
  const fake = await startFakePs5Debug();
  try {
    const run = await runAsync("python3", [PREFLIGHT, "127.0.0.1", "--port", String(fake.port), "--scan-hosts"]);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutations, 0);
    assert.ok(report.sonyHostScan.sonyHostStringsFound >= 3);
    const core = report.sonyHostScan.processes.find(p => p.pid === CORE_PID);
    assert.equal(core.ok, true);
    assert.ok(core.scannedBytes > 0);
    const mod = core.modulesWithSonyHosts.find(m => m.name === "libSceNpManager.sprx");
    assert.ok(mod, "libSceNpManager.sprx should have Sony host hits");
    assert.equal(mod.patterns["ps5.%s.playstation.net"].count, 1);
    assert.ok(mod.patterns["ps5.%s.playstation.net"].moduleOffsetsHex.includes("0x1008"));
    assert.equal(mod.patterns["asm.%s.community.playstation.net"].count, 1);
    // Straddles the 64 KiB chunk boundary: overlap must find it exactly once.
    assert.equal(mod.patterns["rnps.dl.playstation.net"].count, 1);
    assert.equal(mod.patterns["playstation.net"].count, 3);
    for (const op of fake.opcodes) assert.ok(READ_ONLY.has(op), `non-read-only opcode 0x${op.toString(16)} sent`);
  } finally {
    await fake.close();
  }
});

test("--scan-hex finds byte patterns in executable mappings, read-only", async () => {
  const fake = await startFakePs5Debug();
  try {
    const run = await runAsync("python3", [PREFLIGHT, "127.0.0.1", "--port", String(fake.port), "--scan-hex", "19375580,21375580"]);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutations, 0);
    assert.equal(report.byteScan.totalHits, 2);
    const core = report.byteScan.processes.find(p => p.pid === CORE_PID);
    assert.equal(core.ok, true);
    const mod = core.mapsWithHits.find(m => m.name === "libSceNpManager.sprx");
    assert.ok(mod, "libSceNpManager.sprx should have byte-pattern hits");
    assert.equal(mod.patterns["19375580"].count, 1);
    assert.ok(mod.patterns["19375580"].moduleOffsetsHex.includes("0x5001"));
    assert.equal(mod.patterns["21375580"].count, 1);
    assert.ok(mod.patterns["21375580"].moduleOffsetsHex.includes("0x9001"));
    for (const op of fake.opcodes) assert.ok(READ_ONLY.has(op), `non-read-only opcode 0x${op.toString(16)} sent`);
  } finally {
    await fake.close();
  }
});

test("--scan-process limits --scan-hex to one process", async () => {
  const fake = await startFakePs5Debug();
  try {
    const run = await runAsync("python3", [PREFLIGHT, "127.0.0.1", "--port", String(fake.port), "--scan-hex", "19375580,21375580", "--scan-process", "SceShellCore"]);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.byteScan.totalHits, 2);
    assert.equal(report.byteScan.processes.length, 1);
    assert.equal(report.byteScan.processes[0].pid, CORE_PID);
    for (const op of fake.opcodes) assert.ok(READ_ONLY.has(op), `non-read-only opcode 0x${op.toString(16)} sent`);
  } finally {
    await fake.close();
  }
});

test("preflight with a bad-magic bundle exits 3 and still mutates nothing", async () => {
  const fake = await startFakePs5Debug();
  const { dir, file } = syntheticBundle(false);
  try {
    const run = await runAsync("python3", [PREFLIGHT, "127.0.0.1", "--port", String(fake.port), "--bundle", file]);
    assert.equal(run.code, 3, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutations, 0);
    assert.equal(report.bundle.header.magicOk, false);
    assert.equal(report.bundle.verdict, "FAIL");
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--dump-module dumps a module read-only to the host with a sha256 manifest", async () => {
  const { createHash } = await import("node:crypto");
  const { readFileSync, existsSync } = await import("node:fs");
  const fake = await startFakePs5Debug();
  const dir = mkdtempSync(path.join(tmpdir(), "mypsn2-dump-"));
  const dumpDir = path.join(dir, "out"); // does not exist yet: tool must create it
  try {
    const args = [PREFLIGHT, "127.0.0.1", "--port", String(fake.port),
      "--dump-module", "libSceNpManager.sprx", "--dump-process", "SceShellCore", "--dump-dir", dumpDir];
    const run = await runAsync("python3", args);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutations, 0);
    assert.equal(report.moduleDump.ok, true);
    assert.equal(report.moduleDump.totalBytes, 0x20000);
    const seg = report.moduleDump.segments[0];
    const dumped = readFileSync(path.join(dumpDir, seg.file));
    assert.equal(dumped.length, 0x20000);
    assert.ok(dumped.subarray(0x1000, 0x1000 + 8).equals(Buffer.from("https://", "ascii")));
    assert.equal(createHash("sha256").update(dumped).digest("hex"), seg.sha256);
    assert.ok(existsSync(path.join(dumpDir, "dump-manifest.json")));
    for (const op of fake.opcodes) assert.ok(READ_ONLY.has(op), `non-read-only opcode 0x${op.toString(16)} sent`);

    // Second run into the same dir must refuse to overwrite (fail-closed).
    const again = await runAsync("python3", args);
    assert.equal(again.code, 5, again.stderr);
    assert.equal(JSON.parse(again.stdout).moduleDump.ok, false);
    assert.equal(createHash("sha256").update(readFileSync(path.join(dumpDir, seg.file))).digest("hex"), seg.sha256,
      "existing dump must be unchanged after a refused overwrite");
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--dump-module for a missing module fails closed without writing files", async () => {
  const fake = await startFakePs5Debug();
  const dir = mkdtempSync(path.join(tmpdir(), "mypsn2-dump-missing-"));
  try {
    const run = await runAsync("python3", [PREFLIGHT, "127.0.0.1", "--port", String(fake.port),
      "--dump-module", "libDoesNotExist.sprx", "--dump-process", "SceShellCore", "--dump-dir", path.join(dir, "out")]);
    assert.equal(run.code, 5, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutations, 0);
    assert.equal(report.moduleDump.ok, false);
    assert.match(report.moduleDump.error, /no readable mappings/);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundle gate accepts the Hermes header but fails closed without identifier proof", () => {
  const { dir, file } = syntheticBundle(true);
  try {
    const run = spawnSync("python3", [BUNDLE_CHECK, file], { encoding: "utf8" });
    // A synthetic 128-byte file has no route identifiers, so the gate must
    // fail (exit 4) whether or not hbctool is installed -- never PASS.
    assert.equal(run.status, 4, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.header.magicOk, true);
    assert.equal(report.header.version, 89);
    assert.equal(report.verdict, "FAIL");
    assert.equal(report.mutations, 0);
    assert.deepEqual(readdirSync(dir), ["NPXS40009.hbc"], "gate must not write any output files");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundle gate rejects a wrong magic", () => {
  const { dir, file } = syntheticBundle(false);
  try {
    const run = spawnSync("python3", [BUNDLE_CHECK, file], { encoding: "utf8" });
    assert.equal(run.status, 4, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.header.magicOk, false);
    assert.ok(report.failures.includes("hermesMagic"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundle gate reports a missing file as an IO error, not a pass", () => {
  const run = spawnSync("python3", [BUNDLE_CHECK, path.join(tmpdir(), "definitely-missing-npxs40009.hbc")],
    { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /no such file/);
});

test("fw1440 audit classifies the resident patch helpers on the vendored sources", () => {
  const run = spawnSync("python3", [FW_AUDIT, "--json"], { encoding: "utf8", cwd: ROOT });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.mutations, 0);
  assert.ok(report.filesScanned > 50, `scanned only ${report.filesScanned} files`);
  // Every patch helper in the vendored tree must be classified; a new
  // unreviewed helper has to fail this test until someone classifies it.
  assert.deepEqual(report.unclassifiedPatchFunctions, []);
  const byClass = report.patchFunctionsByClass;
  assert.ok(byClass.symbolic_dlsym.includes("patch_np_signed_in"));
  assert.ok(byClass.exact_bytes.includes("patch_ssl_bypass"));
  assert.ok(byClass.offset_layout.includes("patch_hermes_profile_hosts"));
  assert.ok(byClass.offset_layout.length === 1);
  // The community build goes through the shared freedom_fw.h gate now: its
  // 0x1360 literals live there, the four entry files carry none.
  for (const name of ["freedom.c", "freedom_community.c", "freedom-signin.c", "freedom_setup.c"]) {
    assert.equal(report.guards.perFile[name] ?? 0, 0, `${name} should use the shared gate`);
  }
  assert.ok(report.guards.perFile["freedom_fw.h"] >= 1);
  assert.equal(report.guards.inCommunityBuild, report.guards.perFile["freedom_fw.h"]);
  assert.ok(report.hermesHeapOffsetSites.length >= 1);
});

test("fw1440 audit reports a missing elf dir as an IO error", () => {
  const run = spawnSync("python3", [FW_AUDIT, "--elf-dir", path.join(tmpdir(), "definitely-missing-elf-dir")],
    { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /not found/);
});
