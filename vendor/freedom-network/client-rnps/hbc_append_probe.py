"""Offline experiment: append one unused function to a Hermes 89 bundle."""
import copy
import hashlib
import os
import struct
import sys

from hbctool import hbc


def append_copy(source, output, function_index=4):
    with open(source, "rb") as stream:
        bundle = hbc.load(stream)
    obj = bundle.getObj()
    if obj["header"]["version"] != 89:
        raise ValueError("expected Hermes 89")
    headers = obj["functionHeaders"]
    original = headers[function_index]
    original_offset = obj["instOffset"]
    start = original["offset"] - original_offset
    code = obj["inst"][start : start + original["bytecodeSizeInBytes"]]
    insert_at = max(item["offset"] + item["bytecodeSizeInBytes"] for item in headers)
    insert_index = insert_at - original_offset
    header_size = 16
    code_size = len(code)

    for item in headers:
        item["offset"] += header_size
        item["infoOffset"] += header_size + code_size
    new_header = copy.deepcopy(headers[function_index])
    new_header["offset"] = insert_at + header_size
    headers.append(new_header)
    obj["header"]["functionCount"] += 1
    obj["header"]["debugInfoOffset"] += header_size + code_size
    obj["instOffset"] += header_size
    obj["inst"][insert_index:insert_index] = code
    for item in headers:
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
    with open(output, "wb") as stream:
        hbc.dump(bundle, stream)
    with open(output, "r+b") as stream:
        data = stream.read()
        stream.seek(-20, os.SEEK_END)
        stream.write(hashlib.sha1(data[:-20]).digest())
    with open(output, "rb") as stream:
        checked = hbc.load(stream)
    if checked.getFunctionCount() != len(headers):
        raise AssertionError("function count did not survive serialization")
    if checked.getFunction(len(headers) - 1)[4] != checked.getFunction(function_index)[4]:
        raise AssertionError("appended function changed")
    return os.path.getsize(output)


if __name__ == "__main__":
    print(append_copy(sys.argv[1], sys.argv[2]))
