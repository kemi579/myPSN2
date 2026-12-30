"""Show literal references around a raw x86-64 PS5 code address."""
import argparse
from pathlib import Path

from capstone import Cs, CS_ARCH_X86, CS_MODE_64
from capstone.x86_const import X86_OP_MEM, X86_REG_RIP


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("code", type=Path)
    parser.add_argument("code_base", type=lambda value: int(value, 0))
    parser.add_argument("start", type=lambda value: int(value, 0))
    parser.add_argument("length", type=lambda value: int(value, 0))
    parser.add_argument("data", type=Path)
    parser.add_argument("data_base", type=lambda value: int(value, 0))
    args = parser.parse_args()
    code = args.code.read_bytes()[args.start - args.code_base:
                                  args.start - args.code_base + args.length]
    data = args.data.read_bytes()
    engine = Cs(CS_ARCH_X86, CS_MODE_64)
    engine.detail = True
    engine.skipdata = True
    for ins in engine.disasm(code, args.start):
        if ins.id == 0:
            continue
        for operand in ins.operands:
            if operand.type == X86_OP_MEM and operand.mem.base == X86_REG_RIP:
                target = ins.address + ins.size + operand.mem.disp
                offset = target - args.data_base
                if 0 <= offset < len(data):
                    literal = data[offset:offset + 100].split(b"\0", 1)[0]
                    if len(literal) >= 2 and all(32 <= byte < 127 for byte in literal):
                        print(hex(ins.address), "->", hex(target), literal.decode())


if __name__ == "__main__":
    main()
