#!/usr/bin/env python3
"""Offline, fail-closed gate for an extracted NPXS40009 Hermes bundle.

Stage 2 of docs/SWITCH-USER.md. This tool only *reads* a bundle file that was
already extracted from a console (decryption/extraction is a separate stage-1
problem). It never installs, uploads or writes a patched bundle anywhere:
the default and only mode is check-and-report.

Checks, in order:
  1. Hermes bytecode header: 8-byte magic and uint32 version at offset 8
     (the same qword the vendor RNPS decrypt observer compares at
     bundle+0xb40, version 89 for the hbc89 probes).
  2. Optional caller-pinned expectations: size, SHA-256, function count.
     Nothing is hardcoded from the 13.60 bundle (its 3410656-byte size and
     18413 functions are *not* reused here) -- expectations must come from a
     manifest measured on the target firmware.
  3. Required route identifiers (transitionToCreateLocalUser, onLocal,
     onCancel) via hbctool, when hbctool is importable. Without hbctool the
     identifier check is UNKNOWN and the gate fails closed: an unchecked
     bundle is never reported as PASS.

Exit codes: 0 = PASS, 2 = file/IO error, 4 = gate failed (see JSON reasons).
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

HERMES_MAGIC = 0x1F1903C103BC1FC6
SUPPORTED_VERSION = 89
REQUIRED_IDENTIFIERS = ("transitionToCreateLocalUser", "onLocal", "onCancel")


def parse_header(data: bytes) -> dict:
    if len(data) < 12:
        return {"magicOk": False, "version": None, "detail": f"file too short ({len(data)} bytes)"}
    magic, version = int.from_bytes(data[0:8], "little"), int.from_bytes(data[8:12], "little")
    return {
        "magicOk": magic == HERMES_MAGIC,
        "magic": f"0x{magic:016x}",
        "version": version,
        "detail": "ok" if magic == HERMES_MAGIC else "Hermes magic mismatch",
    }


def identifiers_via_hbctool(path: Path) -> dict:
    """Enumerate bundle strings with hbctool, if available. Never raises."""
    try:
        from hbctool import hbc
    except Exception as exc:  # ImportError or broken install: stay fail-closed.
        return {"status": "unknown", "hbctool": False, "detail": f"hbctool unavailable: {exc.__class__.__name__}"}
    try:
        with open(path, "rb") as stream:
            bundle = hbc.load(stream)
        obj = bundle.getObj()
        header = obj["header"]
        string_count = header["stringCount"]
        if not isinstance(string_count, int) or not (0 < string_count <= 2_000_000):
            return {"status": "unknown", "hbctool": True, "detail": f"implausible stringCount {string_count!r}"}
        found = {}
        for sid in range(string_count):
            try:
                value = bundle.getString(sid)[0]
            except Exception:
                continue
            if value in REQUIRED_IDENTIFIERS:
                found[value] = sid
        report = {
            "status": "checked",
            "hbctool": True,
            "functionCount": header.get("functionCount"),
            "stringCount": string_count,
            "found": found,
            "missing": [name for name in REQUIRED_IDENTIFIERS if name not in found],
        }
        return report
    except Exception as exc:
        return {"status": "unknown", "hbctool": True, "detail": f"hbctool load failed: {exc.__class__.__name__}: {exc}"}


def analyze(path: Path, expect_size=None, expect_sha256=None, expect_functions=None) -> dict:
    data = path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    header = parse_header(data)
    checks = [
        {"name": "hermesMagic", "ok": header["magicOk"], "detail": header["detail"]},
        {"name": "version89", "ok": header["version"] == SUPPORTED_VERSION,
         "detail": f"version={header['version']}, supported={SUPPORTED_VERSION}"},
    ]
    if expect_size is not None:
        checks.append({"name": "size", "ok": len(data) == expect_size,
                       "detail": f"size={len(data)}, expected={expect_size}"})
    if expect_sha256 is not None:
        checks.append({"name": "sha256", "ok": digest == expect_sha256.lower(),
                       "detail": f"sha256={digest}, expected={expect_sha256.lower()}"})

    identifiers = identifiers_via_hbctool(path)
    if identifiers["status"] == "checked":
        checks.append({"name": "requiredIdentifiers", "ok": not identifiers["missing"],
                       "detail": f"missing={identifiers['missing']}"})
        if expect_functions is not None:
            checks.append({"name": "functionCount", "ok": identifiers["functionCount"] == expect_functions,
                           "detail": f"functionCount={identifiers['functionCount']}, expected={expect_functions}"})
    else:
        checks.append({"name": "requiredIdentifiers", "ok": False,
                       "detail": f"UNKNOWN (fail-closed): {identifiers.get('detail', 'not checked')}"})

    passed = all(check["ok"] for check in checks)
    return {
        "tool": "bundle_check",
        "file": path.name,
        "size": len(data),
        "sha256": digest,
        "header": header,
        "identifiers": identifiers,
        "checks": checks,
        "verdict": "PASS" if passed else "FAIL",
        "failures": [c["name"] for c in checks if not c["ok"]],
        "mutations": 0,
        "note": "Check-only gate. This tool never writes or installs a bundle.",
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path, help="extracted NPXS40009 .hbc file (read-only input)")
    parser.add_argument("--expect-size", type=int)
    parser.add_argument("--expect-sha256")
    parser.add_argument("--expect-functions", type=int,
                        help="function count measured on the target firmware (manifest value, not hardcoded)")
    parser.add_argument("--out", type=Path, help="also write the JSON report to this host-side file")
    args = parser.parse_args(argv)
    if not args.bundle.is_file():
        print(f"bundle_check: no such file: {args.bundle}", file=sys.stderr)
        return 2
    try:
        report = analyze(args.bundle, args.expect_size, args.expect_sha256, args.expect_functions)
    except OSError as exc:
        print(f"bundle_check: cannot read bundle: {exc}", file=sys.stderr)
        return 2
    text = json.dumps(report, indent=2)
    if args.out:
        args.out.write_text(text + "\n", encoding="utf-8")
    print(text)
    return 0 if report["verdict"] == "PASS" else 4


if __name__ == "__main__":
    sys.exit(main())
