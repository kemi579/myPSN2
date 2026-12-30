// Guards the console branding contract: the staged title identity and the
// resident-payload hostname must stay inside the byte budgets the in-memory
// patchers enforce, otherwise the PS5 silently keeps talking to Sony hosts.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const BRAND = path.join(ROOT, "tools", "console", "brand.py");

function stageTitle() {
  const dir = mkdtempSync(path.join(tmpdir(), "mypsn2-title-"));
  mkdirSync(path.join(dir, "sce_sys"), { recursive: true });
  mkdirSync(path.join(dir, "src"), { recursive: true });
  mkdirSync(path.join(dir, "tools"), { recursive: true });
  writeFileSync(path.join(dir, "sce_sys", "param.json"), JSON.stringify({
    conceptId: "93939",
    contentId: "UP9000-PPSA93939_00-FREEDOMNETWORK00",
    contentVersion: "01.000.000",
    localizedParameters: { defaultLanguage: "en-US", "en-US": { titleName: "Freedom Sign In" } },
    titleId: "PPSA93939"
  }));
  writeFileSync(path.join(dir, "src", "push_relay_http.h"),
    '#define FREEDOM_PUSH_HTTP_ORIGIN "https://server.example.invalid"\n');
  writeFileSync(path.join(dir, "tools", "stage_console.py"), 'TITLE = "PPSA93939"\n');
  writeFileSync(path.join(dir, "src", "main.cpp"),
    '"FREEDOM ONLINE ID" "FREEDOM SIGN IN" "Freedom Network title opened"\n');
  writeFileSync(path.join(dir, "src", "native_auth.c"),
    '"LINKED - RUN FREEDOM TO ACTIVATE"\n');
  writeFileSync(path.join(dir, "src", "demo_renderer.cpp"),
    '"[FreedomNative]" "Freedom: failure"\n');
  return dir;
}

function brand(dir, host, extra = []) {
  return spawnSync("python3", [BRAND, "--root", dir, "--host", host, ...extra],
    { encoding: "utf8" });
}

test("branding rewrites the title identity, origin and staging helper", () => {
  const dir = stageTitle();
  try {
    const run = brand(dir, "psn.example.org", ["--title-id", "PPSA93939"]);
    assert.equal(run.status, 0, run.stderr);
    const param = JSON.parse(readFileSync(path.join(dir, "sce_sys", "param.json"), "utf8"));
    assert.equal(param.titleId, "PPSA93939");
    assert.equal(param.conceptId, "93939");
    assert.equal(param.contentId, "UP9000-PPSA93939_00-MYPSN2NETWORK000");
    assert.match(param.contentId, /^[A-Z]{2}\d{4}-PPSA\d{5}_00-[A-Z0-9]{16}$/);
    assert.equal(param.localizedParameters["en-US"].titleName, "myPSN2 Sign In");
    assert.match(readFileSync(path.join(dir, "src", "push_relay_http.h"), "utf8"),
      /https:\/\/psn\.example\.org/);
    assert.match(readFileSync(path.join(dir, "tools", "stage_console.py"), "utf8"),
      /PPSA93939/);
    assert.doesNotMatch(readFileSync(path.join(dir, "src", "main.cpp"), "utf8"), /FREEDOM SIGN IN/);
    assert.match(readFileSync(path.join(dir, "src", "main.cpp"), "utf8"), /MYPSN2 SIGN IN/);
    assert.match(readFileSync(path.join(dir, "src", "native_auth.c"), "utf8"), /RUN MYPSN2/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host that cannot fit the in-memory patch slots is rejected", () => {
  const dir = stageTitle();
  try {
    const tooLong = brand(dir, "a-very-long-hostname-for-testing.example.com");
    assert.notEqual(tooLong.status, 0);
    assert.match(tooLong.stderr, /3\.\.26/);
    const badName = brand(dir, "Not_A_Host");
    assert.notEqual(badName.status, 0);
    assert.match(badName.stderr, /bare DNS name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a coordinated title ID change reaches the contentId", () => {
  const dir = stageTitle();
  try {
    const run = brand(dir, "psn.example.org", ["--title-id", "PPSA12345"]);
    assert.equal(run.status, 0, run.stderr);
    const param = JSON.parse(readFileSync(path.join(dir, "sce_sys", "param.json"), "utf8"));
    assert.equal(param.titleId, "PPSA12345");
    assert.equal(param.conceptId, "12345");
    assert.ok(param.contentId.includes("PPSA12345"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stageElf() {
  const dir = mkdtempSync(path.join(tmpdir(), "mypsn2-elf-"));
  writeFileSync(path.join(dir, "freedom.c"),
    'static const char HERMES_PROFILE_HOST_AFTER[] = "server.example.invalid";\n' +
    '_Static_assert(sizeof(HERMES_PROFILE_HOST_AFTER) - 1 == 22, "Hermes host length changed");\n');
  writeFileSync(path.join(dir, "build_community.sh"),
    'common=(-DFREEDOM_HERMES_URL_PATCH=1 -DFREEDOM_PUSH2_URL_PATCH=0)\n');
  writeFileSync(path.join(dir, "auth_dat.private.h"),
    '/* server.example.invalid is opaque test data */\n' +
    'static const unsigned char auth_dat[] = { 115, 101, 114, 118, 101, 114 };\n');
  return dir;
}

test("payload branding disables the fixed-length Hermes patch for other hosts", () => {
  const dir = stageElf();
  try {
    const run = brand(dir, "psn.example.org");
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(path.join(dir, "build_community.sh"), "utf8"),
      /-DFREEDOM_HERMES_URL_PATCH=0/);
    assert.match(readFileSync(path.join(dir, "freedom.c"), "utf8"),
      /sizeof\(HERMES_PROFILE_HOST_AFTER\) - 1 == 22/);
    assert.match(run.stdout, /hermesPatch=0/);
    assert.match(readFileSync(path.join(dir, "auth_dat.private.h"), "utf8"),
      /server\.example\.invalid is opaque test data/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("payload branding keeps Hermes only for the original 22-byte host slot", () => {
  const dir = stageElf();
  try {
    const run = brand(dir, "psn.mypsn2.example.org");
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(path.join(dir, "build_community.sh"), "utf8"),
      /-DFREEDOM_HERMES_URL_PATCH=1/);
    assert.match(run.stdout, /hermesPatch=1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the payload staging script refuses to invent the activation template", () => {
  const run = spawnSync("bash", [path.join(ROOT, "tools", "console", "stage-payload.sh")],
    { encoding: "utf8", env: { ...process.env, MYPSN2_HOST: "psn.example.org" } });
  assert.equal(run.status, 3);
  assert.match(run.stderr, /missing activation template/);
});

test("the title staging script requires a console hostname", () => {
  const run = spawnSync("bash", [path.join(ROOT, "tools", "console", "stage-title.sh")],
    { encoding: "utf8", env: { ...process.env, MYPSN2_HOST: "" } });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /MYPSN2_HOST/);
});

test("the SDK builder refuses a mutable or abbreviated SDK pin", () => {
  const run = spawnSync("bash", [path.join(ROOT, "tools", "console", "build-payload-sdk.sh")],
    { encoding: "utf8", env: { ...process.env, PS5_SDK_COMMIT: "dfcd88c5" } });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /40-digit commit/);
});

test("brand.py reports its usage without a root", () => {
  const run = spawnSync("python3", [BRAND, "--host", "psn.example.org"], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /--root/);
});

test("the vendor snapshot still carries only the documented patches", () => {
  const run = execFileSync("python3", [path.join(ROOT, "scripts", "verify-vendor.py")],
    { encoding: "utf8" });
  assert.match(run, /0 undocumented changes/);
});
