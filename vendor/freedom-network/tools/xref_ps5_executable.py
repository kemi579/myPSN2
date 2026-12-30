"""Find common RIP-relative code references to a PS5 memory address."""
import argparse
import json
import re
import struct
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("target", type=lambda value: int(value, 0))
    parser.add_argument("--calls", action="store_true")
    args = parser.parse_args()
    manifest = json.loads((args.bundle / "manifest.json").read_text())
    # REX.W + LEA/MOV with mod=00, r/m=101, or indirect CALL/JMP.
    pattern = re.compile(rb"[\x48-\x4f][\x8d\x8b][\x05\x0d\x15\x1d\x25\x2d\x35\x3d]|\xff[\x15\x25]")
    for segment in manifest["segments"]:
        if not segment["prot"] & 4:
            continue
        data = (args.bundle / segment["file"]).read_bytes()
        base = int(segment["start"], 16)
        for match in pattern.finditer(data):
            size = len(match.group()) + 4
            if match.start() + size > len(data):
                continue
            disp = struct.unpack_from("<i", data, match.end())[0]
            resolved = base + match.start() + size + disp
            if resolved == args.target:
                print(segment["file"], hex(base + match.start()), match.group().hex(), disp)
        if args.calls:
            for match in re.finditer(rb"\xe8[\x00-\xff]{4}", data):
                disp = struct.unpack_from("<i", data, match.start() + 1)[0]
                resolved = base + match.start() + 5 + disp
                if resolved == args.target:
                    print(segment["file"], hex(base + match.start()), "CALL", disp)


if __name__ == "__main__":
    main()
