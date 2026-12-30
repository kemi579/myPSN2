"""Disassemble a bounded address range from a PS Neighborhood x86-64 dump."""
import argparse
import json
from pathlib import Path

from capstone import Cs, CS_ARCH_X86, CS_MODE_64


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("start", type=lambda value: int(value, 0))
    parser.add_argument("length", type=lambda value: int(value, 0))
    args = parser.parse_args()
    if args.length < 1 or args.length > 4096:
        parser.error("length must be 1..4096")
    manifest = json.loads((args.bundle / "manifest.json").read_text())
    for segment in manifest["segments"]:
        begin, end = int(segment["start"], 16), int(segment["end"], 16)
        if begin <= args.start and args.start + args.length <= end:
            with (args.bundle / segment["file"]).open("rb") as file:
                file.seek(args.start - begin)
                data = file.read(args.length)
            decoder = Cs(CS_ARCH_X86, CS_MODE_64)
            decoder.skipdata = True
            for insn in decoder.disasm(data, args.start):
                print(f"{insn.address:#x}: {insn.mnemonic} {insn.op_str}")
            return
    parser.error("requested range is outside captured segments")


if __name__ == "__main__":
    main()
