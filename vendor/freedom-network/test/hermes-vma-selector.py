"""Compile the actual Hermes VMA selector against live-map-shaped fixtures.

Run with `python3 test/hermes-vma-selector.py` on a host with `zig` in PATH.
The five positive rows came from the PS-Neighborhood ShellUI PID 88 map list.
"""

from pathlib import Path
import subprocess
import tempfile


root = Path(__file__).resolve().parents[1]
source = (root / "client-elf" / "freedom.c").read_text()
selector = source[
    source.index("enum {\n    HERMES_PROFILE_FAST") : source.index("static bool hermes_profile_match")
]

shim = r"""
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define KVME_PROT_READ 1
#define KVME_PROT_WRITE 2
#define KVME_PROT_EXEC 4
struct kinfo_vmentry {
    int kve_structsize;
    uint64_t kve_start, kve_end, kve_offset;
    int kve_protection;
    char kve_path[1024];
};
"""

main = r"""
int main(void) {
    const uint64_t starts[] = {
        0x263818000ULL, 0x26C818000ULL, 0x275818000ULL,
        0x2A4818000ULL, 0x2D3C18000ULL
    };
    const uint64_t ends[] = {
        0x263C00000ULL, 0x26CC14000ULL, 0x275C00000ULL,
        0x2A4C00000ULL, 0x2D4000000ULL
    };
    struct kinfo_vmentry v = {0};
    v.kve_structsize = sizeof(v);
    v.kve_offset = 0x1018000ULL;
    v.kve_protection = KVME_PROT_READ | KVME_PROT_WRITE;
    int selected = 0;
    for (size_t i = 0; i < 5; ++i) {
        v.kve_start = starts[i]; v.kve_end = ends[i];
        if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST)) selected++;
    }
    if (selected != 5) return 1;
    v.kve_start = starts[0]; v.kve_end = ends[0];
    strcpy(v.kve_path, "generic_heap");
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 2;
    v.kve_path[0] = 0;
    v.kve_offset++;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 3;
    v.kve_offset--;
    v.kve_protection |= KVME_PROT_EXEC;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST)) return 4;
    v.kve_protection = KVME_PROT_READ | KVME_PROT_WRITE;
    v.kve_start = 0x100000000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST)) return 5;
    v.kve_start = starts[0]; v.kve_end = v.kve_start + 0x900000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST)) return 6;
    v.kve_end = ends[0];
    v.kve_structsize = offsetof(struct kinfo_vmentry, kve_path);
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST)) return 7;

    v.kve_structsize = sizeof(v);
    v.kve_start = 0x251018000ULL; v.kve_end = 0x251414000ULL;
    v.kve_offset = 0x818000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST) ||
        !hermes_profile_heap_vma(&v, HERMES_PROFILE_EXTENDED)) return 8;
    v.kve_start = 0x2CA018000ULL; v.kve_end = 0x2CA400000ULL;
    v.kve_offset = 0x18000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FAST) ||
        !hermes_profile_heap_vma(&v, HERMES_PROFILE_EXTENDED)) return 9;
    v.kve_offset = 0x418000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_EXTENDED) ||
        !hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 10;
    strcpy(v.kve_path, "SceJemallocDefault");
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 11;
    v.kve_path[0] = 0;
    v.kve_start = 0x201000000ULL; v.kve_end = 0x201200000ULL;
    v.kve_offset = 0x400000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 12;
    v.kve_start = 0x201400000ULL; v.kve_end = 0x201800000ULL;
    v.kve_offset = 0x800000ULL;
    if (hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 13;
    v.kve_start = 0x262C00000ULL; v.kve_end = 0x262C14000ULL;
    v.kve_offset = 0x400000ULL;
    if (!hermes_profile_heap_vma(&v, HERMES_PROFILE_FULL)) return 14;
    puts("Hermes selector: fast, extended, and full rows accepted; two generic heaps and malformed rows rejected");
    return 0;
}
"""

with tempfile.TemporaryDirectory() as temp:
    cfile = Path(temp) / "selector.c"
    exe = Path(temp) / "selector"
    cfile.write_text(shim + selector + main)
    subprocess.run(
        ["zig", "cc", "-std=c11", "-Wall", "-Wextra", "-Werror", str(cfile), "-o", str(exe)],
        check=True,
    )
    subprocess.run([str(exe)], check=True)
