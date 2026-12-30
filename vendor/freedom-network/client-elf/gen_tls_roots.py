#!/usr/bin/env python3
"""Emit the two reviewed Let's Encrypt roots as PS5 C arrays."""
from pathlib import Path
import hashlib
import ssl
import sys

ROOTS = {
    "isrg_root_x1": "96bcec06264976f37460779acf28c5a7cfe8a3c0aae11a8ffcee05c0bddf08c6",
    "isrg_root_x2": "69729b8e15a86efc177a57afb7171dfc64add28c2fca8cf1507e34453ccb1470",
}

source = Path(__file__).resolve().parent / "certs"
output = Path(sys.argv[1]).resolve() if len(sys.argv) == 2 else source.parent / "build"
output.mkdir(parents=True, exist_ok=True)
for name, expected in ROOTS.items():
    pem = (source / f"{name}.pem").read_bytes()
    digest = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem.decode("ascii"))).hexdigest()
    if digest != expected:
        raise SystemExit(f"{name} fingerprint changed: review before building")
    data = ",".join(str(byte) for byte in pem)
    (output / f"{name}.h").write_text(
        f"/* Generated from reviewed {name}.pem; SHA-256 DER {expected}. */\n"
        f"static const unsigned char {name}[] = {{{data}}};\n", encoding="ascii"
    )
