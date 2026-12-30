"""Offline PfUserCreation route probe. Credential submission stays disabled."""
import os
import sys

from hbctool import hbc
from hbctool.hbc.hbc89.translator import assemble

from hbc_string_probe import save


def operand(kind, value, string=False):
    return kind, string, value


def instruction(opcode, *operands):
    return opcode, list(operands)


def replace_with_appended_code(bundle, fid, instructions, frame_size=None, environment_size=None):
    obj = bundle.getObj()
    body = assemble(instructions)
    offset = obj["header"]["debugInfoOffset"]
    obj["inst"][offset - obj["instOffset"]:offset - obj["instOffset"]] = body
    obj["header"]["debugInfoOffset"] += len(body)
    header = obj["functionHeaders"][fid]
    if "small" in header:
        raise ValueError("route function uses overflow header")
    header["offset"] = offset
    header["bytecodeSizeInBytes"] = len(body)
    if frame_size is not None:
        header["frameSize"] = frame_size
    if environment_size is not None:
        header["environmentSize"] = environment_size
    return body


def find_identifier(bundle, name):
    obj = bundle.getObj()
    index = 0
    for run in obj["stringKinds"]:
        count = run & 0x7FFFFFFF
        if run & 0x80000000:
            for sid in range(index, index + count):
                if bundle.getString(sid)[0] == name:
                    return sid
        index += count
    raise ValueError(f"missing identifier {name}")


def make_route_probe(source, output):
    with open(source, "rb") as stream:
        bundle = hbc.load(stream)
    obj = bundle.getObj()
    if obj["header"]["functionCount"] != 18413:
        raise ValueError("expected account bundle with eleven imported form functions")
    factory = 18402
    get = lambda name: find_identifier(bundle, name)

    route_module = bundle.getFunction(7827)[4]
    local_insert = None
    for index, (opcode, operands) in enumerate(route_module):
        if (opcode == "PutNewOwnByIdShort" and operands[0][2] == 6
                and bundle.getString(operands[-1][2])[0] == "onCancel"):
            local_insert = index + 1
            break
    if local_insert is None:
        raise ValueError("local action insertion point changed")
    route_module = route_module[:local_insert] + [
        instruction("LoadFromEnvironment", operand("Reg8", 8), operand("Reg8", 4), operand("UInt8", 4)),
        instruction("GetById", operand("Reg8", 8), operand("Reg8", 8), operand("UInt8", 4), operand("UInt16", get("transitionToCreateLocalUser"), True)),
        instruction("PutNewOwnById", operand("Reg8", 6), operand("Reg8", 8), operand("UInt16", get("onLocal"), True)),
    ] + route_module[local_insert:]
    replace_with_appended_code(bundle, 7827, route_module)

    module_factory = bundle.getFunction(14411)[4]
    insert_index = None
    for index, (opcode, operands) in enumerate(module_factory):
        previous = module_factory[index - 1] if index else None
        if (opcode == "Call2" and [value for _, _, value in operands] == [3, 5, 0, 3]
                and previous == instruction("LoadConstUInt8", operand("Reg8", 3), operand("UInt8", 3))):
            insert_index = index + 1
            break
    if insert_index is None:
        raise ValueError("React module import pattern changed")
    module_factory = module_factory[:insert_index] + [
        instruction("StoreToEnvironment", operand("Reg8", 1), operand("UInt8", 2), operand("Reg8", 3)),
        instruction("LoadConstUInt8", operand("Reg8", 6), operand("UInt8", 1)),
        instruction("Call2", operand("Reg8", 6), operand("Reg8", 5), operand("Reg8", 0), operand("Reg8", 6)),
        instruction("StoreToEnvironment", operand("Reg8", 1), operand("UInt8", 3), operand("Reg8", 6)),
    ] + module_factory[insert_index:]
    replace_with_appended_code(bundle, 14411, module_factory, environment_size=4)
    replace_with_appended_code(bundle, 14414, [
        instruction("LoadConstUndefined", operand("Reg8", 0)),
        instruction("Ret", operand("Reg8", 0)),
    ], frame_size=1)

    props = get("props")
    on_local = get("onLocal")
    bind = get("bind")
    create_element = get("createElement")
    render = [
        instruction("GetEnvironment", operand("Reg8", 0), operand("UInt8", 1)),
        instruction("LoadFromEnvironment", operand("Reg8", 1), operand("Reg8", 0), operand("UInt8", 2)),
        instruction("LoadFromEnvironment", operand("Reg8", 2), operand("Reg8", 0), operand("UInt8", 3)),
        instruction("CreateClosure", operand("Reg8", 3), operand("Reg8", 0), operand("UInt16", factory)),
        instruction("LoadThisNS", operand("Reg8", 4)),
        instruction("GetByIdShort", operand("Reg8", 4), operand("Reg8", 4), operand("UInt8", 1), operand("UInt8", props, True)),
        instruction("GetById", operand("Reg8", 5), operand("Reg8", 4), operand("UInt8", 2), operand("UInt16", on_local, True)),
        instruction("GetById", operand("Reg8", 7), operand("Reg8", 5), operand("UInt8", 1), operand("UInt16", bind, True)),
        instruction("LoadConstFalse", operand("Reg8", 6)),
        instruction("Call3", operand("Reg8", 5), operand("Reg8", 7), operand("Reg8", 5), operand("Reg8", 4), operand("Reg8", 6)),
        instruction("NewObject", operand("Reg8", 9)),
        instruction("PutNewOwnById", operand("Reg8", 9), operand("Reg8", 5), operand("UInt16", on_local, True)),
        instruction("LoadConstUndefined", operand("Reg8", 8)),
        instruction("Call4", operand("Reg8", 10), operand("Reg8", 3), operand("Reg8", 8), operand("Reg8", 1), operand("Reg8", 2), operand("Reg8", 9)),
        instruction("GetById", operand("Reg8", 11), operand("Reg8", 1), operand("UInt8", 1), operand("UInt16", create_element, True)),
        instruction("LoadConstNull", operand("Reg8", 12)),
        instruction("Call3", operand("Reg8", 0), operand("Reg8", 11), operand("Reg8", 1), operand("Reg8", 10), operand("Reg8", 12)),
        instruction("Ret", operand("Reg8", 0)),
    ]
    replace_with_appended_code(bundle, 14415, render, frame_size=13)
    save(bundle, output)
    with open(output, "rb") as stream:
        checked = hbc.load(stream)
    for fid in (7827, 14411, 14414, 14415):
        checked.getFunction(fid)
    if checked.getFunction(14415)[4] != render:
        raise AssertionError("render instructions changed on serialization")
    return {"bytes": os.path.getsize(output), "render_bytes": len(assemble(render))}


if __name__ == "__main__":
    print(make_route_probe(sys.argv[1], sys.argv[2]))
