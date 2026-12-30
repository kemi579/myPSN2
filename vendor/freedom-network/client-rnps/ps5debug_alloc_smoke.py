"""Allocate and release two pages in ShellUI through ps5debug-NG.

This checks debugger allocation before any RNPS hook attempt. It never writes
process code or account data, and it releases the allocation in finally.
"""

import argparse
import json
import socket
import struct

from ps5debug_loader_preflight import MAGIC, SUCCESS, exact, process_list, process_info, process_maps

PROCESS_ALLOC = 0xBDAA000B
PROCESS_FREE = 0xBDAA000C
LENGTH = 0x8000


def send(sock, opcode, body):
    sock.sendall(struct.pack("<III", MAGIC, opcode, len(body)) + body)
    status, = struct.unpack("<I", exact(sock, 4))
    if status != SUCCESS:
        raise RuntimeError(f"debugger opcode 0x{opcode:x} failed: 0x{status:x}")


def main(host):
    with socket.create_connection((host, 744), timeout=4) as sock:
        sock.settimeout(20)
        pids = [pid for name, pid in process_list(sock) if name == "SceShellUI"]
        if len(pids) != 1 or process_info(sock, pids[0]) != "SceShellUI":
            raise RuntimeError("ShellUI identity failed")
        pid = pids[0]
        address = None
        try:
            send(sock, PROCESS_ALLOC, struct.pack("<II", pid, LENGTH))
            address, = struct.unpack("<Q", exact(sock, 8))
            if not address or address % 0x4000:
                raise RuntimeError(f"invalid allocation address 0x{address:x}")
            matches = [(name, start, end, prot) for name, start, end, _, prot in process_maps(sock, pid)
                       if start <= address and address + LENGTH <= end]
            if not matches or not (matches[0][3] & 2):
                raise RuntimeError(f"allocation is absent or not writable: {matches}")
            print(json.dumps({"pid": pid, "address": f"0x{address:x}", "bytes": LENGTH,
                              "mapping": matches, "result": "allocated; releasing"}))
        finally:
            if address:
                send(sock, PROCESS_FREE, struct.pack("<IQI", pid, address, LENGTH))
                print(json.dumps({"address": f"0x{address:x}", "result": "released"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host")
    args = parser.parse_args()
    main(args.host)
