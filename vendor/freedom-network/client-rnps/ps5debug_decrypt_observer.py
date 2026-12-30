"""Temporary ShellUI RNPS decrypt observer with compare guards and rollback.

The observer counts decrypt calls and account-HBC matches. It does not copy
bytecode or change account data. A JSON recovery file is kept until every
call site and the trampoline are restored and the mapping is released.
"""

import argparse
import json
import socket
import struct
import time
from pathlib import Path

from ps5debug_loader_preflight import (
    MAGIC, SUCCESS, GUARDS, preflight, process_info, process_read, exact,
)

ROOT = Path(__file__).resolve().parent.parent
STUB = ROOT / "build" / "rnps_decrypt_observer.bin"
SESSION = ROOT / "build" / "rnps_decrypt_observer_session.json"
ALLOC = 0xBDAA000B
FREE = 0xBDAA000C
WRITE = 0xBDAA0003
PROTECT = 0xBDAA0008
LENGTH = 0x8000
HELPER = 0x6F80
CAVE = 0x4D1
CALLS = (0x124E, 0x12FA)


def connect(host):
    sock = socket.create_connection((host, 744), timeout=4)
    sock.settimeout(20)
    return sock


def status(sock, opcode, body):
    sock.sendall(struct.pack("<III", MAGIC, opcode, len(body)) + body)
    word, = struct.unpack("<I", exact(sock, 4))
    if word != SUCCESS:
        raise RuntimeError(f"debugger command 0x{opcode:x} returned 0x{word:x}")


def write(sock, pid, address, data):
    status(sock, WRITE, struct.pack("<IQI", pid, address, len(data)))
    sock.sendall(data)
    word, = struct.unpack("<I", exact(sock, 4))
    if word != SUCCESS or process_read(sock, pid, address, len(data)) != data:
        raise RuntimeError(f"write/readback failed at 0x{address:x}")


def compare_write(sock, pid, address, expected, replacement):
    found = process_read(sock, pid, address, len(expected))
    if found != expected:
        raise ValueError(f"guard mismatch at 0x{address:x}: {found.hex()}")
    write(sock, pid, address, replacement)


def allocate(sock, pid):
    status(sock, ALLOC, struct.pack("<II", pid, LENGTH))
    address, = struct.unpack("<Q", exact(sock, 8))
    if not address or address % 0x4000:
        raise RuntimeError(f"invalid allocation 0x{address:x}")
    return address


def protect(sock, pid, address, length, permissions):
    status(sock, PROTECT, struct.pack("<IQII", pid, address, length, permissions))


def free(sock, pid, address):
    status(sock, FREE, struct.pack("<IQI", pid, address, LENGTH))


def observer_bytes(helper, counter):
    data = STUB.read_bytes()
    if len(data) != 110 or data.count(b"\x11" * 8) != 1 or data.count(b"\x22" * 8) != 2:
        raise ValueError("observer binary was not built from the reviewed source")
    return data.replace(b"\x11" * 8, struct.pack("<Q", helper)).replace(
        b"\x22" * 8, struct.pack("<Q", counter))


def patches(base, remote):
    cave = b"\xff\x25\0\0\0\0" + struct.pack("<Q", remote)
    calls = {}
    for offset in CALLS:
        relative = base + CAVE - (base + offset + 5)
        calls[offset] = b"\xe8" + struct.pack("<i", relative)
    return cave, calls


def restore(host, session):
    pid, base, remote = session["pid"], session["base"], session["remote"]
    cave, calls = patches(base, remote)
    with connect(host) as sock:
        if process_info(sock, pid) != "SceShellUI":
            raise RuntimeError("ShellUI PID changed; cannot restore by address")
        for offset in reversed(CALLS):
            original, patched = GUARDS[offset], calls[offset]
            found = process_read(sock, pid, base + offset, len(original))
            if found == patched:
                write(sock, pid, base + offset, original)
            elif found != original:
                raise RuntimeError(f"call-site restore guard failed at +0x{offset:x}")
        original = GUARDS[CAVE][:14]
        found = process_read(sock, pid, base + CAVE, 14)
        if found == cave:
            write(sock, pid, base + CAVE, original)
        elif found != original:
            raise RuntimeError("trampoline restore guard failed")
        free(sock, pid, remote)
    SESSION.unlink(missing_ok=True)
    return {"restored": True, "pid": pid}


def observe(host, duration):
    if SESSION.exists():
        raise RuntimeError(f"prior observer session needs recovery: {SESSION}")
    report = preflight(host, ROOT / "build" / "NPXS40009-route-fit-probe.hbc")
    pid = report["pid"]
    base = int(report["libraryBase"], 16)
    session = None
    try:
        with connect(host) as sock:
            if process_info(sock, pid) != "SceShellUI":
                raise RuntimeError("ShellUI process changed")
            for offset, expected in GUARDS.items():
                if process_read(sock, pid, base + offset, len(expected)) != expected:
                    raise RuntimeError(f"code changed at +0x{offset:x}")
            remote = allocate(sock, pid)
            session = {"pid": pid, "base": base, "remote": remote, "host": host}
            SESSION.write_text(json.dumps(session, indent=2), encoding="utf-8")
            stub = observer_bytes(base + HELPER, remote + 0x4000)
            write(sock, pid, remote, stub)
            if process_read(sock, pid, remote + 0x4000, 16) != b"\0" * 16:
                raise RuntimeError("observer counters are not zero")
            protect(sock, pid, remote, 0x4000, 5)
            protect(sock, pid, remote + 0x4000, 0x4000, 3)
            cave, calls = patches(base, remote)
            compare_write(sock, pid, base + CAVE, GUARDS[CAVE][:14], cave)
            for offset in CALLS:
                compare_write(sock, pid, base + offset, GUARDS[offset], calls[offset])
            print(json.dumps({"installed": True, "pid": pid, "durationSeconds": duration}), flush=True)
            end = time.monotonic() + duration
            last = None
            while time.monotonic() < end:
                counters = struct.unpack("<QQ", process_read(sock, pid, remote + 0x4000, 16))
                if counters != last:
                    print(json.dumps({"allDecryptCalls": counters[0], "accountBundleMatches": counters[1]}), flush=True)
                    last = counters
                time.sleep(1)
    finally:
        if session:
            print(json.dumps(restore(host, session)), flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    parser.add_argument("--restore", action="store_true")
    parser.add_argument("--duration", type=int, default=90)
    args = parser.parse_args()
    if args.restore:
        print(json.dumps(restore(args.host, json.loads(SESSION.read_text(encoding="utf-8")))))
    else:
        if not 1 <= args.duration <= 180:
            parser.error("duration must be 1..180 seconds")
        observe(args.host, args.duration)
