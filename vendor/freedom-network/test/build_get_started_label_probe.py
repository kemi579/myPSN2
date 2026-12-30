"""Build a size-preserving, offline label probe for the extracted HBC 89 file.

Only function 13109's persistent-user button title operand is changed.
The button action, authentication flow, and all other bytes remain original.
"""
from pathlib import Path
import hashlib
import json

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "build/NPXS40009.hbc"
TARGET = ROOT / "build/NPXS40009-label-probe.hbc"
META = ROOT / "build/NPXS40009.hbctool/metadata.json"
EXPECTED_SHA256 = "49bc97fb3b444596d3df578f44883bf81db8ddf597185fb081f818043655c7aa"
OLD = (6251).to_bytes(2, "little")  # msgid_get_started
NEW = (11611).to_bytes(2, "little")  # msgid_sign_in

original = SOURCE.read_bytes()
if hashlib.sha256(original).hexdigest() != EXPECTED_SHA256:
    raise SystemExit("source HBC hash differs from the verified 13.60 bundle")
metadata = json.loads(META.read_text(encoding="utf-8"))
header = metadata["functionHeaders"][13109]
start = header["offset"]
end = start + header["bytecodeSizeInBytes"]
matches = [start + i for i in range(end - start - 1) if original[start+i:start+i+2] == OLD]
if matches != [0x2B66FF]:
    raise SystemExit(f"unexpected title operand positions: {matches}")
patched = bytearray(original)
patched[matches[0]:matches[0]+2] = NEW
if len(patched) != len(original) or sum(a != b for a, b in zip(original, patched)) != 2:
    raise SystemExit("probe changed more than the guarded two bytes")
TARGET.write_bytes(patched)
print(f"{TARGET} offset=0x{matches[0]:x} original={OLD.hex()} replacement={NEW.hex()}")
