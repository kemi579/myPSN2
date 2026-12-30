#!/usr/bin/env python3
"""Brand a staged myPSN2 console tree (native title and/or resident payload).

The upstream snapshot hard-codes the placeholder console hostname
`server.example.invalid`, the sample title identity `PPSA93939`, and the example
voice/save endpoint `192.0.2.100`. myPSN2 never edits `vendor/` in place: the
staging script copies the component into the ignored `build/` directory and this
tool rewrites the copy.

Identity changes are coordinated: the title ID appears in `sce_sys/param.json`,
in the ELF's sandbox mount path, and in its native-title registration helper, so
changing one without the others breaks the account hand-off.

Length constraints are enforced rather than discovered at compile time:
  * `patch_module_string` refuses a replacement longer than the original slot,
    so `https://<host>/%s/%s` must stay within 39 bytes (<= 26-character host).
  * the Push2 replacement must fit its 56-byte source slot.
  * the Hermes patch is kept only for its original 22-byte host slot; for any
    other host length the staged build disables that patch instead of corrupting
    the URL object in console memory.

SPDX-License-Identifier: GPL-3.0-or-later
"""
from pathlib import Path
import argparse
import json
import re
import sys

UPSTREAM_HOST = "server.example.invalid"
UPSTREAM_IP = "192.0.2.100"
UPSTREAM_TITLE_ID = "PPSA93939"

HOST_RE = re.compile(r"^[a-z0-9]([a-z0-9-]*[a-z0-9])?"
                     r"(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$")
IP_RE = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")
TITLE_ID_RE = re.compile(r"^PPSA\d{5}$")
CONTENT_ID_RE = re.compile(r"^[A-Z]{2}\d{4}-PPSA\d{5}_00-[A-Z0-9]{16}$")
VERSION_RE = re.compile(r"^\d{2}\.\d{3}\.\d{3}$")

# patch_module_string(log, pid, module, symbol, old, new) refuses new > old.
MODULE_STRING_LIMITS = [
    ("https://ps5.%s.playstation.net/api/%s", "https://{host}/%s/%s"),
    ("asm.%s.community.playstation.net", "{host}"),
]
PUSH2_SLOT_SIZE = 56
HERMES_URL_SIZE = 46


def fail(message):
    raise SystemExit(f"brand.py: {message}")


def check_host(host):
    if not HOST_RE.match(host):
        fail(f"host {host!r} must be a bare DNS name (lowercase letters, digits, dots, hyphens)")
    if not 3 <= len(host) <= 26:
        fail(f"host {host!r} is {len(host)} characters; the resident payload supports 3..26 "
             "(patch_module_string cannot grow a string in place)")
    for original, template in MODULE_STRING_LIMITS:
        replacement = template.format(host=host)
        if len(replacement) > len(original):
            fail(f"{replacement!r} is longer than the {len(original)}-byte slot it replaces")
    push2 = f"https://{host}/"
    if len(push2) + 1 > PUSH2_SLOT_SIZE:
        fail(f"Push2 replacement {push2!r} does not fit its {PUSH2_SLOT_SIZE}-byte slot")
    if len(host) > HERMES_URL_SIZE:
        fail(f"host {host!r} does not fit the {HERMES_URL_SIZE}-byte Hermes profile URL")
    return host


def check_ip(ip):
    match = IP_RE.match(ip)
    if not match or any(int(part) > 255 for part in match.groups()):
        fail(f"--host-ip {ip!r} must be a dotted-quad IPv4 address")
    return ip


def check_title_id(title_id):
    if not TITLE_ID_RE.match(title_id):
        fail(f"--title-id {title_id!r} must look like PPSA12345")
    return title_id


def replace_in(path, substitutions):
    text = original = path.read_text()
    for old, new in substitutions:
        text = text.replace(old, new)
    if text != original:
        path.write_text(text)
        return True
    return False


def brand_title(root, args):
    param_path = root / "sce_sys" / "param.json"
    if not param_path.is_file():
        fail(f"{param_path} not found; --root must point at a staged client-native copy")
    param = json.loads(param_path.read_text())
    title_id = args.title_id
    organization = args.organization
    if not re.fullmatch(r"[A-Z0-9]{16}", organization):
        fail(f"--organization {organization!r} must be exactly 16 characters of A-Z and 0-9")
    content_id = f"UP9000-{title_id}_00-{organization}"
    if not CONTENT_ID_RE.match(content_id) or title_id not in content_id:
        fail(f"derived contentId {content_id!r} is not valid")
    if not VERSION_RE.match(args.content_version):
        fail(f"--content-version {args.content_version!r} must use NN.NNN.NNN")

    param["titleId"] = title_id
    param["conceptId"] = title_id[-5:]
    param["contentId"] = content_id
    param["contentVersion"] = args.content_version
    localized = param.setdefault("localizedParameters", {})
    language = localized.get("defaultLanguage", "en-US")
    localized.setdefault(language, {})["titleName"] = args.title_name
    param_path.write_text(json.dumps(param, indent=2, ensure_ascii=False) + "\n")

    changed = []
    origin = root / "src" / "push_relay_http.h"
    if replace_in(origin, [(f"https://{UPSTREAM_HOST}", f"https://{args.host}")]):
        changed.append(str(origin.relative_to(root)))
    experimental_origin = root / "experimental_push_relay_http.h"
    if experimental_origin.is_file() and replace_in(
            experimental_origin, [(f"https://{UPSTREAM_HOST}", f"https://{args.host}")]):
        changed.append(str(experimental_origin.relative_to(root)))

    # Rebrand only user-visible strings. Protocol identifiers and the
    # /download0/freedom handoff path stay intact because the resident payload
    # and the native title must continue to understand one another.
    visible_strings = {
        "src/main.cpp": [
            ("FREEDOM ONLINE ID", "MYPSN2 ONLINE ID"),
            ("FREEDOM SIGN IN", "MYPSN2 SIGN IN"),
            ("Freedom Network title opened", "myPSN2 Sign In title opened"),
        ],
        "src/native_auth.c": [
            ("LINKED - RUN FREEDOM TO ACTIVATE", "LINKED - RUN MYPSN2 TO ACTIVATE"),
        ],
        "src/demo_renderer.cpp": [
            ("[FreedomNative]", "[myPSN2Native]"),
            ("Freedom:", "myPSN2:"),
        ],
    }
    for relative, substitutions in visible_strings.items():
        target = root / relative
        if target.is_file() and replace_in(target, substitutions):
            changed.append(relative)

    stage = root / "tools" / "stage_console.py"
    if stage.is_file() and replace_in(stage, [(f'TITLE = "{UPSTREAM_TITLE_ID}"',
                                              f'TITLE = "{title_id}"')]):
        changed.append(str(stage.relative_to(root)))
    print(f"[title] titleId={title_id} contentId={content_id} "
          f"contentVersion={args.content_version} titleName={args.title_name!r}")
    print(f"[title] host={args.host}")
    for name in changed:
        print(f"[title] rewrote {name}")


def brand_elf(root, args):
    if not (root / "freedom.c").is_file():
        fail(f"{root / 'freedom.c'} not found; --root must point at a staged client-elf copy")
    host, ip, title_id = args.host, args.host_ip, args.title_id
    text_files = sorted(p for p in root.rglob("*")
                        if p.is_file() and p.suffix in {".c", ".h", ".sh", ".py", ".S"}
                        and p.name != "auth_dat.private.h")
    changed = []
    for path in text_files:
        substitutions = [(UPSTREAM_HOST, host)]
        if path.name in {"freedom_voice_wss.c", "freedom_save_native.c"}:
            substitutions.append((UPSTREAM_IP, ip))
        if path.name in {"freedom_community.c", "freedom_native_register.c"}:
            substitutions.append((UPSTREAM_TITLE_ID, title_id))
        if replace_in(path, substitutions):
            changed.append(str(path.relative_to(root)))

    # Push2 is already disabled by upstream's community build. Hermes is
    # different: it writes a host into a fixed-length URL object and therefore
    # supports only the original 22-byte hostname. Keep its compile-time guard
    # intact and disable just that patch for every other hostname.
    hermes_patch = 1 if len(host) == 22 else 0
    if hermes_patch == 0:
        for script_name in ("build_community.sh", "build.sh"):
            script = root / script_name
            if script.is_file() and replace_in(
                    script, [("-DFREEDOM_HERMES_URL_PATCH=1",
                              "-DFREEDOM_HERMES_URL_PATCH=0")]):
                changed.append(str(script.relative_to(root)))

    print(f"[elf] host={host} endpoint={ip} titleId={title_id} "
          f"hermesPatch={hermes_patch}")
    for name in changed:
        print(f"[elf] rewrote {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", type=Path, required=True,
                        help="staged component directory (build/client-native or build/client-elf)")
    parser.add_argument("--host", required=True,
                        help="console-facing DNS name, e.g. psn.example.org")
    parser.add_argument("--host-ip", default=UPSTREAM_IP,
                        help="IPv4 the payload dials for voice/saves (default: keep 192.0.2.100)")
    parser.add_argument("--title-id", default=UPSTREAM_TITLE_ID,
                        help="PPSA12345 title ID shared by the title and the payload")
    parser.add_argument("--title-name", default="myPSN2 Sign In",
                        help="Shell-visible title name")
    parser.add_argument("--organization", default="MYPSN2NETWORK000",
                        help="16-character A-Z0-9 contentId suffix")
    parser.add_argument("--content-version", default="01.000.000")
    args = parser.parse_args()

    args.root = args.root.resolve()
    check_host(args.host)
    check_ip(args.host_ip)
    check_title_id(args.title_id)
    if not args.root.is_dir():
        fail(f"{args.root} is not a directory")

    if (args.root / "sce_sys" / "param.json").is_file():
        brand_title(args.root, args)
    elif (args.root / "freedom.c").is_file():
        brand_elf(args.root, args)
    else:
        fail(f"{args.root} looks like neither a staged client-native nor client-elf copy")
    return 0


if __name__ == "__main__":
    sys.exit(main())
