"""Stage the owned Freedom title on a development PS5; registration is separate."""
from ftplib import FTP, error_perm
from pathlib import Path
import argparse
import io

TITLE = "PPSA93939"
MARKER = b"Freedom Network native title v1\n"


def names(ftp: FTP, path: str) -> set[str]:
    return {item.rsplit("/", 1)[-1] for item in ftp.nlst(path)}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("host")
    parser.add_argument("--port", type=int, default=1337)
    parser.add_argument("--base", choices=("/user/app", "/data/homebrew"),
                        default="/user/app")
    args = parser.parse_args()
    source = Path(__file__).resolve().parents[1] / "dist" / TITLE
    root = f"{args.base}/{TITLE}"
    files = [p for p in source.rglob("*") if p.is_file()]
    assert {"eboot.bin", "sce_sys/param.json", "sce_sys/icon0.png", "sce_module/libc.prx"} <= {
        p.relative_to(source).as_posix() for p in files
    }
    with FTP() as ftp:
        ftp.connect(args.host, args.port, timeout=15)
        ftp.login("anonymous", "codex")
        existing = TITLE in names(ftp, args.base)
        if existing:
            try:
                receipt = io.BytesIO()
                ftp.retrbinary(f"RETR {root}/.freedom-native-title", receipt.write)
            except error_perm as exc:
                raise SystemExit("Refusing existing title without Freedom ownership marker") from exc
            if receipt.getvalue() != MARKER:
                raise SystemExit("Refusing title with different ownership marker")
        else:
            ftp.mkd(root)
            ftp.storbinary(f"STOR {root}/.freedom-native-title", io.BytesIO(MARKER))
        for directory in ("sce_sys", "sce_module"):
            if directory not in names(ftp, root):
                ftp.mkd(f"{root}/{directory}")
        for path in sorted(files, key=lambda p: p.relative_to(source).as_posix() == "sce_sys/param.json"):
            relative = path.relative_to(source).as_posix()
            if relative.startswith("assets/"):
                if "assets" not in names(ftp, root):
                    ftp.mkd(f"{root}/assets")
            target = f"{root}/{relative}"
            temporary = target + ".upload"
            with path.open("rb") as stream:
                ftp.storbinary(f"STOR {temporary}", stream)
            ftp.rename(temporary, target)
            print(relative, path.stat().st_size)
        # The previous uncompressed artwork was 32 MiB. Remove only these two
        # known Freedom files after both replacements have been staged.
        if {"login.tiled.deflate", "register.tiled.deflate"} <= names(ftp, f"{root}/assets"):
            for legacy in ("login.tiled", "register.tiled"):
                if legacy in names(ftp, f"{root}/assets"):
                    ftp.delete(f"{root}/assets/{legacy}")
                    print("removed", f"assets/{legacy}")
        ftp.quit()


if __name__ == "__main__":
    main()
