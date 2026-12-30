#!/usr/bin/env python3
"""Verify the imported Freedom Network snapshot against its upstream SHA-256 manifest.

Files modified deliberately for myPSN2 are listed in vendor/freedom-network/MYPSN2-PATCHES.md
and excluded from the strict check (their paths are printed as "patched").
"""
import hashlib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VENDOR = ROOT / "vendor" / "freedom-network"
MANIFEST = VENDOR / "SOURCE-MANIFEST.sha256"
PATCH_DOC = VENDOR / "MYPSN2-PATCHES.md"

patched = set(re.findall(r"^\|\s*`([^`]+)`\s*\|", PATCH_DOC.read_text(), re.M))
expected = {}
for line in MANIFEST.read_text().splitlines():
    digest, _, name = line.partition("  ")
    expected[name] = digest

missing, changed, ok = [], [], 0
for name, digest in expected.items():
    file = VENDOR / name
    if not file.is_file():
        missing.append(name)
        continue
    # Upstream generated SOURCE-MANIFEST.sha256 with LF line endings (the .ps1 files
    # are CRLF in the git checkout), so normalize CRLF before comparing.
    actual = hashlib.sha256(file.read_bytes().replace(b"\r\n", b"\n")).hexdigest()
    if actual != digest:
        changed.append(name)
    else:
        ok += 1

unexpected = sorted(set(changed) - patched)
for name in sorted(missing):
    print(f"MISSING  {name}")
for name in sorted(set(changed) & patched):
    print(f"PATCHED  {name}")
for name in unexpected:
    print(f"MODIFIED {name}  <-- undocumented local change")
print(f"Verified {ok}/{len(expected)} upstream files; {len(unexpected)} undocumented changes.")
sys.exit(1 if (missing or unexpected) else 0)
