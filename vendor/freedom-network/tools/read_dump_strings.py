"""Read NUL-terminated strings at virtual addresses from a PS Neighborhood dump."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("addresses", nargs="+", type=lambda value: int(value, 0))
    args = parser.parse_args()
    manifest = json.loads((args.bundle / "manifest.json").read_text())
    for address in args.addresses:
        for segment in manifest["segments"]:
            start = int(segment["start"], 16)
            end = int(segment["end"], 16)
            if start <= address < end:
                with (args.bundle / segment["file"]).open("rb") as file:
                    file.seek(address - start)
                    raw = file.read(256).split(b"\0", 1)[0]
                print(hex(address), ascii(raw.decode("utf-8", "replace")))
                break
        else:
            print(hex(address), "<outside dump>")


if __name__ == "__main__":
    main()
