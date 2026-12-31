#!/usr/bin/env python3
"""Firmware-dependency audit for the Freedom resident ELF (read-only).

The upstream resident was measured on PS5 firmware 13.60. Before any patch
class can be trusted on 14.40, every place that assumes 13.60 has to be
visible in one report:

* ``0x1360`` firmware guards per file (the community build links
  freedom.c + freedom_community.c + freedom-signin.c + freedom_setup.c and,
  since the myPSN2 port scaffolding, the shared freedom_fw.h gate);
* every ``patch_*``/``sweep_*`` function in the resident sources, classified
  by how it finds its target:
    - ``symbolic_dlsym``   resolves an exported symbol by name and patches the
                           function prologue there; portable if the symbol and
                           its signature survive the firmware change;
    - ``exact_string``     rewrites an exact string inside a module/heap;
                           portable if the string survives, fail-closed if not;
    - ``exact_bytes``      scans for byte patterns (TLS pin checks, expected
                           prologues, error-code immediates); fail-closed on
                           mismatch, but a changed compiler can silently move
                           or reshape the pattern;
    - ``offset_layout``    depends on a hardcoded memory-layout fact (the
                           Hermes heap VMA offset); must be re-measured;
* sites of the hardcoded Hermes heap offset ``0x1018000``;
* byte-pattern array count (patterns that a re-measure must re-verify).

The audit only reads files on this host. It never contacts a console and
mutates nothing. See docs/PORT-14.40.md for how to use the report.
"""

import argparse
import json
import re
import sys
from pathlib import Path

# Files linked into the unified community ELF (build_community.sh entry).
COMMUNITY_FILES = [
    "freedom.c",
    "freedom_community.c",
    "freedom-signin.c",
    "freedom_setup.c",
    "freedom_fw.h",
]

# How each resident patch helper finds its target. Keep in sync with
# freedom.c by re-running this audit; unknown patch_* functions land in
# "unclassified" so a new helper cannot sneak in unreviewed.
PATCH_CLASSES = {
    "symbolic_dlsym": [
        "patch_ret0", "patch_arg2_u32", "patch_arg2_u8", "patch_arg2_u64",
        "patch_arg2_oid20", "patch_arg3_u32", "patch_token_str",
        "patch_np_signed_in",
    ],
    "exact_string": [
        "patch_module_string", "sweep_patch_at", "sweep_vma", "sweep_process",
        "sweep_host_char", "sweep_rest_char",
    ],
    "exact_bytes": [
        "patch_module_bytes", "patch_ssl_bypass", "patch_ssl_all",
        "patch_party_error_returns", "patch_shellcore_push2_url",
        "patch_shellcore_push2_eligibility",
    ],
    "offset_layout": [
        "patch_hermes_profile_hosts",
    ],
    "primitive": [
        "patch_bytes",
        # Writes strings into the offline-activation config buffer
        # (freedom-signin.c), not into a live process: no firmware pattern.
        "patch_str",
    ],
}
FUNCTION_TO_CLASS = {
    name: cls for cls, names in PATCH_CLASSES.items() for name in names
}

GUARD_RE = re.compile(r"0x1360")
FUNC_RE = re.compile(
    r"^(?:static\s+)?(?:int|bool|void)\s+((?:patch|sweep)_[A-Za-z0-9_]+)\s*\(",
    re.MULTILINE,
)
PATTERN_ARRAY_RE = re.compile(r"static const uint8_t\s+\w+\[")
HERMES_OFFSET_RE = re.compile(r"0x1018000")


def audit(elf_dir: Path) -> dict:
    guards_per_file = {}
    functions = {}
    hermes_offset_sites = []
    pattern_arrays = 0
    files_scanned = 0
    for path in sorted(elf_dir.glob("*.c")) + sorted(elf_dir.glob("*.h")):
        text = path.read_text(errors="replace")
        files_scanned += 1
        guards = len(GUARD_RE.findall(text))
        if guards:
            guards_per_file[path.name] = guards
        for name in FUNC_RE.findall(text):
            functions.setdefault(name, FUNCTION_TO_CLASS.get(name, "unclassified"))
        pattern_arrays += len(PATTERN_ARRAY_RE.findall(text))
        for lineno, line in enumerate(text.splitlines(), start=1):
            if HERMES_OFFSET_RE.search(line):
                hermes_offset_sites.append(f"{path.name}:{lineno}")

    by_class = {}
    for name, cls in sorted(functions.items()):
        by_class.setdefault(cls, []).append(name)
    for names in by_class.values():
        names.sort()

    return {
        "elfDir": str(elf_dir),
        "filesScanned": files_scanned,
        "communityFiles": COMMUNITY_FILES,
        "guards": {
            "total1360Literals": sum(guards_per_file.values()),
            "inCommunityBuild": sum(
                guards_per_file.get(name, 0) for name in COMMUNITY_FILES
            ),
            "perFile": guards_per_file,
        },
        "patchFunctionsByClass": by_class,
        "patchFunctionCount": len(functions),
        "unclassifiedPatchFunctions": by_class.get("unclassified", []),
        "hermesHeapOffsetSites": hermes_offset_sites,
        "bytePatternArrays": pattern_arrays,
        "mutations": 0,
    }


def summarize(report: dict) -> str:
    lines = [
        "Firmware 13.60 dependency audit (read-only, host-side)",
        f"ELF sources scanned: {report['filesScanned']} in {report['elfDir']}",
        "0x1360 literals: "
        f"{report['guards']['total1360Literals']} total, "
        f"{report['guards']['inCommunityBuild']} in community-build files "
        f"({', '.join(COMMUNITY_FILES)})",
    ]
    for name, count in sorted(report["guards"]["perFile"].items()):
        lines.append(f"  {name}: {count}")
    lines.append(f"Patch functions found: {report['patchFunctionCount']}")
    for cls in sorted(report["patchFunctionsByClass"]):
        names = report["patchFunctionsByClass"][cls]
        lines.append(f"  [{cls}] ({len(names)}): {', '.join(names)}")
    lines.append(
        f"Hermes heap offset 0x1018000 sites: {len(report['hermesHeapOffsetSites'])}"
    )
    for site in report["hermesHeapOffsetSites"]:
        lines.append(f"  {site}")
    lines.append(f"Byte-pattern arrays to re-verify: {report['bytePatternArrays']}")
    lines.append("mutations: 0")
    return "\n".join(lines)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    root = Path(__file__).resolve().parents[2]
    parser.add_argument(
        "--elf-dir",
        default=str(root / "vendor" / "freedom-network" / "client-elf"),
        help="directory with resident ELF sources (default: vendored client-elf)",
    )
    parser.add_argument("--json", action="store_true", help="print JSON instead of the summary")
    args = parser.parse_args(argv)

    elf_dir = Path(args.elf_dir)
    if not elf_dir.is_dir():
        print(f"elf dir not found: {elf_dir}", file=sys.stderr)
        return 2
    report = audit(elf_dir)
    print(json.dumps(report, indent=2) if args.json else summarize(report))
    return 0


if __name__ == "__main__":
    sys.exit(main())
