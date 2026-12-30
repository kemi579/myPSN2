# Restored native boilerplate build inputs

The public `freedom-network` snapshot contains `client-native/tools/build.sh`,
`tools/rebuild-libc.sh`, `Makefile`, and `tooling/native/libc_builder.cpp`, but
omits these three files even though those scripts require them:

- `tooling/native/app-symbols.map`
- `tooling/native/runtime/api-surface.txt`
- `tooling/native/runtime/imports.txt`

They are restored here from the public GPL-3.0-or-later boilerplate at
`https://github.com/drakmor/ps5-native-app-boilerplate`, commit
`470695e0c557f99ff2df0e36e4df713c5e636526`.

That source is a match for the Freedom snapshot: its `tools/build.sh`,
`tools/rebuild-libc.sh`, `Makefile`, and `tooling/native/libc_builder.cpp` are
byte-identical to the corresponding Freedom files. The restored files are
copied only into the ignored `build/client-native/` staging tree by
`tools/console/stage-title.sh`; the vendored snapshot is not modified.

SHA-256 of the restored files:

```text
470ce72a27a7be8e35dd7a25b485faa733d61570bdaf24d3c75bb4e3e3c63cf7  app-symbols.map
d9a81aec01f077817c35f3225f8325126bd63fd077a57734454a1868f6b25052  runtime/api-surface.txt
ef8f04e17c355495ee8120ef28b1648f7d4380eb5b9baeb7ab50034ffacfe8ea  runtime/imports.txt
```

The staging script also redirects the upstream zlib download from `zlib.net` to
madler's official GitHub release archive for zlib 1.3.2. The expected SHA-256
remains `bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16`;
each download attempt is checked before it is accepted. This changes only the
ignored staging copy, not `vendor/`.

License: GPL-3.0-or-later, like the corresponding boilerplate sources. See the
upstream `LICENSE` and `NOTICE.md` for the component notices. zlib is distributed
under its own zlib license.
