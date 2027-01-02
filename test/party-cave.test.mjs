// Gating tests for the PartyLink audio-cave probe (FREEDOM_PARTY_AUDIO_CAVE):
// the probe must stay opt-in (build default 0), keep the FreedomPartyAudio
// seam, carry its MIT attribution, and never reference dump tooling.
// Static checks only: no console, no network, no SDK needed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const ELF = path.join(ROOT, "vendor/freedom-network/client-elf");
const read = (p) => readFileSync(path.join(ROOT, p), "utf8");

test("cave build flag defaults to off and requires party audio", () => {
  const build = read("vendor/freedom-network/client-elf/build_community.sh");
  assert.match(build, /party_cave="\$\{FREEDOM_PARTY_AUDIO_CAVE:-0\}"/);
  assert.match(build, /FREEDOM_PARTY_AUDIO_CAVE requires FREEDOM_PARTY_AUDIO=1/);
  assert.match(build, /-DFREEDOM_PARTY_AUDIO_CAVE="\$party_cave"/);
  assert.match(build, /freedom_community_audiocave_candidate\.elf/);
  const stage = read("tools/console/stage-payload.sh");
  assert.match(stage, /FREEDOM_PARTY_AUDIO_CAVE=\$\{FREEDOM_PARTY_AUDIO_CAVE:-0\}/);
});

test("vendored PartyLink cave files keep MIT attribution", () => {
  for (const name of ["audio_cave.c", "audio_cave_abi.h", "ps5_pt.c", "ps5_pt.h"]) {
    const text = read(`vendor/freedom-network/client-elf/party_cave/${name}`);
    assert.match(text, /MIT License/, name);
    assert.match(text, /PXVLOMUSIC/, name);
  }
  assert.match(
    read("vendor/freedom-network/client-elf/party_cave/PARTYLINK-LICENSE"),
    /MIT License/,
  );
  const abi = read("vendor/freedom-network/client-elf/party_cave/audio_cave_abi.h");
  assert.match(abi, /AUDIO_MODE_BRIDGE\s+2/);
  assert.match(abi, /CAVE_RING_CAP 16384u/);
});

test("glue implements the FreedomPartyAudio seam over BRIDGE rings", () => {
  const gluePath = "vendor/freedom-network/client-elf/freedom_voice_party_cave.c";
  assert.ok(existsSync(path.join(ROOT, gluePath)));
  const glue = read(gluePath);
  for (const fn of [
    "freedom_party_audio_start",
    "freedom_party_audio_capture",
    "freedom_party_audio_playback",
    "freedom_party_audio_daemon_pid",
    "freedom_party_audio_stop",
  ]) {
    assert.match(glue, new RegExp(fn));
  }
  assert.match(glue, /AUDIO_MODE_BRIDGE/);
  assert.match(glue, /ScePartyDaemon/);
  // Fail-closed stop: a cave that never reports done keeps its mappings.
  assert.match(glue, /stop timed out.*mappings retained/);
  // No dump tooling may creep into the no-dump path (the word "dumps" in
  // explanatory comments is fine; dump APIs/flags are not).
  assert.doesNotMatch(glue, /kernel_proc_read_mem|ps5debug|--dump|dump_module/i);
});

test("echo worker remains the default driver; cave is only in the cave branch", () => {
  const build = read("vendor/freedom-network/client-elf/build_community.sh");
  assert.match(build, /freedom_voice_party_audio\.c/);
  assert.match(build, /freedom_voice_party_cave\.c/);
  assert.match(build, /party_cave\/ps5_pt\.c/);
  // Blob hygiene gates from the PartyLink build are preserved.
  assert.match(build, /audio_cave_entry is not at offset 0/);
  assert.match(build, /Audio cave ELF contains relocations/);
  assert.match(build, /Audio cave object has unresolved symbols/);
});
