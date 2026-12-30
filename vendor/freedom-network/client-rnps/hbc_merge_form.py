"""Offline Hermes 89 merge experiment. Never install its output without runtime review."""
import copy
import os
import struct
import sys

from hbctool import hbc
from hbctool.hbc.hbc89.translator import assemble, opcode_operand

from hbc_string_probe import append_string, save


def string_kinds(obj):
    kinds = []
    for run in obj["stringKinds"]:
        kinds.extend([bool(run & 0x80000000)] * (run & 0x7FFFFFFF))
    if len(kinds) != obj["header"]["stringCount"]:
        raise AssertionError("invalid string kinds")
    return kinds


def remap_function(donor, fid, string_map, first_function):
    source = donor.getFunction(fid)[4]
    old_offsets = []
    position = 0
    for instruction in source:
        old_offsets.append(position)
        position += len(assemble([instruction]))
    old_offsets.append(position)
    old_to_index = {position: index for index, position in enumerate(old_offsets)}
    branches = []
    transformed = []
    for index, (opcode, operands) in enumerate(source):
        new_operands = []
        for operand_index, (kind, is_string, value) in enumerate(operands):
            if is_string:
                value = string_map[value]
                if kind == "UInt8" and value > 255:
                    if opcode.endswith("Short"):
                        opcode = opcode[:-5]
                    kind = "UInt16"
            elif opcode.startswith("CreateClosure") and operand_index == len(operands) - 1:
                if value < 1:
                    raise ValueError("imported function references donor root")
                value = first_function + value - 1
            if kind.startswith("Addr"):
                target = old_offsets[index] + value
                if target not in old_to_index:
                    raise ValueError(f"branch target {target} is not an instruction")
                branches.append((index, operand_index, old_to_index[target]))
                value = 0
            new_operands.append((kind, is_string, value))
        if len(opcode_operand[opcode]) != len(new_operands):
            raise ValueError(f"operand count changed for {opcode}")
        transformed.append((opcode, new_operands))

    for _ in range(10):
        positions = []
        position = 0
        for instruction in transformed:
            positions.append(position)
            position += len(assemble([instruction]))
        positions.append(position)
        grew = False
        for index, operand_index, target_index in branches:
            opcode, operands = transformed[index]
            kind, is_string, _ = operands[operand_index]
            distance = positions[target_index] - positions[index]
            if kind == "Addr8" and not -128 <= distance <= 127:
                if opcode + "Long" not in opcode_operand:
                    raise ValueError(f"cannot widen {opcode}")
                opcode += "Long"
                kind = "Addr32"
                grew = True
            operands[operand_index] = (kind, is_string, distance)
            transformed[index] = (opcode, operands)
        if not grew:
            return assemble(transformed)
    raise ValueError("branch widening did not converge")


def patch_large_headers(obj):
    for item in obj["functionHeaders"]:
        if "small" not in item:
            continue
        pointer = item["infoOffset"]
        item["small"]["offset"] = pointer & 0xFFFF
        item["small"]["infoOffset"] = pointer >> 16
        encoded = struct.pack(
            "<7I3B", item["offset"], item["paramCount"],
            item["bytecodeSizeInBytes"], item["functionName"],
            item["infoOffset"], item["frameSize"], item["environmentSize"],
            item["highestReadCacheIndex"], item["highestWriteCacheIndex"],
            item["flags"],
        )
        index = pointer - obj["instOffset"]
        obj["inst"][index:index + len(encoded)] = encoded


def merge(target_path, donor_path, output_path):
    with open(target_path, "rb") as stream:
        target = hbc.load(stream)
    with open(donor_path, "rb") as stream:
        donor = hbc.load(stream)
    obj = target.getObj()
    source = donor.getObj()
    if obj["header"]["version"] != 89 or source["header"]["version"] != 89:
        raise ValueError("both bundles must be Hermes 89")
    if any(source["header"][key] for key in ("regExpCount", "arrayBufferSize", "objKeyBufferSize", "objValueBufferSize")):
        raise ValueError("donor contains literal buffers that this probe cannot relocate")
    original_offset = obj["instOffset"]
    first_function = obj["header"]["functionCount"]
    target_kinds = string_kinds(obj)
    donor_kinds = string_kinds(source)
    known = {}
    for sid in range(target.getStringCount()):
        known.setdefault((target_kinds[sid], target.getString(sid)[0]), sid)
    string_map = {}
    for identifier in (False, True):
        for sid in range(donor.getStringCount()):
            if donor_kinds[sid] != identifier:
                continue
            value = donor.getString(sid)[0]
            key = (identifier, value)
            if key not in known:
                known[key] = append_string(obj, value, identifier)
            string_map[sid] = known[key]

    donor_headers = source["functionHeaders"]
    donor_info_start = donor_headers[1]["infoOffset"]
    donor_debug = source["header"]["debugInfoOffset"]
    info = source["inst"][donor_info_start - source["instOffset"] : donor_debug - source["instOffset"]]
    code = [remap_function(donor, fid, string_map, first_function)
            for fid in range(1, donor.getFunctionCount())]
    code_size = sum(map(len, code))
    insert_at = obj["header"]["debugInfoOffset"]
    cursor = insert_at
    for fid, chunk in enumerate(code, 1):
        item = copy.deepcopy(donor_headers[fid])
        if "small" in item:
            raise ValueError("donor overflow function header unsupported")
        item["offset"] = cursor
        item["bytecodeSizeInBytes"] = len(chunk)
        item["functionName"] = string_map[item["functionName"]]
        item["infoOffset"] = insert_at + code_size + donor_headers[fid]["infoOffset"] - donor_info_start
        obj["functionHeaders"].append(item)
        cursor += len(chunk)
    obj["header"]["functionCount"] += len(code)
    obj["header"]["debugInfoOffset"] += code_size + len(info)
    index = insert_at - original_offset
    payload = [byte for chunk in code for byte in chunk] + info
    obj["inst"][index:index] = payload
    save(target, output_path)
    with open(output_path, "rb") as stream:
        actual_offset = hbc.load(stream).getObj()["instOffset"]
    delta = actual_offset - original_offset
    obj["instOffset"] = actual_offset
    for item in obj["functionHeaders"]:
        item["offset"] += delta
        item["infoOffset"] += delta
    obj["header"]["debugInfoOffset"] += delta
    patch_large_headers(obj)
    save(target, output_path)

    with open(output_path, "rb") as stream:
        checked = hbc.load(stream)
    if checked.getFunctionCount() != first_function + len(code):
        raise AssertionError("merged function count mismatch")
    bad = [fid for fid in range(first_function)
           if target.getFunction(fid, False)[:5] != checked.getFunction(fid, False)[:5]]
    if bad:
        raise AssertionError(f"original functions changed: {bad[:10]}")
    for index, chunk in enumerate(code):
        if checked.getFunction(first_function + index, False)[4] != chunk:
            raise AssertionError(f"imported function {index + 1} changed")
        instructions = checked.getFunction(first_function + index)[4]
        positions = []
        cursor = 0
        for instruction in instructions:
            positions.append(cursor)
            cursor += len(assemble([instruction]))
        positions.append(cursor)
        boundaries = set(positions)
        for offset, (opcode, operands) in zip(positions, instructions):
            for kind, is_string, value in operands:
                if is_string and not 0 <= value < checked.getStringCount():
                    raise AssertionError(f"bad string in {opcode}")
                if kind.startswith("Addr") and offset + value not in boundaries:
                    raise AssertionError(f"bad branch in {opcode}")
            if opcode.startswith("CreateClosure"):
                reference = operands[-1][2]
                if not first_function <= reference < checked.getFunctionCount():
                    raise AssertionError(f"bad closure reference {reference}")
    return {"functions": checked.getFunctionCount(),
            "strings": checked.getStringCount(), "bytes": os.path.getsize(output_path)}


if __name__ == "__main__":
    print(merge(sys.argv[1], sys.argv[2], sys.argv[3]))
