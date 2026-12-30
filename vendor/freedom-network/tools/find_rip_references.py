"""Find x86-64 RIP-relative code references to virtual addresses in an export."""
import argparse
import json
from pathlib import Path

from capstone import Cs, CS_ARCH_X86, CS_MODE_64
from capstone.x86 import X86_OP_MEM, X86_REG_RIP


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--file-prefix", default="")
    parser.add_argument("--range", nargs=2, type=lambda value: int(value, 0))
    parser.add_argument("addresses", nargs="*", type=lambda value: int(value, 0))
    args = parser.parse_args()
    targets = set(args.addresses)
    manifest = json.loads((args.bundle / "manifest.json").read_text())
    decoder = Cs(CS_ARCH_X86, CS_MODE_64)
    decoder.detail = True
    decoder.skipdata = True
    for segment in manifest["segments"]:
        if not segment["file"].startswith(args.file_prefix):
            continue
        start = int(segment["start"], 16)
        data = (args.bundle / segment["file"]).read_bytes()
        for insn in decoder.disasm(data, start):
            if insn.id == 0:
                continue
            for operand in insn.operands:
                if operand.type == X86_OP_MEM and operand.mem.base == X86_REG_RIP:
                    target = insn.address + insn.size + operand.mem.disp
                    in_range = args.range and args.range[0] <= target < args.range[1]
                    if target in targets or in_range:
                        print(f"{target:#x} <- {insn.address:#x}: {insn.mnemonic} {insn.op_str}")


if __name__ == "__main__":
    main()
