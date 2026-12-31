#!/usr/bin/env python3
"""Stage-1 read-only survey of a 14.40 console for the RNPS Switch-User menu.

Talks to a ps5debug-compatible server (TCP 744, protocol as used by the
vendor `client-rnps/ps5debug_loader_preflight.py`) but uses ONLY read-only
opcodes: process list / info / maps / read. There is deliberately no code
path for allocate, write, protect or remote-call opcodes (the vendor
decrypt-observer and alloc-smoke scripts DO write and must not be run on
14.40 -- their guards and offsets are 13.60-only). This survey therefore
cannot cause the black-screen crash that writing into SceShellUI can.

Nothing about 14.40 is assumed: no guard bytes, bundle sizes or offsets from
13.60 are treated as expected values. The vendor 13.60 guard bytes are read
back and *reported* as match/mismatch purely as a diagnostic proving whether
13.60 patch points can be reused (on 14.40 a mismatch is the expected,
interesting result -- it means new offsets must be measured from dumps).

Firmware is operator-declared (--firmware), because the ps5debug protocol
has no firmware query; the report records it as unprobed, never as verified.

--scan-hosts additionally performs the "console thinks it talks to Sony
servers" feasibility check read-only: it scans file-backed Sce modules in
SceShellCore/SceShellUI/ScePartyDaemon for Sony host strings (the strings
the vendor resident's hostname sweep rewrites on 13.60) and reports their
module offsets. Nothing is rewritten.

--scan-hex HEX[,HEX...] scans executable mappings (any name, so main images
count) in the same target processes for exact byte patterns -- e.g. the
party-daemon error immediates 19375580/21375580, which live in ScePartyDaemon's
main image rather than in a library module. Read-only, same budget/read caps.
--scan-process NAME limits any scan to that one process (recommended for
ScePartyDaemon: ~15 MiB and fast; scanning SceShellUI wholesale can stall
ps5debug-NG, which then times out or resets the connection).

--dump-module NAME --dump-dir DIR additionally dumps that module's readable
mappings from --dump-process to host-side files (console stays read-only;
existing files are never overwritten; a dump-manifest.json with per-segment
SHA-256 is written into DIR).

Exit codes: 0 = survey completed (findings may include anomalies),
2 = connection/protocol failure, 3 = --bundle given but header gate failed,
5 = --dump-module refused or failed (fail-closed, partial files removed).
The JSON report always carries "mutations": 0.

Usage (from a host that can reach the console, ps5debug payload running):
  python3 rnps_preflight.py <PS5_HOST> --firmware 14.40 \
      [--bundle NPXS40009-extracted.hbc] [--out report.json] [--scan-hosts]
"""

import argparse
import hashlib
import json
import re
import socket
import struct
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from bundle_check import analyze as analyze_bundle  # noqa: E402  (sibling script)

MAGIC = 0xFFAABBCC
SUCCESS = 0x80000000
PORT = 744

# ps5debug opcodes -- read-only allowlist. Anything else is refused locally
# before it could be sent, so this process cannot mutate the console.
PROCESS_LIST = 0xBDAA0001
PROCESS_READ = 0xBDAA0002
PROCESS_MAPS = 0xBDAA0004
PROCESS_INFO = 0xBDAA000A
READ_ONLY_OPCODES = frozenset({PROCESS_LIST, PROCESS_READ, PROCESS_MAPS, PROCESS_INFO})

MAX_PROCESSES = 4096
MAX_MAPS = 65536
MAX_READ = 0x10000

# Vendor 13.60 reference guards for libSceRnpsBundle.sprx code (offsets inside
# the offset-0 executable mapping). Report-only on other firmwares.
REFERENCE_1360_GUARDS = {
    0x4D1: bytes.fromhex("cc" * 15),
    0x124E: bytes.fromhex("e82d5d0000"),
    0x12FA: bytes.fromhex("e8815c0000"),
    0x6F80: bytes.fromhex("554889e5415741564154534883ec20"),
}
BUNDLE_LIBRARY = "libSceRnpsBundle.sprx"

# "Pretend to be Sony servers" feasibility scan (read-only): host strings the
# vendor resident rewrites in place on 13.60 (freedom.c sweep + the two
# patch_module_string templates + Push2/Hermes literals).
SONY_HOST_PATTERNS = (
    "playstation.net",
    "playstation.com",
    "ps5.%s.playstation.net",
    "asm.%s.community.playstation.net",
    "rnps.dl.playstation.net",
    "communication.playstation.net",
)
SCAN_TARGET_PROCESSES = ("SceShellCore", "SceShellUI", "ScePartyDaemon")
MAX_SCAN_MAP_SIZE = 0x2000000  # 32 MiB per mapping
DEFAULT_SCAN_BUDGET = 64 * 1024 * 1024  # total scanned bytes across processes

# Module dumping (--dump-module): sizes are validated *before* any byte is
# read or written, and existing host files are never overwritten.
DEFAULT_DUMP_MAX_SEGMENT = 32 * 1024 * 1024
DEFAULT_DUMP_MAX_TOTAL = 64 * 1024 * 1024


class DumpError(RuntimeError):
    pass


class ReadOnlyPs5Debug:
    def __init__(self, host: str, port: int, timeout: float = 20.0):
        self.sock = socket.create_connection((host, port), timeout=4)
        self.sock.settimeout(timeout)
        self.opcodes_used = set()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.sock.close()

    def _exact(self, length: int) -> bytes:
        data = bytearray()
        while len(data) < length:
            block = self.sock.recv(length - len(data))
            if not block:
                raise ConnectionError("debugger closed the connection")
            data.extend(block)
        return bytes(data)

    def _command(self, opcode: int, body: bytes = b"") -> None:
        if opcode not in READ_ONLY_OPCODES:
            raise ValueError(f"refusing non-read-only opcode 0x{opcode:08x}")
        self.opcodes_used.add(opcode)
        self.sock.sendall(struct.pack("<III", MAGIC, opcode, len(body)) + body)
        status, = struct.unpack("<I", self._exact(4))
        if status != SUCCESS:
            raise RuntimeError(f"debugger command 0x{opcode:08x} returned 0x{status:08x}")

    def process_list(self):
        self._command(PROCESS_LIST)
        count, = struct.unpack("<I", self._exact(4))
        if count > MAX_PROCESSES:
            raise ValueError("implausible process count")
        found = []
        for _ in range(count):
            name, pid = struct.unpack("<32si", self._exact(36))
            found.append((name.split(b"\0", 1)[0].decode("ascii", "replace"), pid))
        return found

    def process_info(self, pid: int) -> str:
        self._command(PROCESS_INFO, struct.pack("<I", pid))
        data = self._exact(188)
        response_pid, = struct.unpack_from("<I", data)
        if response_pid != pid:
            raise ValueError("process identity changed")
        return data[4:44].split(b"\0", 1)[0].decode("ascii", "replace")

    def process_maps(self, pid: int):
        self._command(PROCESS_MAPS, struct.pack("<I", pid))
        count, = struct.unpack("<I", self._exact(4))
        if count > MAX_MAPS:
            raise ValueError("implausible map count")
        entries = []
        for _ in range(count):
            name, start, end, offset, prot = struct.unpack("<32sQQQH", self._exact(58))
            entries.append({
                "name": name.split(b"\0", 1)[0].decode("ascii", "replace"),
                "start": start, "end": end, "offset": offset, "prot": prot,
            })
        return entries

    def process_read(self, pid: int, address: int, length: int) -> bytes:
        if not (0 < length <= MAX_READ) or address < 0:
            raise ValueError(f"refusing read of {length} bytes at 0x{address:x}")
        if PROCESS_READ not in READ_ONLY_OPCODES:
            raise ValueError("PROCESS_READ left the allowlist (bug)")
        self.opcodes_used.add(PROCESS_READ)
        body = struct.pack("<IQI", pid, address, length)
        self.sock.sendall(struct.pack("<III", MAGIC, PROCESS_READ, len(body)) + body)
        # Real ps5debug (and ps5debug-NG, PROTOCOL.md CMD_PROC_READ) answers
        # every command with a 4-byte status word first, then the data.
        # Skipping it desyncs the stream by 4 bytes per read -- caught on a
        # real 14.40 console where later commands returned garbage statuses.
        status, = struct.unpack("<I", self._exact(4))
        if status != SUCCESS:
            raise RuntimeError(f"debugger command 0x{PROCESS_READ:08x} returned 0x{status:08x}")
        return self._exact(length)


def interesting_maps(maps):
    out = []
    for m in maps:
        lowered = m["name"].lower()
        if any(token in lowered for token in ("rnps", "npxs", "shellui")):
            out.append({**m, "startHex": hex(m["start"]), "endHex": hex(m["end"]),
                        "size": m["end"] - m["start"]})
    return out


def survey_shellui(client: ReadOnlyPs5Debug, pid: int) -> dict:
    identity = client.process_info(pid)  # re-verify before any read
    if identity != "SceShellUI":
        return {"pid": pid, "ok": False, "detail": f"identity mismatch: {identity!r}, refusing to read"}
    maps = client.process_maps(pid)
    entry = {"pid": pid, "ok": True, "totalMaps": len(maps), "interestingMaps": interesting_maps(maps)}

    code_maps = [m for m in maps if BUNDLE_LIBRARY in m["name"] and m["offset"] == 0 and (m["prot"] & 4)]
    bundle = {"codeMappingsFound": len(code_maps)}
    if len(code_maps) == 1:
        base = code_maps[0]["start"]
        bundle["baseHex"] = hex(base)
        bundle["mappingSize"] = code_maps[0]["end"] - base
        guards = {}
        for offset, expected in REFERENCE_1360_GUARDS.items():
            try:
                found = client.process_read(pid, base + offset, len(expected))
                guards[hex(offset)] = {"expected1360": expected.hex(), "found": found.hex(),
                                       "match1360": found == expected}
            except Exception as exc:
                guards[hex(offset)] = {"expected1360": expected.hex(), "found": None,
                                       "match1360": False, "detail": f"read failed: {exc.__class__.__name__}"}
        bundle["guards1360Reference"] = guards
        bundle["guards1360AllMatch"] = all(g["match1360"] for g in guards.values())
    entry["rnpsBundleLibrary"] = bundle
    return entry


def scan_process(client: ReadOnlyPs5Debug, pid: int, expected_name: str, budget: int,
                 pattern_specs, map_ok, result_key: str) -> dict:
    """Read-only scan of one process's mappings for exact byte patterns.

    pattern_specs is a list of (label, bytes); map_ok(m) decides which
    mappings are read (size caps live in the callers). Mappings are read in
    <=MAX_READ chunks with overlap so patterns straddling a chunk boundary
    are still found exactly once (offsets deduplicated). Unreadable chunks
    are counted and skipped, never retried with writes.
    """
    identity = client.process_info(pid)  # re-verify before any read
    result = {"pid": pid, "ok": identity == expected_name, "expectedName": expected_name}
    if not result["ok"]:
        result["detail"] = f"identity mismatch: {identity!r}, refusing to scan"
        return result
    maps = client.process_maps(pid)
    patterns = [data for _label, data in pattern_specs]
    overlap = max(len(p) for p in patterns) - 1
    step = MAX_READ - overlap
    scanned = skipped = 0
    scanned_modules = 0
    hits_modules = []
    truncated = False
    for m in maps:
        size = m["end"] - m["start"]
        if not map_ok(m, size):
            continue
        if scanned >= budget:
            truncated = True
            break
        scanned_modules += 1
        found = {label: set() for label, _data in pattern_specs}
        addr = m["start"]
        while addr < m["end"]:
            want = min(MAX_READ, m["end"] - addr)
            try:
                data = client.process_read(pid, addr, want)
            except Exception:
                skipped += 1
                addr += step
                continue
            scanned += len(data)
            if scanned > budget:
                truncated = True
                break
            for label, pat in pattern_specs:
                at = 0
                while True:
                    idx = data.find(pat, at)
                    if idx < 0:
                        break
                    found[label].add(addr + idx)
                    at = idx + 1
            addr += step
        module_hits = {
            label: {
                "count": len(addrs),
                "moduleOffsetsHex": [hex(a - m["start"] + m["offset"]) for a in sorted(addrs)[:8]],
            }
            for label, addrs in found.items() if addrs
        }
        if module_hits:
            hits_modules.append({"name": m["name"], "startHex": hex(m["start"]),
                                 "size": size, "patterns": module_hits})
    result.update({"scannedBytes": scanned, "skippedReads": skipped, "truncatedByBudget": truncated,
                   "scannedModules": scanned_modules, result_key: hits_modules})
    return result


def scan_process_hosts(client: ReadOnlyPs5Debug, pid: int, expected_name: str, budget: int) -> dict:
    """Sony-host string scan: file-backed Sce module mappings only."""
    def map_ok(m, size):
        lowered = m["name"].lower()
        return ((lowered.endswith(".sprx") or "libsce" in lowered)
                and (m["prot"] & 1) and 0 < size <= MAX_SCAN_MAP_SIZE)
    specs = [(p, p.encode("ascii")) for p in SONY_HOST_PATTERNS]
    return scan_process(client, pid, expected_name, budget, specs, map_ok, "modulesWithSonyHosts")


def scan_process_hex(client: ReadOnlyPs5Debug, pid: int, expected_name: str, budget: int,
                     pattern_specs) -> dict:
    """Byte-pattern scan: executable mappings of any name (main images count)."""
    def map_ok(m, size):
        return (m["prot"] & 4) and 0 < size <= MAX_SCAN_MAP_SIZE
    return scan_process(client, pid, expected_name, budget, pattern_specs, map_ok, "mapsWithHits")


def dump_module(client: ReadOnlyPs5Debug, processes, process_name: str, pid_override,
                module_name: str, dump_dir: Path, firmware: str,
                max_segment: int, max_total: int) -> dict:
    """Dump readable mappings of one named module to host-side files.

    Console side stays read-only (PROCESS_READ only); files are written on
    the operator's host. Fail-closed: the full segment plan (existence,
    sizes, budgets, no-overwrite) is validated before the first read, and
    a mid-dump failure removes the partial files created by this run.
    """
    if pid_override is not None:
        if (process_name, pid_override) not in processes:
            raise DumpError(f"pid {pid_override} is not a {process_name} process")
        pid = pid_override
    else:
        pids = [p for n, p in processes if n == process_name]
        if len(pids) != 1:
            raise DumpError(f"expected exactly one {process_name}, observed {pids}; pass --dump-pid")
        pid = pids[0]
    if client.process_info(pid) != process_name:
        raise DumpError(f"process identity changed for pid {pid}; refusing to dump")

    maps = client.process_maps(pid)
    segments = [m for m in maps if m["name"] == module_name and (m["prot"] & 1)]
    if not segments:
        raise DumpError(f"no readable mappings named {module_name!r} in {process_name} (pid {pid})")
    total = 0
    for m in segments:
        size = m["end"] - m["start"]
        if size <= 0 or size > max_segment:
            raise DumpError(f"segment of {module_name} at {hex(m['start'])} is {size} bytes (limit {max_segment}); refusing")
        total += size
    if total > max_total:
        raise DumpError(f"total dump size {total} exceeds limit {max_total}; refusing")

    if dump_dir.exists() and not dump_dir.is_dir():
        raise DumpError(f"dump dir exists and is not a directory: {dump_dir}")
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", module_name)
    manifest_path = dump_dir / "dump-manifest.json"
    planned = []
    for i, m in enumerate(segments):
        path = dump_dir / f"{safe}.seg{i}.off{m['offset']:08x}.bin"
        planned.append((m, path))
    for _, path in planned + [(None, manifest_path)]:
        if path.exists():
            raise DumpError(f"refusing to overwrite existing file: {path}")

    dump_dir.mkdir(parents=True, exist_ok=True)
    created = []
    manifest_segments = []
    try:
        for m, path in planned:
            digest = hashlib.sha256()
            written = 0
            created.append(path)
            with open(path, "xb") as fh:
                addr = m["start"]
                while addr < m["end"]:
                    want = min(MAX_READ, m["end"] - addr)
                    data = client.process_read(pid, addr, want)
                    if len(data) != want:
                        raise DumpError(f"short read at {hex(addr)}: got {len(data)} of {want} bytes")
                    fh.write(data)
                    digest.update(data)
                    written += len(data)
                    addr += want
            if written != m["end"] - m["start"]:
                raise DumpError(f"segment size mismatch for {path.name}")
            manifest_segments.append({
                "file": path.name, "name": m["name"], "startHex": hex(m["start"]),
                "endHex": hex(m["end"]), "offset": m["offset"], "prot": m["prot"],
                "size": written, "sha256": digest.hexdigest(),
            })
    except BaseException:
        for path in created:
            path.unlink(missing_ok=True)
        raise

    manifest = {
        "tool": "rnps_preflight",
        "mode": "module-dump (read-only on console)",
        "ok": True,
        "mutations": 0,
        "consoleWrites": 0,
        "targetFirmware": firmware,
        "dumpedAtUtc": datetime.now(timezone.utc).isoformat(),
        "process": {"name": process_name, "pid": pid},
        "module": module_name,
        "totalBytes": total,
        "segments": manifest_segments,
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def scan_targets(processes, only_name=None):
    if only_name:
        return [(name, pid) for name, pid in processes if name == only_name][:6]
    return [(name, pid) for name, pid in processes if name in SCAN_TARGET_PROCESSES][:6]


def survey(host, port, firmware, bundle_path, scan_hosts=False, scan_budget=DEFAULT_SCAN_BUDGET,
           scan_hex=(), scan_process=None, dump_module_name=None, dump_process="SceShellUI", dump_pid=None, dump_dir=None,
           dump_max_segment=DEFAULT_DUMP_MAX_SEGMENT, dump_max_total=DEFAULT_DUMP_MAX_TOTAL) -> dict:
    findings = []
    bundle_report, bundle_exit = None, 0
    if bundle_path is not None:
        if not bundle_path.is_file():
            raise FileNotFoundError(f"--bundle not found: {bundle_path}")
        bundle_report = analyze_bundle(bundle_path)
        if not bundle_report["header"]["magicOk"] or bundle_report["header"]["version"] != 89:
            bundle_exit = 3
            findings.append("bundle header gate failed (magic/version) -- not a usable Hermes 89 bundle")

    with ReadOnlyPs5Debug(host, port) as client:
        processes = client.process_list()
        shellui_pids = [pid for name, pid in processes if name == "SceShellUI"]
        rnps_pids = [pid for name, pid in processes if name == "SceRNPSApp"]
        scan_report = None
        dump_report = None
        if len(shellui_pids) != 1:
            findings.append(f"expected exactly one SceShellUI, observed {shellui_pids}")
        if not rnps_pids:
            findings.append("SceRNPSApp not running right now (it appears when the account applet launches; re-run while Switch User/Add User is open)")

        shellui = []
        for pid in shellui_pids[:4]:
            try:
                entry = survey_shellui(client, pid)
            except Exception as exc:
                entry = {"pid": pid, "ok": False, "detail": f"{exc.__class__.__name__}: {exc}"}
            shellui.append(entry)
            lib = entry.get("rnpsBundleLibrary") or {}
            if lib.get("codeMappingsFound") not in (None, 1):
                findings.append(f"pid {pid}: {BUNDLE_LIBRARY} code mappings found = {lib['codeMappingsFound']} (13.60 preflight requires exactly 1)")
            elif lib.get("codeMappingsFound") == 1 and not lib.get("guards1360AllMatch"):
                findings.append(f"pid {pid}: 13.60 guard bytes do not all match -- expected on {firmware}; 13.60 patch points must NOT be reused, measure 14.40 offsets from dumps")

        if scan_process and not any(name == scan_process for name, _pid in processes):
            findings.append(f"--scan-process {scan_process}: no such process; scans will be empty")

        if scan_hosts:
            targets = scan_targets(processes, scan_process)
            budget = scan_budget
            entries = []
            total_hits = 0
            for name, pid in targets:
                try:
                    entry = scan_process_hosts(client, pid, name, budget)
                except Exception as exc:
                    entry = {"pid": pid, "ok": False, "expectedName": name,
                             "detail": f"{exc.__class__.__name__}: {exc}"}
                if entry.get("ok"):
                    budget -= entry.get("scannedBytes", 0)
                    for mod in entry.get("modulesWithSonyHosts", []):
                        total_hits += mod["patterns"].get("playstation.net", {}).get("count", 0)
                entries.append(entry)
            scan_report = {"processes": entries, "sonyHostStringsFound": total_hits}
            if total_hits == 0:
                findings.append("no Sony host strings found in scanned modules (scannedBytes may be 0 if the prot filter excluded every map -- check the scan entries before concluding)")
            if budget <= 0:
                findings.append("Sony-host scan truncated by byte budget; re-run with a larger --scan-max-bytes")

        hex_report = None
        if scan_hex:
            specs = []
            for hx in scan_hex:
                label = hx.strip().lower()
                specs.append((label, bytes.fromhex(label)))
            targets = scan_targets(processes, scan_process)
            budget = scan_budget
            entries = []
            total_hex_hits = 0
            for name, pid in targets:
                try:
                    entry = scan_process_hex(client, pid, name, budget, specs)
                except Exception as exc:
                    entry = {"pid": pid, "ok": False, "expectedName": name,
                             "detail": f"{exc.__class__.__name__}: {exc}"}
                if entry.get("ok"):
                    budget -= entry.get("scannedBytes", 0)
                    for mod in entry.get("mapsWithHits", []):
                        total_hex_hits += sum(pat["count"] for pat in mod["patterns"].values())
                entries.append(entry)
            hex_report = {"processes": entries, "patternsHex": [label for label, _ in specs],
                          "totalHits": total_hex_hits}
            if total_hex_hits == 0:
                findings.append("byte-pattern scan found no hits (check scannedBytes/truncatedByBudget before concluding the patterns are absent)")
            if budget <= 0:
                findings.append("byte-pattern scan truncated by byte budget; re-run with a larger --scan-max-bytes")

        if dump_module_name:
            try:
                dump_report = dump_module(client, processes, dump_process, dump_pid,
                                          dump_module_name, dump_dir, firmware,
                                          dump_max_segment, dump_max_total)
            except Exception as exc:
                dump_report = {"ok": False, "module": dump_module_name, "process": dump_process,
                               "error": f"{exc.__class__.__name__}: {exc}"}
                findings.append(f"module dump failed (fail-closed, console untouched): {exc}")
                if bundle_exit == 0:
                    bundle_exit = 5

        report = {
            "tool": "rnps_preflight",
            "stage": "1 (read-only survey)",
            "readOnly": True,
            "mutations": 0,
            "opcodesUsed": sorted(hex(op) for op in client.opcodes_used),
            "targetFirmware": firmware,
            "firmwareSource": "operator-declared via --firmware (ps5debug has no firmware query)",
            "validatedOnTarget": False,
            "processes": {"total": len(processes), "sceShellUI": shellui_pids, "sceRNPSApp": rnps_pids},
            "shellui": shellui,
            "sonyHostScan": scan_report,
            "byteScan": hex_report,
            "moduleDump": dump_report,
            "bundle": bundle_report,
            "findings": findings,
        }
    return report, bundle_exit


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", help="console IP reachable by ps5debug (TCP 744)")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--firmware", default="14.40", help="operator-declared target firmware (recorded, not probed)")
    parser.add_argument("--bundle", type=Path, help="optional already-extracted NPXS40009 .hbc to header-gate")
    parser.add_argument("--scan-hosts", action="store_true",
                        help="read-only scan of SceShellCore/SceShellUI/ScePartyDaemon modules for Sony host strings")
    parser.add_argument("--scan-max-bytes", type=int, default=DEFAULT_SCAN_BUDGET,
                        help="total byte budget for --scan-hosts (default %(default)s)")
    parser.add_argument("--scan-hex", action="append", default=[],
                        help="read-only scan of executable mappings for exact byte patterns, "
                             "hex, comma-separated or repeated (e.g. --scan-hex 19375580,21375580); "
                             "uses its own --scan-max-bytes budget")
    parser.add_argument("--scan-process", help="limit --scan-hosts/--scan-hex to this one process name "
                        "(e.g. ScePartyDaemon; recommended -- wholesale scans can stall ps5debug-NG)")
    parser.add_argument("--dump-module", help="read-only dump of this exact module name (e.g. libSceRnpsBundle.sprx) to --dump-dir on this host")
    parser.add_argument("--dump-process", default="SceShellUI", help="process to dump the module from (default %(default)s)")
    parser.add_argument("--dump-pid", type=int, help="exact pid when several processes share the name")
    parser.add_argument("--dump-dir", type=Path, help="host-side output directory for --dump-module (created if needed, never overwrites)")
    parser.add_argument("--dump-max-segment", type=int, default=DEFAULT_DUMP_MAX_SEGMENT)
    parser.add_argument("--dump-max-bytes", type=int, default=DEFAULT_DUMP_MAX_TOTAL)
    parser.add_argument("--out", type=Path, help="also write the JSON report to this host-side file")
    args = parser.parse_args(argv)
    if args.dump_module and not args.dump_dir:
        parser.error("--dump-module requires --dump-dir")
    scan_hex = []
    for chunk in args.scan_hex:
        scan_hex += [h for h in chunk.split(",") if h.strip()]
    for hx in scan_hex:
        try:
            bytes.fromhex(hx.strip())
        except ValueError:
            parser.error(f"--scan-hex pattern is not valid hex: {hx!r}")
    try:
        report, exit_code = survey(args.host, args.port, args.firmware, args.bundle,
                                   scan_hosts=args.scan_hosts, scan_budget=args.scan_max_bytes,
                                   scan_hex=scan_hex, scan_process=args.scan_process,
                                   dump_module_name=args.dump_module, dump_process=args.dump_process,
                                   dump_pid=args.dump_pid, dump_dir=args.dump_dir,
                                   dump_max_segment=args.dump_max_segment, dump_max_total=args.dump_max_bytes)
    except (OSError, ConnectionError, RuntimeError, ValueError, struct.error) as exc:
        print(f"rnps_preflight: survey failed: {exc.__class__.__name__}: {exc}", file=sys.stderr)
        return 2
    text = json.dumps(report, indent=2)
    if args.out:
        args.out.write_text(text + "\n", encoding="utf-8")
    print(text)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
