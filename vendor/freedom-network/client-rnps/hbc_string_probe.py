"""Offline experiment: append one literal and one identifier to Hermes 89."""
import hashlib
import os
import sys

from hbctool import hbc
from hbctool.util import hash_string


def append_string(obj, value, identifier):
    if not value.isascii() or len(value) >= 255:
        raise ValueError("probe expects a short ASCII string")
    header = obj["header"]
    sid = header["stringCount"]
    offset = len(obj["stringStorage"])
    encoded = value.encode("ascii")
    obj["stringTableEntries"].append({"isUTF16": 0, "offset": offset, "length": len(encoded)})
    obj["stringStorage"].extend(encoded)
    header["stringStorageSize"] = len(obj["stringStorage"])
    header["stringCount"] += 1
    kind = 0x80000000 if identifier else 0
    if obj["stringKinds"][-1] & 0x80000000 == kind:
        obj["stringKinds"][-1] += 1
    else:
        obj["stringKinds"].append(kind | 1)
        header["stringKindCount"] += 1
    if identifier:
        obj["identifierHashes"].append(hash_string(value))
        header["identifierCount"] += 1
    return sid


def save(bundle, output):
    with open(output, "wb") as stream:
        hbc.dump(bundle, stream)
    with open(output, "r+b") as stream:
        data = stream.read()
        stream.seek(-20, os.SEEK_END)
        stream.write(hashlib.sha1(data[:-20]).digest())


def append_probe(source, output):
    with open(source, "rb") as stream:
        bundle = hbc.load(stream)
    obj = bundle.getObj()
    old_offset = obj["instOffset"]
    literal_id = append_string(obj, "Freedom Network", False)
    identifier_id = append_string(obj, "FreedomAccountScreenFactory", True)
    save(bundle, output)
    with open(output, "rb") as stream:
        actual_offset = hbc.load(stream).getObj()["instOffset"]
    delta = actual_offset - old_offset
    obj["instOffset"] = actual_offset
    for item in obj["functionHeaders"]:
        item["offset"] += delta
        item["infoOffset"] += delta
        if "small" in item:
            pointer = item["infoOffset"]
            item["small"]["offset"] = pointer & 0xFFFF
            item["small"]["infoOffset"] = pointer >> 16
            # The original full header in the instruction tail also needs relocation.
            import struct
            encoded = struct.pack(
                "<7I3B", item["offset"], item["paramCount"],
                item["bytecodeSizeInBytes"], item["functionName"],
                item["infoOffset"], item["frameSize"], item["environmentSize"],
                item["highestReadCacheIndex"], item["highestWriteCacheIndex"],
                item["flags"],
            )
            index = pointer - obj["instOffset"]
            obj["inst"][index:index + len(encoded)] = encoded
    obj["header"]["debugInfoOffset"] += delta
    save(bundle, output)
    with open(output, "rb") as stream:
        checked = hbc.load(stream)
    if checked.getString(literal_id)[0] != "Freedom Network":
        raise AssertionError("literal did not survive")
    if checked.getString(identifier_id)[0] != "FreedomAccountScreenFactory":
        raise AssertionError("identifier did not survive")
    return delta, os.path.getsize(output)


if __name__ == "__main__":
    print(append_probe(sys.argv[1], sys.argv[2]))
