"""Find little-endian 64-bit references to virtual addresses in an export."""
import argparse
import json
import struct
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("addresses", nargs="+", type=lambda value: int(value, 0))
    args = parser.parse_args()
    manifest = json.loads((args.bundle / "manifest.json").read_text())
    needles = [(address, struct.pack("<Q", address)) for address in args.addresses]
    for segment in manifest["segments"]:
        base = int(segment["start"], 16)
        data = (args.bundle / segment["file"]).read_bytes()
        for target, needle in needles:
            at = data.find(needle)
            while at >= 0:
                print(f"{target:#x} <- {base + at:#x} ({segment['file']})")
                at = data.find(needle, at + 1)


if __name__ == "__main__":
    main()
