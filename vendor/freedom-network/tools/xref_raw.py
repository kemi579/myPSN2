"""Find x86-64 RIP-relative references to a string in a raw PS5 memory map."""
import argparse
from pathlib import Path

from capstone import Cs, CS_ARCH_X86, CS_MODE_64
from capstone.x86_const import X86_OP_MEM, X86_REG_RIP


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("image", type=Path)
    parser.add_argument("base", type=lambda value: int(value, 0))
    parser.add_argument("needle")
    parser.add_argument("--target", type=lambda value: int(value, 0))
    args = parser.parse_args()
    data = args.image.read_bytes()
    encoded = args.needle.encode("ascii")
    targets = set()
    start = 0
    while (pos := data.find(encoded, start)) >= 0:
        targets.add(args.base + pos)
        start = pos + 1
    if args.target is not None:
        targets.add(args.target)
    print("targets:", ", ".join(hex(target) for target in sorted(targets)))
    engine = Cs(CS_ARCH_X86, CS_MODE_64)
    engine.detail = True
    engine.skipdata = True
    for ins in engine.disasm(data, args.base):
        if ins.id == 0:
            continue
        for operand in ins.operands:
            if operand.type == X86_OP_MEM and operand.mem.base == X86_REG_RIP:
                target = ins.address + ins.size + operand.mem.disp
                if target in targets:
                    print(hex(ins.address), ins.mnemonic, ins.op_str, "->", hex(target))


if __name__ == "__main__":
    main()
