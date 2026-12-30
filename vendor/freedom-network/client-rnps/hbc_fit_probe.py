"""Offline size probe: omit Hermes 89 function-source metadata."""
import os
import sys

from hbctool import hbc

from hbc_merge_form import patch_large_headers
from hbc_string_probe import save


def fit(source, output):
    with open(source, "rb") as stream:
        bundle = hbc.load(stream)
    obj = bundle.getObj()
    count = obj["header"]["functionSourceCount"]
    if obj["header"]["version"] != 89 or count != 524:
        raise ValueError("expected original 13.60 account source table")
    size = count * 8
    first_code = min(item["offset"] for item in obj["functionHeaders"])
    if first_code - obj["instOffset"] != size:
        raise ValueError("source table does not end at first function")
    del obj["inst"][:size]
    obj["header"]["functionSourceCount"] = 0
    for item in obj["functionHeaders"]:
        item["offset"] -= size
        item["infoOffset"] -= size
    obj["header"]["debugInfoOffset"] -= size
    patch_large_headers(obj)
    save(bundle, output)
    with open(output, "rb") as stream:
        checked = hbc.load(stream)
    if checked.getObj()["header"]["functionSourceCount"] != 0:
        raise AssertionError("source count did not serialize")
    if os.path.getsize(output) != os.path.getsize(source) - size:
        raise AssertionError("unexpected output size")
    changed = [fid for fid in range(bundle.getFunctionCount())
               if bundle.getFunction(fid, False)[:5] != checked.getFunction(fid, False)[:5]]
    if changed:
        raise AssertionError(f"decoded function changed: {changed[:10]}")
    return {"bytes": os.path.getsize(output), "removed": size}


if __name__ == "__main__":
    print(fit(sys.argv[1], sys.argv[2]))
