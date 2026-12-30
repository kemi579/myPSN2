"""Read-only preflight for a future NPXS40009 post-decrypt loader test.

No allocation, process write, protection change, or remote call is made here.
The candidate is deliberately not installed by this script.
"""

import argparse
import hashlib
import json
import socket
import struct
from pathlib import Path


MAGIC = 0xFFAABBCC
SUCCESS = 0x80000000
PROCESS_LIST = 0xBDAA0001
PROCESS_READ = 0xBDAA0002
PROCESS_MAPS = 0xBDAA0004
PROCESS_INFO = 0xBDAA000A
EXPECTED_ORIGINAL_SIZE = 3410656
EXPECTED_FIT_SIZE = 3409788
LIBRARY_NAME = "libSceRnpsBundle.sprx"
GUARDS = {
    0x4D1: bytes.fromhex("cc" * 15),
    0x124E: bytes.fromhex("e82d5d0000"),
    0x12FA: bytes.fromhex("e8815c0000"),
    0x6F80: bytes.fromhex("554889e5415741564154534883ec20"),
}


def exact(sock, length):
    data = bytearray()
    while len(data) < length:
        block = sock.recv(length - len(data))
        if not block:
            raise ConnectionError("debugger closed the connection")
        data.extend(block)
    return bytes(data)


def command(sock, opcode, body=b""):
    sock.sendall(struct.pack("<III", MAGIC, opcode, len(body)) + body)
    status, = struct.unpack("<I", exact(sock, 4))
    if status != SUCCESS:
        raise RuntimeError(f"debugger command 0x{opcode:08x} returned 0x{status:08x}")


def process_list(sock):
    command(sock, PROCESS_LIST)
    count, = struct.unpack("<I", exact(sock, 4))
    if count > 4096:
        raise ValueError("implausible process count")
    found = []
    for _ in range(count):
        name, pid = struct.unpack("<32si", exact(sock, 36))
        found.append((name.split(b"\0", 1)[0].decode("ascii", "replace"), pid))
    return found


def process_info(sock, pid):
    command(sock, PROCESS_INFO, struct.pack("<I", pid))
    data = exact(sock, 188)
    response_pid, = struct.unpack_from("<I", data)
    name = data[4:44].split(b"\0", 1)[0].decode("ascii", "replace")
    if response_pid != pid:
        raise ValueError("process identity changed")
    return name


def process_maps(sock, pid):
    command(sock, PROCESS_MAPS, struct.pack("<I", pid))
    count, = struct.unpack("<I", exact(sock, 4))
    if count > 65536:
        raise ValueError("implausible map count")
    entries = []
    for _ in range(count):
        name, start, end, offset, prot = struct.unpack("<32sQQQH", exact(sock, 58))
        entries.append((name.split(b"\0", 1)[0].decode("ascii", "replace"), start, end, offset, prot))
    return entries


def process_read(sock, pid, address, length):
    command(sock, PROCESS_READ, struct.pack("<IQI", pid, address, length))
    return exact(sock, length)


def preflight(host, candidate):
    original = candidate.parent / "NPXS40009.hbc"
    original_data = original.read_bytes()
    fit_data = candidate.read_bytes()
    if len(original_data) != EXPECTED_ORIGINAL_SIZE or len(fit_data) != EXPECTED_FIT_SIZE:
        raise ValueError("account HBC sizes changed; regenerate and review the route")
    if original_data[:8] != fit_data[:8] or original_data[8:12] != fit_data[8:12]:
        raise ValueError("Hermes magic or version differs")
    with socket.create_connection((host, 744), timeout=4) as sock:
        sock.settimeout(20)
        shell_pids = [pid for name, pid in process_list(sock) if name == "SceShellUI"]
        if len(shell_pids) != 1:
            raise ValueError(f"expected one ShellUI process, found {shell_pids}")
        pid = shell_pids[0]
        if process_info(sock, pid) != "SceShellUI":
            raise ValueError("ShellUI identity failed")
        maps = process_maps(sock, pid)
        code_maps = [(start, end, offset, prot) for name, start, end, offset, prot in maps
                     if LIBRARY_NAME in name and offset == 0 and (prot & 4)]
        if len(code_maps) != 1:
            raise ValueError(f"expected one {LIBRARY_NAME} code mapping, found {code_maps}")
        base, end, _, prot = code_maps[0]
        if end - base < 0x7000:
            raise ValueError("bundle library code mapping is too small")
        for offset, expected in GUARDS.items():
            found = process_read(sock, pid, base + offset, len(expected))
            if found != expected:
                raise ValueError(f"code guard mismatch at +0x{offset:x}: {found.hex()}")
    return {
        "pid": pid,
        "libraryBase": f"0x{base:x}",
        "libraryProtection": prot,
        "originalSha256": hashlib.sha256(original_data).hexdigest(),
        "candidateSha256": hashlib.sha256(fit_data).hexdigest(),
        "candidateBytes": len(fit_data),
        "bytesAvailable": len(original_data),
        "mutations": 0,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    parser.add_argument("--candidate", type=Path,
                        default=Path(__file__).resolve().parent.parent / "build" / "NPXS40009-route-fit-probe.hbc")
    args = parser.parse_args()
    print(json.dumps(preflight(args.host, args.candidate), indent=2))
