// SPDX-License-Identifier: GPL-3.0-or-later
// Freedom Network — PS5 Resident Client ELF (M1: Firmware-Agnostic NP Redirect + Full VSH Signed-In State)
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <unistd.h>
#include <sys/file.h>
#include "freedom_local_user.h"
#include "freedom_fw.h" /* myPSN2: shared firmware gate (MYPSN2-PATCHES.md) */
#ifndef FREEDOM_VOICE_PRESENCE
#define FREEDOM_VOICE_PRESENCE 0
#endif
#if FREEDOM_VOICE_PRESENCE
#include "freedom_voice_presence.h"
#endif

#ifndef FREEDOM_TLS_VERIFY_BYPASS
#define FREEDOM_TLS_VERIFY_BYPASS 0
#endif
#ifndef FREEDOM_TLS_PROBE_ONLY
#define FREEDOM_TLS_PROBE_ONLY 0
#endif
#ifndef FREEDOM_TLS_CTX_MODE
#define FREEDOM_TLS_CTX_MODE 0 /* 0=probe/legacy, 1=ctx-reset, 2=ctx-restore */
#endif
#ifndef FREEDOM_HERMES_URL_PATCH
#define FREEDOM_HERMES_URL_PATCH 0
#endif
#ifndef FREEDOM_PUSH2_URL_PATCH
#define FREEDOM_PUSH2_URL_PATCH 0
#endif
#ifndef FREEDOM_PUSH2_ELIGIBILITY_PATCH
#define FREEDOM_PUSH2_ELIGIBILITY_PATCH 0
#endif
#if FREEDOM_HERMES_URL_PATCH != 0 && FREEDOM_HERMES_URL_PATCH != 1
#error "FREEDOM_HERMES_URL_PATCH must be 0 or 1"
#endif
#if FREEDOM_PUSH2_URL_PATCH != 0 && FREEDOM_PUSH2_URL_PATCH != 1
#error "FREEDOM_PUSH2_URL_PATCH must be 0 or 1"
#endif
#if FREEDOM_PUSH2_ELIGIBILITY_PATCH != 0 && FREEDOM_PUSH2_ELIGIBILITY_PATCH != 1
#error "FREEDOM_PUSH2_ELIGIBILITY_PATCH must be 0 or 1"
#endif
#if FREEDOM_PUSH2_ELIGIBILITY_PATCH
#error "Push2 eligibility bypass is disabled after the 2026-12-17 console crash"
#endif
#if FREEDOM_TLS_CTX_MODE < 0 || FREEDOM_TLS_CTX_MODE > 2
#error "FREEDOM_TLS_CTX_MODE must be 0, 1, or 2"
#endif
#if FREEDOM_TLS_CTX_MODE && FREEDOM_TLS_VERIFY_BYPASS
#error "The context-reset test must not mix with the old return-only stub"
#endif
#if FREEDOM_TLS_PROBE_ONLY && (FREEDOM_TLS_VERIFY_BYPASS || FREEDOM_TLS_CTX_MODE)
#error "TLS probe-only builds must not enable a verifier write"
#endif
#if FREEDOM_TLS_PROBE_ONLY && FREEDOM_HERMES_URL_PATCH
#error "Probe-only builds must not enable a Hermes URL write"
#endif
#if FREEDOM_TLS_PROBE_ONLY && FREEDOM_PUSH2_URL_PATCH
#error "Probe-only builds must not enable a Push2 URL write"
#endif
#if FREEDOM_TLS_PROBE_ONLY && FREEDOM_PUSH2_ELIGIBILITY_PATCH
#error "Probe-only builds must not enable a Push2 eligibility write"
#endif
#if FREEDOM_TLS_CTX_MODE == 1
#define FREEDOM_TLS_MODE_NAME "ctx-reset"
#elif FREEDOM_TLS_CTX_MODE == 2
#define FREEDOM_TLS_MODE_NAME "ctx-restore"
#elif FREEDOM_TLS_VERIFY_BYPASS
#define FREEDOM_TLS_MODE_NAME "return-only"
#else
#define FREEDOM_TLS_MODE_NAME "probe"
#endif
#if FREEDOM_HERMES_URL_PATCH
#define FREEDOM_CLIENT_VERSION "v0.5.13-hermes-tiered-vma"
#else
#define FREEDOM_CLIENT_VERSION "v0.5.7-native-token-test"
#endif

/* Native PS5 toast notification struct */
#ifndef FREEDOM_NOTIFICATION_DEFINED
#define FREEDOM_NOTIFICATION_DEFINED
typedef struct {
    int32_t  type;
    int32_t  req_id;
    int32_t  priority;
    int32_t  msg_id;
    int32_t  target_id;
    int32_t  user_id;
    int32_t  unk1;
    int32_t  unk2;
    int32_t  app_id;
    int32_t  error_num;
    int32_t  unk3;
    uint8_t  use_icon_image_uri;
    char     message[1024];
    char     icon_uri[1024];
    uint8_t  unk4[1024];
} SceNotificationRequest;

extern int sceKernelSendNotificationRequest(int device, SceNotificationRequest *req, size_t size, int blocking);
#endif

static void ps5_notify(const char *msg) {
    SceNotificationRequest req;
    memset(&req, 0, sizeof(req));
    req.type = 0;
    req.target_id = -1;
    req.use_icon_image_uri = 0;
    snprintf(req.message, sizeof(req.message), "%s", msg);
    sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
}

static int rd_chunk(pid_t pid, uint64_t addr, void *buf, size_t len) {
    if (mdbg_copyout(pid, (intptr_t)addr, buf, len) == 0) return 1;
    uint8_t *d = (uint8_t *)buf;
    while (len) {
        size_t page_rem = 0x4000U - (size_t)(addr & 0x3FFFU);
        size_t n = len < page_rem ? len : page_rem;
        if (kernel_proc_copyout(pid, (intptr_t)addr, d, n) != 0) return 0;
        d += n; addr += n; len -= n;
    }
    return 1;
}

static int wr_chunk(pid_t pid, uint64_t addr, const void *buf, size_t len) {
    if (mdbg_copyin(pid, buf, (intptr_t)addr, len) == 0) return 1;
    const uint8_t *s = (const uint8_t *)buf;
    while (len) {
        size_t page_rem = 0x4000U - (size_t)(addr & 0x3FFFU);
        size_t n = len < page_rem ? len : page_rem;
        if (kernel_proc_copyin(pid, s, (intptr_t)addr, n) != 0) return 0;
        s += n; addr += n; len -= n;
    }
    return 1;
}

static bool patch_bytes(FILE *log, pid_t pid, uint64_t addr, const uint8_t *data, size_t len, int restore_prot) {
    uint64_t page = addr & ~0x3FFFULL;
    uint64_t end_page = (addr + len - 1ULL) & ~0x3FFFULL;
    size_t span = (size_t)(end_page - page) + 0x4000U;
    int prot_rc = kernel_set_vmem_protection(pid, (intptr_t)page, span, PROT_READ | PROT_WRITE | PROT_EXEC);
    if (prot_rc != 0) {
        fprintf(log, "  [ERR] set_vmem_protection(RWX) failed at 0x%llx (rc=%d)\n",
                (unsigned long long)page, prot_rc);
        return false;
    }
    int ok = wr_chunk(pid, addr, data, len);
    kernel_set_vmem_protection(pid, (intptr_t)page, span, restore_prot);
    if (!ok) {
        fprintf(log, "  [ERR] wr_chunk failed at 0x%llx (len=%zu)\n",
                (unsigned long long)addr, len);
        return false;
    }
    return true;
}

static pid_t find_pid_by_name(const char *target) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return -1;
    len += len / 4;
    uint8_t *buf = (uint8_t *)malloc(len);
    if (!buf) return -1;
    pid_t found = -1;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off + sizeof(struct kinfo_proc) <= len) {
            struct kinfo_proc *kp = (struct kinfo_proc *)(buf + off);
            if (kp->ki_structsize <= 0) break;
            if (strcmp(kp->ki_comm, target) == 0) {
                found = kp->ki_pid;
                break;
            }
            off += (size_t)kp->ki_structsize;
        }
    }
    free(buf);
    return found;
}

static int kvme_to_mmap_prot(int kvme_prot) {
    int p = 0;
    if (kvme_prot & KVME_PROT_READ)  p |= PROT_READ;
    if (kvme_prot & KVME_PROT_WRITE) p |= PROT_WRITE;
    if (kvme_prot & KVME_PROT_EXEC)  p |= PROT_EXEC;
    return p ? p : PROT_READ;
}

/* Locate a module's VMAs via a known exported symbol and replace exact C string in-place */
static int patch_module_string(FILE *log, pid_t pid, const char *mod_name, const char *anchor_sym,
                               const char *old_str, const char *new_str) {
    size_t old_len = strlen(old_str);
    size_t new_len = strlen(new_str);
    if (new_len > old_len) return 0;

    uint32_t h = 0;
    if (kernel_dynlib_handle(pid, mod_name, &h) != 0) return 0;
    intptr_t sym = kernel_dynlib_dlsym(pid, h, anchor_sym);
    if (sym <= 0) return 0;
    uint64_t sym_va = (uint64_t)sym;

    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *buf = (uint8_t *)malloc(len);
    if (!buf) return 0;

    int patched = 0;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        uint64_t mod_start = 0, mod_end = 0;
        size_t off = 0;
        while (off < len) {
            struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(buf + off);
            if (kve->kve_structsize <= 0) break;
            if (sym_va >= (uint64_t)kve->kve_start && sym_va < (uint64_t)kve->kve_end) {
                mod_start = (uint64_t)kve->kve_start;
                mod_end = (uint64_t)kve->kve_end;
                break;
            }
            off += (size_t)kve->kve_structsize;
        }
        if (mod_start != 0) {
            off = 0;
            while (off < len) {
                struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(buf + off);
                if (kve->kve_structsize <= 0) break;
                uint64_t vs = (uint64_t)kve->kve_start;
                uint64_t ve = (uint64_t)kve->kve_end;
                if (vs >= mod_start && vs <= mod_end + 0x400000ULL && (kve->kve_protection & KVME_PROT_READ)) {
                    size_t seg_sz = (size_t)(ve - vs);
                    if (seg_sz > 0 && seg_sz <= 0x400000) {
                        uint8_t *seg = (uint8_t *)malloc(seg_sz);
                        if (seg) {
                            if (rd_chunk(pid, vs, seg, seg_sz)) {
                                int restore_prot = kvme_to_mmap_prot(kve->kve_protection);
                                for (size_t i = 0; i + old_len + 1 <= seg_sz; i++) {
                                    if (memcmp(seg + i, old_str, old_len + 1) == 0) {
                                        uint64_t target = vs + i;
                                        uint8_t rep[128];
                                        memset(rep, 0, old_len + 1);
                                        memcpy(rep, new_str, new_len);
                                        if (patch_bytes(log, pid, target, rep, old_len + 1, restore_prot)) {
                                            patched++;
                                            fprintf(log, "  [STR] %s @ 0x%llx -> \"%s\"\n",
                                                    mod_name, (unsigned long long)target, new_str);
                                        }
                                    }
                                }
                            }
                            free(seg);
                        }
                    }
                }
                off += (size_t)kve->kve_structsize;
            }
        }
    }
    free(buf);
    return patched;
}

/* Helper stub emitters */
static int patch_ret0(FILE *log, pid_t pid, uint32_t h, const char *sym) {
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    static const uint8_t stub[] = { 0x31, 0xC0, 0xC3 }; /* xor eax, eax; ret */
    if (patch_bytes(log, pid, (uint64_t)fn, stub, sizeof(stub), PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> 0\n", sym, (unsigned long long)fn);
        return 1;
    }
    return 0;
}

static int patch_arg2_u32(FILE *log, pid_t pid, uint32_t h, const char *sym, uint32_t val) {
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    uint8_t stub[16];
    size_t p = 0;
    stub[p++] = 0x48; stub[p++] = 0x85; stub[p++] = 0xF6; /* test rsi, rsi */
    stub[p++] = 0x74; stub[p++] = 0x06;                   /* jz +6 */
    stub[p++] = 0xC7; stub[p++] = 0x06;                   /* mov dword ptr [rsi], val */
    memcpy(stub + p, &val, 4); p += 4;
    stub[p++] = 0x31; stub[p++] = 0xC0;                   /* xor eax, eax */
    stub[p++] = 0xC3;                                     /* ret */
    if (patch_bytes(log, pid, (uint64_t)fn, stub, p, PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> %u\n", sym, (unsigned long long)fn, val);
        return 1;
    }
    return 0;
}

static int patch_arg2_u8(FILE *log, pid_t pid, uint32_t h, const char *sym, uint8_t val) {
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    uint8_t stub[12] = {
        0x48, 0x85, 0xF6,       /* test rsi, rsi */
        0x74, 0x03,             /* jz +3 */
        0xC6, 0x06, val,        /* mov byte ptr [rsi], val */
        0x31, 0xC0,             /* xor eax, eax */
        0xC3                    /* ret */
    };
    if (patch_bytes(log, pid, (uint64_t)fn, stub, 11, PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> %u\n", sym, (unsigned long long)fn, (unsigned)val);
        return 1;
    }
    return 0;
}

static int patch_arg2_u64(FILE *log, pid_t pid, uint32_t h, const char *sym, uint64_t val) {
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    uint8_t stub[24];
    size_t p = 0;
    stub[p++] = 0x48; stub[p++] = 0x85; stub[p++] = 0xF6; /* test rsi, rsi */
    stub[p++] = 0x74; stub[p++] = 0x0D;                   /* jz +13 */
    stub[p++] = 0x48; stub[p++] = 0xB8;                   /* movabs rax, val */
    memcpy(stub + p, &val, 8); p += 8;
    stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x06; /* mov [rsi], rax */
    stub[p++] = 0x31; stub[p++] = 0xC0;                   /* xor eax, eax */
    stub[p++] = 0xC3;                                     /* ret */
    if (patch_bytes(log, pid, (uint64_t)fn, stub, p, PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> %llu\n", sym, (unsigned long long)fn, (unsigned long long)val);
        return 1;
    }
    return 0;
}

static int patch_arg2_oid20(FILE *log, pid_t pid, uint32_t h, const char *sym, const char *online_id) {
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    uint8_t oid20[20];
    memset(oid20, 0, sizeof(oid20));
    strncpy((char *)oid20, online_id, 16);
    uint64_t q0 = 0, q1 = 0;
    uint32_t d2 = 0;
    memcpy(&q0, oid20 + 0, 8);
    memcpy(&q1, oid20 + 8, 8);
    memcpy(&d2, oid20 + 16, 4);

    uint8_t stub[48];
    size_t p = 0;
    stub[p++] = 0x48; stub[p++] = 0x85; stub[p++] = 0xF6; /* test rsi, rsi */
    stub[p++] = 0x74; stub[p++] = 0x22;                   /* jz +34 */
    stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q0, 8); p += 8;
    stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x06; /* mov [rsi], rax */
    stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q1, 8); p += 8;
    stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x46; stub[p++] = 0x08; /* mov [rsi+8], rax */
    stub[p++] = 0xC7; stub[p++] = 0x46; stub[p++] = 0x10; memcpy(stub + p, &d2, 4); p += 4;
    stub[p++] = 0x31; stub[p++] = 0xC0;                   /* xor eax, eax */
    stub[p++] = 0xC3;                                     /* ret */
    if (patch_bytes(log, pid, (uint64_t)fn, stub, p, PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> \"%s\"\n", sym, (unsigned long long)fn, online_id);
        return 1;
    }
    return 0;
}

/* Write a <=15-char null-terminated token string into arg_idx (3=rdx, 4=rcx, 5=r8), return 0 */
static int patch_token_str(FILE *log, pid_t pid, uint32_t h, const char *sym, int arg_idx, const char *tok) {
    size_t tok_len = strlen(tok);
    if (tok_len == 0 || tok_len > 15) return 0;
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    uint8_t b16[16];
    memset(b16, 0, sizeof(b16));
    strncpy((char *)b16, tok, 15);
    uint64_t q0 = 0, q1 = 0;
    memcpy(&q0, b16 + 0, 8);
    memcpy(&q1, b16 + 8, 8);

    uint8_t stub[40];
    size_t p = 0;
    if (arg_idx == 3) { /* rdx */
        stub[p++] = 0x48; stub[p++] = 0x85; stub[p++] = 0xD2; /* test rdx, rdx */
        stub[p++] = 0x74; stub[p++] = 0x1B;                   /* jz +27 */
        stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q0, 8); p += 8;
        stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x02; /* mov [rdx], rax */
        stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q1, 8); p += 8;
        stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x42; stub[p++] = 0x08; /* mov [rdx+8], rax */
    } else if (arg_idx == 4) { /* rcx */
        stub[p++] = 0x48; stub[p++] = 0x85; stub[p++] = 0xC9; /* test rcx, rcx */
        stub[p++] = 0x74; stub[p++] = 0x1B;                   /* jz +27 */
        stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q0, 8); p += 8;
        stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x01; /* mov [rcx], rax */
        stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q1, 8); p += 8;
        stub[p++] = 0x48; stub[p++] = 0x89; stub[p++] = 0x41; stub[p++] = 0x08; /* mov [rcx+8], rax */
    } else if (arg_idx == 5) { /* r8 */
        stub[p++] = 0x4D; stub[p++] = 0x85; stub[p++] = 0xC0; /* test r8, r8 */
        stub[p++] = 0x74; stub[p++] = 0x1B;                   /* jz +27 */
        stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q0, 8); p += 8;
        stub[p++] = 0x49; stub[p++] = 0x89; stub[p++] = 0x00; /* mov [r8], rax */
        stub[p++] = 0x48; stub[p++] = 0xB8; memcpy(stub + p, &q1, 8); p += 8;
        stub[p++] = 0x49; stub[p++] = 0x89; stub[p++] = 0x40; stub[p++] = 0x08; /* mov [r8+8], rax */
    } else {
        return 0;
    }
    stub[p++] = 0x31; stub[p++] = 0xC0; /* xor eax, eax */
    stub[p++] = 0xC3;                   /* ret */
    if (patch_bytes(log, pid, (uint64_t)fn, stub, p, PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> token set (%zu chars)\n",
                sym, (unsigned long long)fn, tok_len);
        return 1;
    }
    return 0;
}

static int patch_arg3_u32(FILE *log, pid_t pid, uint32_t h, const char *sym, uint32_t val) {
    intptr_t fn = kernel_dynlib_dlsym(pid, h, sym);
    if (fn <= 0) return 0;
    uint8_t stub[16];
    size_t p = 0;
    stub[p++] = 0x48; stub[p++] = 0x85; stub[p++] = 0xD2; /* test rdx, rdx */
    stub[p++] = 0x74; stub[p++] = 0x06;                   /* jz +6 */
    stub[p++] = 0xC7; stub[p++] = 0x02;                   /* mov dword ptr [rdx], val */
    memcpy(stub + p, &val, 4); p += 4;
    stub[p++] = 0x31; stub[p++] = 0xC0;                   /* xor eax, eax */
    stub[p++] = 0xC3;                                     /* ret */
    if (patch_bytes(log, pid, (uint64_t)fn, stub, p, PROT_READ | PROT_EXEC)) {
        fprintf(log, "  [NP] %s @ 0x%llx -> %u\n", sym, (unsigned long long)fn, val);
        return 1;
    }
    return 0;
}

/* ---- v0.4: generic Sony-hostname sweeper ----
 * Rewrites every *.playstation.com / *.playstation.net /
 * *.sonyentertainmentnetwork.com hostname found in readable memory to the
 * configured server host (shorter, so it fits in place).  Handles bare
 * NUL-terminated hostnames and "https://host/..." URL strings.  Skips
 * strings containing '%' (format templates patched specifically elsewhere).
 *
 * myPSN2 runtime server identity: these buffers start as the baked brand
 * defaults (brand.py rewrites the literals in the staged copy) and are
 * overridden by resident main() from account.cfg field 4 when the Sign In
 * title discovered a LAN server. See MYPSN2-PATCHES.md. */
char freedom_host_name[64] = "server.example.invalid";
char freedom_host_origin[96] = "https://server.example.invalid";
static char freedom_host_part[96] = "server.example.invalid";
static int freedom_host_http = 0;
static int freedom_host_overridden = 0;
static const char *SWEEP_TLDS[] = {
    ".playstation.com",
    ".playstation.net",
    ".sonyentertainmentnetwork.com",
};

static bool sweep_host_char(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
           c == '.' || c == '-' || c == '_' || c == '%';
}

static bool sweep_rest_char(char c) {
    return c && c != '"' && c != '\'' && c != ' ' && c != '\\' && (uint8_t)c >= 0x20 && (uint8_t)c < 0x7f;
}

/* Rewrite one hostname found at [host_start, host_end) inside a mapped page.
 * v0.4.3b: for writable heap/swap pages we write directly (no RWX flip —
 * flipping live heap pages of a running process is crash-prone) and verify
 * the original bytes are still there immediately before writing. */
static bool sweep_patch_at(FILE *log, pid_t pid, uint64_t vma_start, uint8_t *seg, size_t seg_sz,
                           size_t host_start, size_t host_end, int restore_prot, int *patched,
                           bool writable_heap) {
    size_t host_len = host_end - host_start;
    if (seg[host_start] == '.') return true; /* a bare domain suffix is not a hostname */

    /* prefix: "https://" or "http://" immediately before host? */
    size_t prefix_len = 0;
    if (host_start >= 8 && memcmp(seg + host_start - 8, "https://", 8) == 0) prefix_len = 8;
    else if (host_start >= 7 && memcmp(seg + host_start - 7, "http://", 7) == 0) prefix_len = 7;

    /* rest: everything after the TLD up to terminator/quote */
    size_t rest_start = host_end;
    size_t rest_end = rest_start;
    while (rest_end < seg_sz && sweep_rest_char((char)seg[rest_end])) rest_end++;
    /* A quote, space, or VMA/window boundary is not a string terminator.
     * Rewriting it would corrupt the surrounding data. */
    if (rest_end >= seg_sz || seg[rest_end] != '\0') return true;
    /* rest must be a path/port tail (starts with ':' or '/'), or empty */
    if (rest_end > rest_start && seg[rest_start] != ':' && seg[rest_start] != '/') return true;

    /* reject if host contains '%' (format template) */
    for (size_t k = host_start; k < host_end; k++)
        if (seg[k] == '%') return true;

    /* copy of the affected region for logging + rebuild */
    size_t region_len = prefix_len + host_len + (rest_end - rest_start);
    uint8_t *orig = (uint8_t *)malloc(region_len + 1);
    if (!orig) return false;
    memcpy(orig, seg + host_start - prefix_len, region_len);
    orig[region_len] = 0;
    if (memchr(orig, '%', region_len)) { free(orig); return true; }

    /* myPSN2: with a plain-HTTP LAN origin the scheme is rewritten as well
     * and the hostpart carries the port; the replacement must fit the
     * original region or this string is left alone (fail closed). */
    const char *repl_prefix = (const char *)seg + host_start - prefix_len;
    size_t repl_prefix_len = prefix_len;
    const char *repl_host = freedom_host_name;
    size_t repl_host_len = strlen(repl_host);
    if (prefix_len > 0 && freedom_host_http) {
        repl_prefix = "http://";
        repl_prefix_len = 7;
        repl_host = freedom_host_part;
        repl_host_len = strlen(repl_host);
    }
    if (!repl_host_len || repl_prefix_len + repl_host_len > prefix_len + host_len) {
        free(orig);
        return true;
    }
    uint8_t *repl = (uint8_t *)malloc(prefix_len + host_len + (rest_end - rest_start) + 2);
    if (!repl) { free(orig); return false; }
    size_t p = 0;
    memcpy(repl + p, repl_prefix, repl_prefix_len); p += repl_prefix_len;
    memcpy(repl + p, repl_host, repl_host_len);     p += repl_host_len;
    memcpy(repl + p, seg + rest_start, rest_end - rest_start);   p += rest_end - rest_start;
    size_t total = prefix_len + host_len + (rest_end - rest_start) + 1; /* incl. orig NUL */
    if (total > region_len + 1) total = region_len + 1;
    memset(repl + p, 0, total - p);

    uint64_t addr = vma_start + (host_start - prefix_len);
    bool ok;
    if (writable_heap) {
        /* verify the source bytes are unchanged before writing */
        uint8_t *check = (uint8_t *)malloc(region_len + 1);
        if (!check) { free(orig); free(repl); return false; }
        if (!rd_chunk(pid, addr, check, region_len + 1) ||
            memcmp(check, seg + host_start - prefix_len, region_len + 1) != 0) {
            free(check); free(orig); free(repl);
            return true; /* changed under us; skip this cycle */
        }
        free(check);
        ok = wr_chunk(pid, addr, repl, total);
        if (!ok)
            fprintf(log, "  [ERR] heap write failed at 0x%llx (len=%zu)\n",
                    (unsigned long long)addr, total);
    } else {
        ok = patch_bytes(log, pid, addr, repl, total, restore_prot);
    }
    if (ok) {
        (*patched)++;
        fprintf(log, "  [SWEEP] 0x%llx \"%s\" -> \"%s\"\n",
                (unsigned long long)addr, (char *)orig, (char *)repl);
    }
    free(orig);
    free(repl);
    return ok;
}

/* Sweep one readable VMA for Sony hostnames. Streams in 1 MiB windows. */
static int sweep_vma(FILE *log, pid_t pid, uint64_t vs, uint64_t ve, int restore_prot, int *patched,
                     bool writable_heap) {
    size_t sz = 0x100000;
    uint8_t *win = (uint8_t *)malloc(sz + 0x4000);
    if (!win) return 0;
    for (uint64_t base = vs; base < ve; base += sz - 0x1000) {
        uint64_t remain = ve - base;
        size_t want = remain < (sz + 0x1000) ? (size_t)remain : sz + 0x1000;
        if (!rd_chunk(pid, base, win, want)) break;
        for (size_t t = 0; t < sizeof(SWEEP_TLDS) / sizeof(SWEEP_TLDS[0]); t++) {
            const char *tld = SWEEP_TLDS[t];
            size_t tld_len = strlen(tld);
            for (size_t i = 0; i + tld_len < want; i++) {
                if (memcmp(win + i, tld, tld_len) != 0) continue;
                /* host start: walk left over hostname chars */
                size_t hs = i;
                while (hs > 0 && sweep_host_char((char)win[hs - 1])) hs--;
                size_t he = i + tld_len;
                /* avoid double-processing matches inside the overlap of a later window */
                if (base > vs && (i < 0x1000)) continue;
                if (!sweep_patch_at(log, pid, base, win, want, hs, he, restore_prot, patched, writable_heap)) { i += tld_len; continue; }
                i += tld_len;
            }
        }
        if (remain <= sz) break;
    }
    free(win);
    return 1;
}

/* Sweep every readable mapping of a process for Sony hostnames.
 * allow_heap: also sweep+write writable heap/swap VMAs (raw copyin, no RWX
 * flip). Boot sweep must keep this OFF — writing live heaps during boot
 * crashes the shell. */
static int sweep_process(FILE *log, pid_t pid, bool allow_heap) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *buf = (uint8_t *)malloc(len);
    if (!buf) return 0;
    int patched = 0;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off < len) {
            struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(buf + off);
            if (kve->kve_structsize <= 0) break;
            uint64_t vs = (uint64_t)kve->kve_start;
            uint64_t ve = (uint64_t)kve->kve_end;
            /* Sweep file-backed (vnode) mappings regardless of write bit
             * (relocated .data.rel.ro is writable), plus read-only anon
             * mappings. Skip big heaps (anonymous) to stay gentle. */
            /* v0.4.3: also sweep writable anonymous mappings (runtime heap
             * copies of party hosts), capped to stay gentle. Heap pages are
             * written raw (no RWX flip). */
            bool writable_heap = allow_heap &&
                                 (kve->kve_protection & KVME_PROT_WRITE) &&
                                 (kve->kve_type == KVME_TYPE_DEFAULT ||
                                  kve->kve_type == KVME_TYPE_SWAP);
            if ((kve->kve_protection & KVME_PROT_READ) &&
                (kve->kve_type == KVME_TYPE_VNODE ||
                 !(kve->kve_protection & KVME_PROT_WRITE) ||
                 writable_heap) &&
                ve > vs && (ve - vs) <= 0x6000000ULL) {
                sweep_vma(log, pid, vs, ve, kvme_to_mmap_prot(kve->kve_protection), &patched, writable_heap);
            }
            off += (size_t)kve->kve_structsize;
        }
    }
    free(buf);
    return patched;
}

#if FREEDOM_PUSH2_URL_PATCH
/* Firmware 13.60 ShellCore builds the Push2 discovery URL from this literal.
 * The generic hostname sweep intentionally skips '%' templates, so match the
 * entire string and its adjacent sentinel before changing this one location.
 * Return 1 for a new patch, 2 for an already patched slot, or 0 if absent. */
static int patch_shellcore_push2_url(FILE *log, pid_t pid) {
    static const char before[] =
        "https://alb001-pushcl.%s.communication.playstation.net/";
    static const char after[] = "https://server.example.invalid/";
    static const char next_string[] = "NUC283";
    enum { SLOT_SIZE = sizeof(before), GUARD_SIZE = sizeof(next_string), STEP = 0x100000 };
    _Static_assert(sizeof(before) == 56, "Push2 source slot changed");
    _Static_assert(sizeof(after) == 32, "Push2 replacement changed");
    uint8_t replacement[SLOT_SIZE];
    memset(replacement, 0, sizeof(replacement));
    memcpy(replacement, after, sizeof(after));

    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *maps = (uint8_t *)malloc(len);
    uint8_t *window = (uint8_t *)malloc(STEP + SLOT_SIZE + GUARD_SIZE);
    if (!maps || !window) { free(window); free(maps); return 0; }

    uint64_t old_addr = 0;
    int old_count = 0, new_count = 0;
    if (sysctl(mib, 4, maps, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off < len) {
            struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(maps + off);
            if (kve->kve_structsize <= 0) break;
            uint64_t start = (uint64_t)kve->kve_start;
            uint64_t end = (uint64_t)kve->kve_end;
            /* The observed ShellCore read-only executable data map has this
             * offset and is 0x690000 bytes on 13.60. No heap is eligible. */
            if (kve->kve_offset == 0x100164000ULL &&
                (kve->kve_protection & (KVME_PROT_READ | KVME_PROT_WRITE | KVME_PROT_EXEC)) == KVME_PROT_READ &&
                end > start && end - start >= 0x600000ULL && end - start <= 0x800000ULL) {
                for (uint64_t base = start; base < end; base += STEP) {
                    uint64_t remain = end - base;
                    size_t want = remain < STEP + SLOT_SIZE + GUARD_SIZE - 1
                        ? (size_t)remain : STEP + SLOT_SIZE + GUARD_SIZE - 1;
                    if (!rd_chunk(pid, base, window, want)) break;
                    for (size_t i = 0; i < STEP && i + SLOT_SIZE + GUARD_SIZE <= want; i++) {
                        if (memcmp(window + i + SLOT_SIZE, next_string, GUARD_SIZE) != 0) continue;
                        if (memcmp(window + i, before, SLOT_SIZE) == 0) {
                            old_addr = base + i;
                            old_count++;
                        } else if (memcmp(window + i, replacement, SLOT_SIZE) == 0) {
                            new_count++;
                        }
                    }
                }
            }
            off += (size_t)kve->kve_structsize;
        }
    }
    free(window);
    free(maps);
    if (old_count == 0 && new_count == 1) return 2;
    if (old_count != 1 || new_count != 0) {
        fprintf(log, "  [PUSH2] URL slot not unique (old=%d new=%d); skipped\n", old_count, new_count);
        return 0;
    }

    uint8_t check[SLOT_SIZE + GUARD_SIZE];
    if (!rd_chunk(pid, old_addr, check, sizeof(check)) ||
        memcmp(check, before, SLOT_SIZE) != 0 ||
        memcmp(check + SLOT_SIZE, next_string, GUARD_SIZE) != 0) {
        fprintf(log, "  [PUSH2] URL slot changed before write; skipped\n");
        return 0;
    }
    if (!patch_bytes(log, pid, old_addr, replacement, SLOT_SIZE, PROT_READ)) return 0;
    if (!rd_chunk(pid, old_addr, check, sizeof(check)) ||
        memcmp(check, replacement, SLOT_SIZE) != 0 ||
        memcmp(check + SLOT_SIZE, next_string, GUARD_SIZE) != 0) {
        fprintf(log, "  [PUSH2] URL readback failed at 0x%llx\n", (unsigned long long)old_addr);
        return 0;
    }
    fprintf(log, "  [PUSH2] discovery URL patched at 0x%llx\n", (unsigned long long)old_addr);
    return 1;
}
#endif

#if FREEDOM_PUSH2_ELIGIBILITY_PATCH
/* FW 13.60 ShellCore state-2 Push2 handler calls its internal NP manager with
 * mask 3 and rejects count == 0 before Core construction. The active Freedom
 * account can be in internal state 5 even though the exported token getters
 * return the bound per-console bearer. Change only the comparison immediate
 * from 0 to -1 for a diagnostic. This does not wake the state-2 event queue.
 * Return 1 for a new patch, 2 for an already patched instruction, 0 otherwise.
 * The caller must restore the single byte to 0 after the live test. */
static int patch_shellcore_push2_eligibility(FILE *log, pid_t pid) {
    static const uint8_t before[64] = {
        0xbf,0x03,0x00,0x00,0x00,0xc7,0x45,0xcc,0x00,0x00,0x00,0x00,0xe8,0xcf,0xe8,0xf6,
        0xff,0x85,0xc0,0x0f,0x88,0xb7,0x00,0x00,0x00,0x83,0x7d,0xcc,0x00,0x0f,0x84,0xad,
        0x00,0x00,0x00,0x8b,0x45,0xc8,0x83,0xf8,0x07,0x0f,0x84,0xba,0x00,0x00,0x00,0x83,
        0xf8,0x06,0x0f,0x85,0xb7,0x00,0x00,0x00,0x4c,0x89,0xf7,0xe8,0xf0,0xdf,0xff,0xff
    };
    enum { GATE_IMMEDIATE = 28, GATE_WINDOW_OFFSET = 0x113CE0 };
    _Static_assert(sizeof(before) == 64, "Push2 gate guard changed");
    uint8_t after[sizeof(before)];
    memcpy(after, before, sizeof(after));
    after[GATE_IMMEDIATE] = 0xff;

    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *maps = (uint8_t *)malloc(len);
    if (!maps) return 0;
    uint64_t candidate = 0;
    int count = 0;
    if (sysctl(mib, 4, maps, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off < len) {
            struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(maps + off);
            if (kve->kve_structsize <= 0) break;
            uint64_t start = (uint64_t)kve->kve_start;
            uint64_t end = (uint64_t)kve->kve_end;
            if (kve->kve_offset == 0xBE4000ULL &&
                (kve->kve_protection & (KVME_PROT_READ | KVME_PROT_WRITE | KVME_PROT_EXEC)) ==
                    (KVME_PROT_READ | KVME_PROT_EXEC) &&
                end > start && end - start >= 0xC00000ULL && end - start <= 0xD00000ULL &&
                end - start >= GATE_WINDOW_OFFSET + sizeof(before)) {
                candidate = start + GATE_WINDOW_OFFSET;
                count++;
            }
            off += (size_t)kve->kve_structsize;
        }
    }
    free(maps);
    if (count != 1) {
        fprintf(log, "  [PUSH2] eligibility VMA count=%d; skipped\n", count);
        return 0;
    }
    uint8_t check[sizeof(before)];
    if (!rd_chunk(pid, candidate, check, sizeof(check))) return 0;
    if (memcmp(check, after, sizeof(after)) == 0) return 2;
    if (memcmp(check, before, sizeof(before)) != 0) {
        fprintf(log, "  [PUSH2] eligibility instruction guard mismatch; skipped\n");
        return 0;
    }
    /* Re-read the whole neighboring instruction window immediately before the
     * one-byte write. The underlying memory copy is not atomic with ShellCore. */
    if (!rd_chunk(pid, candidate, check, sizeof(check)) ||
        memcmp(check, before, sizeof(before)) != 0) return 0;
    const uint8_t accept_zero = 0xff;
    if (!patch_bytes(log, pid, candidate + GATE_IMMEDIATE, &accept_zero, 1,
                     PROT_READ | PROT_EXEC)) return 0;
    if (!rd_chunk(pid, candidate, check, sizeof(check)) ||
        memcmp(check, after, sizeof(after)) != 0) {
        fprintf(log, "  [PUSH2] eligibility readback failed at 0x%llx\n",
                (unsigned long long)(candidate + GATE_IMMEDIATE));
        return 0;
    }
    fprintf(log, "  [PUSH2] eligibility count gate patched at 0x%llx; restore after test\n",
            (unsigned long long)(candidate + GATE_IMMEDIATE));
    return 1;
}
#endif

#if FREEDOM_HERMES_URL_PATCH
/* The RNPS Control Center and Action Cards each materialize this 46-byte
 * base URL as a non-uniqued Hermes string.  The eight bytes before the text
 * are the observed non-uniqued string header and length (0x2e).  Rewriting
 * only these objects leaves Hermes IdentifierTable strings untouched.  The
 * host replacement has exactly the same length, so no GC metadata changes.
 * This is intentionally separate from the generic Sony hostname sweep: that
 * sweep must never write ShellUI heaps. */
static const uint8_t HERMES_PROFILE_HEADER[8] = {
    0x38, 0x00, 0x00, 0x04, 0x2e, 0x00, 0x00, 0x00
};
static const char HERMES_PROFILE_BEFORE[] =
    "https://ps5.np.playstation.net/api/userProfile";
static const char HERMES_PROFILE_HOST_AFTER[] = "server.example.invalid";
_Static_assert(sizeof(HERMES_PROFILE_BEFORE) - 1 == 46, "Hermes URL length changed");
_Static_assert(sizeof(HERMES_PROFILE_HOST_AFTER) - 1 == 22, "Hermes host length changed");

enum {
    HERMES_PROFILE_FAST = 0,
    HERMES_PROFILE_EXTENDED = 1,
    HERMES_PROFILE_FULL = 2
};

static bool hermes_profile_heap_vma(const struct kinfo_vmentry *kve, int pass) {
    const int rw = KVME_PROT_READ | KVME_PROT_WRITE;
    if (kve->kve_structsize <
        (int)(offsetof(struct kinfo_vmentry, kve_path) + 1))
        return false;
    uint64_t vs = (uint64_t)kve->kve_start, ve = (uint64_t)kve->kve_end;
    if ((kve->kve_protection & rw) != rw ||
        (kve->kve_protection & KVME_PROT_EXEC) ||
        ve <= vs || ve - vs > 0x800000ULL)
        return false;

    /* The debugger names these GC mappings hermes_gc_heap, but the
     * firmware's sysctl kve_path is empty. For an unnamed map require an
     * observed GC offset, the userland range and permissions. A different
     * nonempty path is never eligible. The 54-byte Hermes object signature,
     * candidate cap, prewrite recheck and host readback remain mandatory. */
    bool named = kve->kve_structsize >=
        (int)(offsetof(struct kinfo_vmentry, kve_path) + sizeof("hermes_gc_heap")) &&
        strncmp(kve->kve_path, "hermes_gc_heap", sizeof("hermes_gc_heap")) == 0;
    if (!named && (kve->kve_path[0] != '\0' ||
                   vs <= 0x200000000ULL || ve >= 0x300000000ULL))
        return false;

    uint64_t offset = kve->kve_offset;
    /* Two other unnamed heaps share these offsets on 13.60 but occupy
     * 2–4 MiB. The Hermes mappings at these offsets are 80 KiB each. */
    if (!named && (offset == 0x400000ULL || offset == 0x800000ULL) &&
        ve - vs > 0x20000ULL) return false;
    if (offset == 0x1018000ULL) return true;
    if (pass >= HERMES_PROFILE_EXTENDED &&
        (offset == 0x18000ULL || offset == 0x818000ULL)) return true;
    if (pass == HERMES_PROFILE_FULL &&
        (offset == 0x400000ULL || offset == 0x418000ULL ||
         offset == 0x800000ULL || offset == 0xC18000ULL ||
         offset == 0x1418000ULL)) return true;
    /* Exact named Hermes heaps retain the historical whole-heap full pass. */
    return named && pass == HERMES_PROFILE_FULL;
}

static bool hermes_profile_match(const uint8_t *p) {
    return memcmp(p, HERMES_PROFILE_HEADER, sizeof(HERMES_PROFILE_HEADER)) == 0 &&
           memcmp(p + sizeof(HERMES_PROFILE_HEADER), HERMES_PROFILE_BEFORE,
                  sizeof(HERMES_PROFILE_BEFORE) - 1) == 0;
}

static void hermes_profile_collect(const uint8_t *bytes, size_t length,
                                   size_t starts, uint64_t base,
                                   uint64_t *candidates, size_t *count,
                                   size_t capacity, bool *overflow) {
    const size_t pattern_len = sizeof(HERMES_PROFILE_HEADER) +
                               sizeof(HERMES_PROFILE_BEFORE) - 1;
    for (size_t i = 0; i < starts && i + pattern_len <= length; i++) {
        if (!hermes_profile_match(bytes + i)) continue;
        if (*count == capacity) { *overflow = true; return; }
        candidates[(*count)++] = base + i;
        i += pattern_len - 1;
    }
}

typedef struct {
    size_t maps, named, fast_named, eligible, offset_only, windows, read_failures;
    size_t fallback_pages, fallback_page_failures, fallback_overlap_failures;
    size_t candidates, recheck_skips, patched;
    uint64_t selected_bytes, sample_offset, sample_span, first_read_failure;
    int sample_type, sample_prot, map_errno, read_errno;
    const char *stage;
} HermesProfileScanDiag;

/* The etaHEN FTP daemon can accept a connection and then close it before its
 * banner. Keep the last Hermes scan result in our own process so a read-only
 * debugger can inspect it without relying on FTP or a network callback.
 * All numeric fields are 64-bit and the first/last sequence reads must agree
 * and be even before treating a snapshot as complete. */
typedef struct {
    char magic[16];                 /* "FREEDOM_HERMES" */
    uint64_t sequence;
    uint64_t version;
    uint64_t size;
    uint64_t pid;
    uint64_t pass;
    char stage[24];
    uint64_t maps, named, fast_named, eligible;
    uint64_t windows, read_failures, fallback_pages;
    uint64_t fallback_page_failures, fallback_overlap_failures;
    uint64_t candidates, recheck_skips, patched;
    uint64_t selected_bytes, sample_offset, sample_span, first_read_failure;
    uint64_t sample_type, sample_prot, map_errno, read_errno;
    uint64_t offset_only;
} HermesProfileLiveDiag;

__attribute__((used, visibility("default")))
volatile HermesProfileLiveDiag freedom_hermes_profile_diag = {
    .magic = "FREEDOM_HERMES", .version = 2, .size = sizeof(HermesProfileLiveDiag)
};

static void hermes_profile_publish(pid_t pid, int pass,
                                   const HermesProfileScanDiag *d) {
    volatile HermesProfileLiveDiag *s = &freedom_hermes_profile_diag;
    s->sequence++;
    s->pid = (uint64_t)pid;
    s->pass = (uint64_t)pass;
    size_t i = 0;
    while (i + 1 < sizeof(s->stage) && d->stage[i]) {
        s->stage[i] = d->stage[i];
        i++;
    }
    s->stage[i] = 0;
    for (++i; i < sizeof(s->stage); i++) s->stage[i] = 0;
    s->maps = d->maps;
    s->named = d->named;
    s->fast_named = d->fast_named;
    s->eligible = d->eligible;
    s->windows = d->windows;
    s->read_failures = d->read_failures;
    s->fallback_pages = d->fallback_pages;
    s->fallback_page_failures = d->fallback_page_failures;
    s->fallback_overlap_failures = d->fallback_overlap_failures;
    s->candidates = d->candidates;
    s->recheck_skips = d->recheck_skips;
    s->patched = d->patched;
    s->selected_bytes = d->selected_bytes;
    s->sample_offset = d->sample_offset;
    s->sample_span = d->sample_span;
    s->first_read_failure = d->first_read_failure;
    s->sample_type = (uint64_t)(int64_t)d->sample_type;
    s->sample_prot = (uint64_t)(int64_t)d->sample_prot;
    s->map_errno = (uint64_t)(int64_t)d->map_errno;
    s->read_errno = (uint64_t)(int64_t)d->read_errno;
    s->offset_only = d->offset_only;
    s->sequence++;
}

/* Keep diagnostic output bounded even though the resident loop runs forever. */
static bool hermes_profile_diag_due(pid_t pid, int pass) {
    static pid_t observed_pid = -1;
    static unsigned reported = 0;
    if (observed_pid != pid) { observed_pid = pid; reported = 0; }
    if (reported >= 16 || (reported >= 12 && pass == HERMES_PROFILE_FAST)) return false;
    reported++;
    return true;
}

static void hermes_profile_log_diag(FILE *log, pid_t pid, int pass,
                                    const HermesProfileScanDiag *d) {
    fprintf(log,
            "[RNPS-URL-DIAG] pid=%d pass=%s stage=%s maps=%zu named=%zu fastNamed=%zu "
            "eligible=%zu offsetOnly=%zu sampleType=%d sampleProt=%d sampleOffset=0x%llx sampleBytes=%llu "
            "selectedBytes=%llu windows=%zu readFail=%zu firstReadFail=0x%llx "
            "fallbackPages=%zu fallbackPageFail=%zu fallbackOverlapFail=%zu "
            "candidates=%zu recheckSkip=%zu patched=%zu mapErr=%d readErr=%d\n",
            (int)pid, pass == HERMES_PROFILE_FULL ? "full" :
                (pass == HERMES_PROFILE_EXTENDED ? "extended" : "fast"), d->stage,
            d->maps, d->named, d->fast_named, d->eligible, d->offset_only,
            d->sample_type, d->sample_prot,
            (unsigned long long)d->sample_offset, (unsigned long long)d->sample_span,
            (unsigned long long)d->selected_bytes, d->windows, d->read_failures,
            (unsigned long long)d->first_read_failure,
            d->fallback_pages, d->fallback_page_failures, d->fallback_overlap_failures,
            d->candidates,
            d->recheck_skips, d->patched, d->map_errno, d->read_errno);
}

/* Scan exact named Hermes GC heaps or tightly bounded unnamed GC segments.
 * Fast reads ~20 MiB every 15 s; extended reads ~87 MiB every 60 s; full
 * reads ~157 MiB every 120 s. Collect every match before writing so a large
 * set fails closed. The startup pass stays fast to avoid delaying TLS setup. */
static int patch_hermes_profile_hosts(FILE *log, pid_t pid, int pass) {
    enum { MAX_MATCHES = 32, WINDOW = 0x100000 };
    const size_t pattern_len = sizeof(HERMES_PROFILE_HEADER) +
                               sizeof(HERMES_PROFILE_BEFORE) - 1;
    const uint64_t budget = pass == HERMES_PROFILE_FULL ? 0x10000000ULL :
                            pass == HERMES_PROFILE_EXTENDED ? 0x8000000ULL :
                            0x3000000ULL;
    const bool diagnostic = hermes_profile_diag_due(pid, pass);
    HermesProfileScanDiag diag = {
        .sample_type = -1, .sample_prot = -1, .stage = "start"
    };
    int patched = 0;
    uint8_t *maps = NULL, *window = NULL;
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t map_len = 0;
    if (sysctl(mib, 4, NULL, &map_len, NULL, 0) < 0) {
        diag.stage = "map-size"; diag.map_errno = errno; goto done;
    }
    if (map_len == 0) { diag.stage = "map-empty"; goto done; }
    map_len += map_len / 4;
    maps = (uint8_t *)malloc(map_len);
    if (!maps) { diag.stage = "map-alloc"; goto done; }
    if (sysctl(mib, 4, maps, &map_len, NULL, 0) < 0) {
        diag.stage = "map-fetch"; diag.map_errno = errno; goto done;
    }

    for (size_t off = 0; off + sizeof(int) <= map_len; ) {
        struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(maps + off);
        int record_len = kve->kve_structsize;
        if (record_len <= 0 || (size_t)record_len > map_len - off) {
            diag.stage = "map-record"; goto done;
        }
        diag.maps++;
        uint64_t span = (uint64_t)kve->kve_end - (uint64_t)kve->kve_start;
        const int rw = KVME_PROT_READ | KVME_PROT_WRITE;
        if (kve->kve_offset == 0x1018000ULL &&
            (kve->kve_protection & rw) == rw &&
            !(kve->kve_protection & KVME_PROT_EXEC) &&
            (uint64_t)kve->kve_end > (uint64_t)kve->kve_start &&
            span <= 0x800000ULL) {
            diag.offset_only++;
        }
        if (record_len >= (int)(offsetof(struct kinfo_vmentry, kve_path) +
                                sizeof("hermes_gc_heap")) &&
            strncmp(kve->kve_path, "hermes_gc_heap", sizeof("hermes_gc_heap")) == 0) {
            diag.named++;
            if (kve->kve_offset == 0x1018000ULL) diag.fast_named++;
            if (diag.sample_type == -1 ||
                (kve->kve_offset == 0x1018000ULL && diag.sample_offset != 0x1018000ULL)) {
                diag.sample_type = kve->kve_type;
                diag.sample_prot = kve->kve_protection;
                diag.sample_offset = kve->kve_offset;
                diag.sample_span = (uint64_t)kve->kve_end - (uint64_t)kve->kve_start;
            }
        }
        if (hermes_profile_heap_vma(kve, pass)) {
            uint64_t span = (uint64_t)kve->kve_end - (uint64_t)kve->kve_start;
            diag.eligible++;
            if (diag.selected_bytes > budget - span) {
                fprintf(log, "[RNPS-URL] Hermes scan over %llu MiB cap; skipped\n",
                        (unsigned long long)(budget >> 20));
                diag.stage = "budget"; goto done;
            }
            diag.selected_bytes += span;
        }
        off += (size_t)record_len;
    }
    if (diag.selected_bytes == 0) { diag.stage = "no-vma"; goto done; }

    window = (uint8_t *)malloc(WINDOW + pattern_len - 1);
    if (!window) { diag.stage = "window-alloc"; goto done; }
    uint64_t candidates[MAX_MATCHES];
    size_t candidate_count = 0;
    bool overflow = false;
    for (size_t off = 0; off + sizeof(int) <= map_len && !overflow; ) {
        struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(maps + off);
        int record_len = kve->kve_structsize;
        if (record_len <= 0 || (size_t)record_len > map_len - off) {
            diag.stage = "map-record"; goto done;
        }
        if (hermes_profile_heap_vma(kve, pass)) {
            uint64_t vs = (uint64_t)kve->kve_start, ve = (uint64_t)kve->kve_end;
            for (uint64_t base = vs; base < ve && !overflow; base += WINDOW) {
                uint64_t remaining = ve - base;
                size_t want = (size_t)(remaining < WINDOW + pattern_len - 1
                    ? remaining : WINDOW + pattern_len - 1);
                diag.windows++;
                if (!rd_chunk(pid, base, window, want)) {
                    diag.read_failures++;
                    if (diag.first_read_failure == 0) {
                        diag.first_read_failure = base;
                        diag.read_errno = errno;
                    }
                    /* A GC VMA may have a sparse page, or the debugger may
                     * reject a large read.  Recover readable 16 KiB pages
                     * instead of discarding the entire 1 MiB window.  Read
                     * the next 53 bytes separately for cross-page objects;
                     * if that read fails, still scan the readable page. */
                    uint64_t primary_end = remaining < WINDOW ? ve : base + WINDOW;
                    for (uint64_t page = base; page < primary_end && !overflow;
                         page += 0x4000ULL) {
                        size_t page_len = (size_t)(primary_end - page < 0x4000ULL
                            ? primary_end - page : 0x4000ULL);
                        if (!rd_chunk(pid, page, window, page_len)) {
                            diag.fallback_page_failures++;
                            continue;
                        }
                        diag.fallback_pages++;
                        size_t extra = (size_t)(ve - (page + page_len) < pattern_len - 1
                            ? ve - (page + page_len) : pattern_len - 1);
                        if (extra && !rd_chunk(pid, page + page_len, window + page_len, extra)) {
                            diag.fallback_overlap_failures++;
                            extra = 0;
                        }
                        hermes_profile_collect(window, page_len + extra, page_len, page,
                                               candidates, &candidate_count, MAX_MATCHES, &overflow);
                    }
                    continue;
                }
                size_t starts = want < WINDOW ? want : WINDOW;
                hermes_profile_collect(window, want, starts, base,
                                       candidates, &candidate_count, MAX_MATCHES, &overflow);
            }
        }
        off += (size_t)record_len;
    }
    diag.candidates = candidate_count;
    if (overflow) {
        fprintf(log, "[RNPS-URL] more than %d Hermes matches; no writes\n", MAX_MATCHES);
        diag.stage = "matches-cap"; goto done;
    }

    for (size_t i = 0; i < candidate_count; i++) {
        uint64_t object = candidates[i];
        uint64_t host = object + sizeof(HERMES_PROFILE_HEADER) + sizeof("https://") - 1;
        /* Keep each write within one PS5 page; copyin need not be atomic
         * across pages.  GC may move an object between scan and write, so
         * recheck the entire header and URL immediately before touching it. */
        if ((host & 0x3FFFULL) > 0x4000ULL - (sizeof(HERMES_PROFILE_HOST_AFTER) - 1)) {
            diag.recheck_skips++;
            continue;
        }
        uint8_t before[sizeof(HERMES_PROFILE_HEADER) + sizeof(HERMES_PROFILE_BEFORE) - 1];
        if (!rd_chunk(pid, object, before, sizeof(before)) || !hermes_profile_match(before)) {
            diag.recheck_skips++;
            continue;
        }
        if (!wr_chunk(pid, host, HERMES_PROFILE_HOST_AFTER,
                      sizeof(HERMES_PROFILE_HOST_AFTER) - 1)) {
            fprintf(log, "[RNPS-URL] host write failed at 0x%llx\n",
                    (unsigned long long)host);
            continue;
        }
        uint8_t after[sizeof(HERMES_PROFILE_HOST_AFTER) - 1];
        if (!rd_chunk(pid, host, after, sizeof(after)) ||
            memcmp(after, HERMES_PROFILE_HOST_AFTER, sizeof(after)) != 0) {
            fprintf(log, "[RNPS-URL] host readback failed at 0x%llx\n",
                    (unsigned long long)host);
            continue;
        }
        patched++;
        diag.patched++;
        fprintf(log, "[RNPS-URL] ShellUI pid=%d Hermes userProfile host @ 0x%llx\n",
                (int)pid, (unsigned long long)host);
    }
    diag.stage = "done";
done:
    free(window);
    free(maps);
    hermes_profile_publish(pid, pass, &diag);
    if (diagnostic) hermes_profile_log_diag(log, pid, pass, &diag);
    return patched;
}
#endif

/* ---- v0.4.6: force ScePartyDaemon member-data validation to succeed ----
 * The daemon rejects our fake party create-response with
 * SCE_NP_SESSION_MANAGEMENT_MANAGER_ERROR_INVALID_MEMBER_DATA_VALUE
 * (0x80553719) when parsing member objects.  Every `mov eAX/r8d, 0x80553719`
 * site in its executable (B8 19 37 55 80) becomes `mov ..., 0` so the
 * validation failures return success instead.  Idempotent: once patched the
 * pattern no longer matches. */
static int patch_party_error_returns(FILE *log, pid_t pid) {
    /* v0.4.5: also match `mov ecx/ebx, 0x80553719` — the daemon builds its
     * FailedCreateJoin error object via `mov esi,0x81; mov ecx,0x80553719;
     * call err_ctor` (10 sites), separate from the 6 `mov eax` returns.
     * Both families must be zeroed or the error still surfaces. */
    static const uint8_t pats[4][5] = {
        { 0xB8, 0x19, 0x37, 0x55, 0x80 }, /* mov eax, 0x80553719 */
        { 0xB9, 0x19, 0x37, 0x55, 0x80 }, /* mov ecx, 0x80553719 */
        { 0xBB, 0x19, 0x37, 0x55, 0x80 }, /* mov ebx, 0x80553719 */
        { 0xB8, 0x21, 0x37, 0x55, 0x80 }, /* mov eax, 0x80553721 (empty-string check @0x6ebd8b00) */
    };
    static const uint8_t zeros[4] = { 0, 0, 0, 0 };
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *buf = (uint8_t *)malloc(len);
    if (!buf) return 0;
    int patched = 0;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off < len) {
            struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(buf + off);
            if (kve->kve_structsize <= 0) break;
            uint64_t vs = (uint64_t)kve->kve_start;
            uint64_t ve = (uint64_t)kve->kve_end;
            /* v0.5.3: scan every RX VMA.  The old 16 MiB cap silently skipped
             * the daemon's exec segment on some boots (layout shifts), leaving
             * the strict-validation patches unapplied -> 0x80553719 rollback. */
            if ((kve->kve_protection & KVME_PROT_EXEC) &&
                ve > vs && (ve - vs) <= 0x8000000ULL) {
                fprintf(log, "  [FIXSCAN] rx 0x%llx-0x%llx (%llu KiB)\n",
                        (unsigned long long)vs, (unsigned long long)ve,
                        (unsigned long long)((ve - vs) / 1024));
                size_t wsz = 0x100000;
                uint8_t *win = (uint8_t *)malloc(wsz + 0x1000);
                if (win) {
                    for (uint64_t base = vs; base < ve; base += wsz - 0x1000) {
                        uint64_t remain = ve - base;
                        size_t want = remain < (wsz + 0x1000) ? (size_t)remain : wsz + 0x1000;
                        if (!rd_chunk(pid, base, win, want)) {
                            fprintf(log, "  [ERR] fixscan read failed @ 0x%llx\n",
                                    (unsigned long long)base);
                            break;
                        }
                        for (size_t i = 0; i + 5 <= want; i++) {
                            int matched = 0;
                            for (int p = 0; p < 4; p++)
                                if (memcmp(win + i, pats[p], 5) == 0) { matched = 1; break; }
                            if (!matched) continue;
                            if (base > vs && i < 0x1000) continue; /* overlap dupe */
                            uint64_t imm_addr = base + i + 1;
                            if (wr_chunk(pid, imm_addr, zeros, 4)) {
                                patched++;
                                fprintf(log, "  [FIX] party err-return @ 0x%llx -> 0\n",
                                        (unsigned long long)imm_addr);
                            } else {
                                fprintf(log, "  [ERR] party err-return write failed @ 0x%llx\n",
                                        (unsigned long long)imm_addr);
                            }
                            i += 5;
                        }
                        if (remain <= wsz) break;
                    }
                    free(win);
                }
            }
            off += (size_t)kve->kve_structsize;
        }
    }
    free(buf);
    return patched;
}

/* ---- v0.5.2: module range report for offline RE (Ghidra dumps) ---- */
static void log_np_modules(FILE *log, pid_t pid) {
    static const char *mods[] = {
        "libSceNpSessionManagement.sprx", "libSceNpSessionManagementClient.sprx",
        "libSceNpSessionManager.sprx", "libSceNpWebApi2.sprx", "libSceNpWebApi.sprx",
        "libSceNpCommon.sprx", "libSceNpManager.sprx", "libSceNpMatching2.sprx",
        "libSceNpToolkitCore.sprx", "libSceNpWebApiSharedUtil.sprx",
        "libSceHttp.sprx", "libSceSsl.sprx",
    };
    for (int i = 0; i < (int)(sizeof(mods) / sizeof(mods[0])); i++) {
        uint32_t h = 0;
        if (kernel_dynlib_handle(pid, mods[i], &h) != 0) {
            fprintf(log, "[MODRPT] %s handle=0\n", mods[i]);
            continue;
        }
        intptr_t base = kernel_dynlib_mapbase_addr(pid, h);
        fprintf(log, "[MODRPT] %s handle=%u base=0x%llx\n",
                mods[i], h, (unsigned long long)(uint64_t)base);
    }
    fflush(log);
}

/* ---- v0.5.0: TLS pin/verify bypass (technique from mia/ssl-patcher) ----
 * Apply to every process so ANY https client (Friends app, games, webms)
 * accepts our catch-all wildcard cert:
 *  1. libSceSsl / sceSslCreateSslConnection: NOP `or byte ptr [r14+4Dh], 21h`
 *     (41 80 4E 4D 21; fw5.50 register variant 41 80 4F 4D 21) so the sticky
 *     Sony-hostname pin bit 0x100 is never set.
 *  2. libSceHttp: replace `mov esi,[r12+150h]` (41 8B B4 24 50 01 00 00) with
 *     xor esi,esi + 6-byte NOP (31 F6 66 0F 1F 44 00 00) so the preceding
 *     sceSslDisableOptionInternalInsecure(0x3DFF) actually sticks -> full
 *     certificate verification disabled.
 * Same-length replacements; idempotent (pattern gone once patched). */
static int patch_module_bytes(FILE *log, pid_t pid, const char *mod_name, const char *anchor_sym,
                              const uint8_t *pat, size_t pat_len, const uint8_t *repl, size_t repl_len,
                              const char *tag, int diag) {
    uint32_t h = 0;
    if (kernel_dynlib_handle(pid, mod_name, &h) != 0) return 0;
    intptr_t sym = kernel_dynlib_dlsym(pid, h, anchor_sym);
    if (sym <= 0) return 0;
    uint64_t sym_va = (uint64_t)sym;

    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *buf = (uint8_t *)malloc(len);
    if (!buf) return 0;

    uint64_t mod_start = 0, mod_end = 0;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off < len) {
            struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(buf + off);
            if (kve->kve_structsize <= 0) break;
            if (sym_va >= (uint64_t)kve->kve_start && sym_va < (uint64_t)kve->kve_end) {
                mod_start = (uint64_t)kve->kve_start;
                mod_end = (uint64_t)kve->kve_end;
                if (diag)
                    fprintf(log, "  [SSLDBG] anchor vma prot=%x type=%d\n",
                            kve->kve_protection, kve->kve_type);
                break;
            }
            off += (size_t)kve->kve_structsize;
        }
    }
    if (mod_start == 0) { free(buf); return 0; }
    if (diag)
        fprintf(log, "  [SSLDBG] %s anchor 0x%llx mod 0x%llx-0x%llx\n", mod_name,
                (unsigned long long)sym_va, (unsigned long long)mod_start, (unsigned long long)mod_end);

    int patched = 0;
    size_t off = 0;
    while (off < len) {
        struct kinfo_vmentry *kve = (struct kinfo_vmentry *)(buf + off);
        if (kve->kve_structsize <= 0) break;
        uint64_t vs = (uint64_t)kve->kve_start;
        uint64_t ve = (uint64_t)kve->kve_end;
        if (diag && vs >= mod_start && vs <= mod_end + 0x400000ULL)
            fprintf(log, "  [SSLDBG] vma 0x%llx-0x%llx prot=%x type=%d\n",
                    (unsigned long long)vs, (unsigned long long)ve,
                    kve->kve_protection, kve->kve_type);
        if (kve->kve_protection != 0 &&
            vs >= mod_start && vs <= mod_end + 0x400000ULL && ve > vs && (ve - vs) <= 0x1000000ULL) {
            if (diag)
                fprintf(log, "  [SSLDBG] scan vma 0x%llx-0x%llx prot=%x\n",
                        (unsigned long long)vs, (unsigned long long)ve, kve->kve_protection);
            size_t wsz = 0x100000;
            uint8_t *win = (uint8_t *)malloc(wsz + 0x1000);
            if (win) {
                int restore_prot = kvme_to_mmap_prot(kve->kve_protection);
                for (uint64_t base = vs; base < ve; base += wsz - 0x1000) {
                    uint64_t remain = ve - base;
                    size_t want = remain < (wsz + 0x1000) ? (size_t)remain : wsz + 0x1000;
                    int rc = rd_chunk(pid, base, win, want);
                    if (diag)
                        fprintf(log, "  [SSLDBG] win 0x%llx want=0x%zx rc=%d\n",
                                (unsigned long long)base, want, rc);
                    if (!rc) break;
                    for (size_t i = 0; i + pat_len <= want; i++) {
                        if (memcmp(win + i, pat, pat_len) != 0) continue;
                        if (base > vs && i < 0x1000) continue; /* overlap dupe */
                        if (patch_bytes(log, pid, base + i, repl, repl_len, restore_prot))
                            patched++;
                        i += pat_len;
                    }
                    if (remain <= wsz) break;
                }
                free(win);
                if (patched)
                    fprintf(log, "  [SSL] %s %s: %d site(s)\n", mod_name, tag, patched);
            }
        }
        off += (size_t)kve->kve_structsize;
    }
    free(buf);
    return patched;
}

static int patch_ssl_bypass(FILE *log, pid_t pid, int diag, uint32_t fw) {
    static const uint8_t pin_r14[5] = { 0x41, 0x80, 0x4E, 0x4D, 0x21 };
    static const uint8_t pin_r15[5] = { 0x41, 0x80, 0x4F, 0x4D, 0x21 };
    static const uint8_t nops5[5]   = { 0x90, 0x90, 0x90, 0x90, 0x90 };
    static const uint8_t http_pat[8] = { 0x41, 0x8B, 0xB4, 0x24, 0x50, 0x01, 0x00, 0x00 };
    static const uint8_t http_repl[8] = { 0x31, 0xF6, 0x66, 0x0F, 0x1F, 0x44, 0x00, 0x00 };
    int n = 0;
    static const char *ssl_names[] = { "libSceSsl.sprx", "libSceSslInternal.sprx" };
    static const char *ssl_syms[]  = { "sceSslCreateSslConnection", "sceSslInit" };
    for (int m = 0; m < 2; m++) {
        uint32_t h = 0;
        if (kernel_dynlib_handle(pid, ssl_names[m], &h) == 0) {
            for (int s = 0; s < 2; s++)
                n += patch_module_bytes(log, pid, ssl_names[m], ssl_syms[s],
                                        pin_r14, 5, nops5, 5, "pin-gate r14", diag);
            for (int s = 0; s < 2; s++)
                n += patch_module_bytes(log, pid, ssl_names[m], ssl_syms[s],
                                        pin_r15, 5, nops5, 5, "pin-gate r15", diag);
            /* fw13.60 libSceHttp re-enables verify options after the insecure
             * disable; stubbing EnableOptionInternal makes 0x3DFF stick
             * (equivalent to mia/ssl-patcher's libSceHttp arg-zeroing). */
            n += patch_ret0(log, pid, h, "sceSslEnableOptionInternal");
        }
    }
    static const char *http_names[] = { "libSceHttp.sprx", "libSceHttp2.sprx" };
    static const char *http_syms[]  = { "sceHttpInit", "sceHttpCreateTemplate" };
    if (fw == 0x1440U) {
        /* myPSN2 (MYPSN2-PATCHES.md): 14.40 re-encoded the enable-option
         * argument load; the 13.60 pattern above is absent from both
         * modules. Sites re-measured from the operator's own 14.40 dumps
         * (each unique in its module, disable(0x3DFF)->enable sequence
         * verified by disassembly): libSceHttp mov esi,[r14+0x150] at
         * module+0xfb1c; libSceHttp2 mov esi,[r13+0x60] at module+0x6243.
         * patch_module_bytes still fails closed unless an anchor symbol
         * resolves and the exact bytes match inside that module. */
        static const uint8_t http1_pat[7]  = { 0x41, 0x8B, 0xB6, 0x50, 0x01, 0x00, 0x00 };
        static const uint8_t http1_repl[7] = { 0x31, 0xF6, 0x90, 0x90, 0x90, 0x90, 0x90 };
        static const uint8_t http2_pat[4]  = { 0x41, 0x8B, 0x75, 0x60 };
        static const uint8_t http2_repl[4] = { 0x31, 0xF6, 0x90, 0x90 };
        for (int s = 0; s < 2; s++) {
            n += patch_module_bytes(log, pid, "libSceHttp.sprx", http_syms[s],
                                    http1_pat, 7, http1_repl, 7, "enable-option-arg-1440", diag);
            n += patch_module_bytes(log, pid, "libSceHttp2.sprx", http_syms[s],
                                    http2_pat, 4, http2_repl, 4, "enable-option-arg-1440", diag);
        }
    } else {
        for (int m = 0; m < 2; m++)
            for (int s = 0; s < 2; s++)
                n += patch_module_bytes(log, pid, http_names[m], http_syms[s],
                                        http_pat, 8, http_repl, 8, "enable-option-arg", diag);
    }
    /* one-time diagnostics */
    for (int m = 0; diag && m < 2; m++) {
        uint32_t h = 0;
        int ok = kernel_dynlib_handle(pid, ssl_names[m], &h) == 0;
        fprintf(log, "  [SSL?] %s handle=%d sym(sceSslCreateSslConnection)=0x%llx\n",
                ssl_names[m], ok, ok ? (unsigned long long)kernel_dynlib_dlsym(pid, h, "sceSslCreateSslConnection") : 0ULL);
    }
    for (int m = 0; m < 2; m++) {
        uint32_t h = 0;
        int ok = kernel_dynlib_handle(pid, http_names[m], &h) == 0;
        fprintf(log, "  [SSL?] %s handle=%d sym(sceHttpInit)=0x%llx\n",
                http_names[m], ok, ok ? (unsigned long long)kernel_dynlib_dlsym(pid, h, "sceHttpInit") : 0ULL);
    }
    return n;
}

/* RNPS Curl uses libSceLibreSsl3, not the libSceSsl/libSceHttp path above.
 * Resolve its verifier in ShellUI only.  Default builds log the entry bytes
 * without modifying them; an explicit build flag enables the guarded stub. */
static int probe_shellui_libressl3(FILE *log, pid_t pid) {
#if FREEDOM_TLS_CTX_MODE
    /* Exact fw13.60 entry through a whole-instruction boundary.  Keep these
     * bytes for the guarded restore mode; never infer them from a live stub. */
    static const uint8_t expected[14] = {
        0x55, 0x48, 0x89, 0xE5, 0x41, 0x57, 0x41, 0x56,
        0x41, 0x54, 0x53, 0x48, 0x89, 0xFB
    };
    /* mov dword ptr [rdi+0x70],0; mov eax,1; ret; nop */
    static const uint8_t bypass[14] = {
        0xC7, 0x47, 0x70, 0x00, 0x00, 0x00, 0x00,
        0xB8, 0x01, 0x00, 0x00, 0x00, 0xC3, 0x90
    };
#else
    static const uint8_t expected[6] = { 0x55, 0x48, 0x89, 0xE5, 0x41, 0x57 };
    static const uint8_t bypass[6]   = { 0xB8, 0x01, 0x00, 0x00, 0x00, 0xC3 };
#endif
    static pid_t last_pid = -1;
    static intptr_t last_site = 0;
    uint32_t h = 0;
    if (kernel_dynlib_handle(pid, "libSceLibreSsl3.sprx", &h) != 0 || h == 0) {
        if (last_pid != pid || last_site != -1)
            fprintf(log, "[RNPS-TLS] ShellUI pid=%d libSceLibreSsl3 unavailable\n", (int)pid);
        last_pid = pid; last_site = -1;
        return -1;
    }
    intptr_t fn = kernel_dynlib_dlsym(pid, h, "X509_verify_cert");
    if (fn <= 0) {
        if (last_pid != pid || last_site != -2)
            fprintf(log, "[RNPS-TLS] ShellUI pid=%d X509_verify_cert unresolved\n", (int)pid);
        last_pid = pid; last_site = -2;
        return -1;
    }
    uint8_t before[20];
    if (!rd_chunk(pid, (uint64_t)fn, before, sizeof(before))) {
        if (last_pid != pid || last_site != -3)
            fprintf(log, "[RNPS-TLS] ShellUI pid=%d read failed at 0x%llx\n",
                    (int)pid, (unsigned long long)(uint64_t)fn);
        last_pid = pid; last_site = -3;
        return -1;
    }
    bool already = memcmp(before, bypass, sizeof(bypass)) == 0;
    bool pristine = memcmp(before, expected, sizeof(expected)) == 0;
    if (last_pid != pid || last_site != fn) {
        fprintf(log, "[RNPS-TLS] ShellUI pid=%d X509_verify_cert=0x%llx first20=",
                (int)pid, (unsigned long long)(uint64_t)fn);
        for (size_t i = 0; i < sizeof(before); i++) fprintf(log, "%02x", before[i]);
        fprintf(log, " state=%s mode=%s\n",
                already ? "patched" : pristine ? "pristine" : "unexpected",
                FREEDOM_TLS_MODE_NAME);
        last_pid = pid; last_site = fn;
    }
#if FREEDOM_TLS_CTX_MODE == 2
    if (pristine) return 0;
    if (!already) return -1;
    if (!wr_chunk(pid, (uint64_t)fn, expected, sizeof(expected))) {
        fprintf(log, "[RNPS-TLS] ShellUI verifier restore write failed at 0x%llx\n",
                (unsigned long long)(uint64_t)fn);
        return -1;
    }
    uint8_t restored[sizeof(expected)];
    if (!rd_chunk(pid, (uint64_t)fn, restored, sizeof(restored)) ||
        memcmp(restored, expected, sizeof(expected)) != 0) {
        fprintf(log, "[RNPS-TLS] ShellUI verifier restore readback mismatch at 0x%llx\n",
                (unsigned long long)(uint64_t)fn);
        return -1;
    }
    fprintf(log, "[RNPS-TLS] ShellUI verifier original 14 bytes restored at 0x%llx\n",
            (unsigned long long)(uint64_t)fn);
    return 1;
#else
    if (already) return 0;
    if (!pristine) return -1;
#if FREEDOM_TLS_VERIFY_BYPASS || FREEDOM_TLS_CTX_MODE == 1
    if (!wr_chunk(pid, (uint64_t)fn, bypass, sizeof(bypass))) {
        fprintf(log, "[RNPS-TLS] ShellUI verifier write failed at 0x%llx\n",
                (unsigned long long)(uint64_t)fn);
        return -1;
    }
    uint8_t after[sizeof(bypass)];
    if (!rd_chunk(pid, (uint64_t)fn, after, sizeof(after)) ||
        memcmp(after, bypass, sizeof(bypass)) != 0) {
        fprintf(log, "[RNPS-TLS] ShellUI verifier readback mismatch at 0x%llx\n",
                (unsigned long long)(uint64_t)fn);
        return -1;
    }
    fprintf(log, "[RNPS-TLS] ShellUI verifier bypass applied at 0x%llx\n",
            (unsigned long long)(uint64_t)fn);
    return 1;
#else
    return 0;
#endif
#endif
}

/* v0.5.4: apply the SSL bypass to EVERY process.  RNPS applets (Friends tab,
 * store widgets, etc.) run in their own short-lived processes spawned after
 * boot — they were never covered by the 3-process boot list, so their TLS
 * rejected our self-signed cert and the applets died with "try again"
 * before sending any HTTP request.  Idempotent + safe: only text patches
 * inside libSceSsl/libSceHttp, RWX-flipped per page, verified patterns. */
static int patch_ssl_all(FILE *log, uint32_t fw) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return 0;
    len += len / 4;
    uint8_t *buf = (uint8_t *)malloc(len);
    if (!buf) return 0;
    int total = 0;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        size_t off = 0;
        while (off + sizeof(struct kinfo_proc) <= len) {
            struct kinfo_proc *kp = (struct kinfo_proc *)(buf + off);
            if (kp->ki_structsize <= 0) break;
            if (kp->ki_pid > 1 && kp->ki_pid != getpid()) {
                int n = patch_ssl_bypass(log, kp->ki_pid, 0, fw);
                if (n > 0) {
                    fprintf(log, "[SSLALL] %s (pid %d): %d ssl patches\n",
                            kp->ki_comm, kp->ki_pid, n);
                    total += n;
                }
            }
            off += (size_t)kp->ki_structsize;
        }
    }
    free(buf);
    if (total > 0) fflush(log);
    return total;
}

/* Patch both public SDK and internal VSH NP APIs in libSceNpManager.sprx */
static int patch_np_signed_in(FILE *log, pid_t pid, uint64_t account_id,
                              const char *online_id, const char *native_token) {
    uint32_t h = 0;
    if (kernel_dynlib_handle(pid, "libSceNpManager.sprx", &h) != 0) return 0;
    int n = 0;

    /* Public game SDK APIs */
    n += patch_arg2_u32(log, pid, h, "sceNpGetState", 2); /* SCE_NP_STATE_SIGNED_IN = 2 */
    n += patch_arg2_u64(log, pid, h, "sceNpGetAccountIdA", account_id);
    n += patch_arg2_oid20(log, pid, h, "sceNpGetOnlineId", online_id);

    /* Internal VSH / SceShellUI / SceShellCore NP APIs (exact enums from Sce.Vsh.Np.Manager.dll) */
    n += patch_arg2_u32(log, pid, h, "sceNpManagerIntGetSigninState", 3);   /* SCE_NP_SIGNIN_STATE_SIGNED_IN = 3 */
    n += patch_arg2_u32(log, pid, h, "sceNpManagerIntGetAccountType", 5);   /* SCE_NP_ACCOUNT_TYPE_PSN_ACCOUNT = 5 */
    n += patch_arg2_u64(log, pid, h, "sceNpManagerIntGetAccountId", account_id);
    n += patch_arg2_oid20(log, pid, h, "sceNpManagerIntGetOnlineId", online_id);
    n += patch_arg2_u32(log, pid, h, "sceNpManagerIntGetAccountCountryA", 0x00007375U); /* "us\0\0" */
    n += patch_arg2_u32(log, pid, h, "sceNpManagerIntGetAccountCountry", 0x00007375U);
    n += patch_arg2_oid20(log, pid, h, "sceNpManagerIntGetAccountNpEnv", "np");
    n += patch_arg2_u8(log, pid, h, "sceNpManagerIntIsSubAccount", 0);
    n += patch_arg2_u8(log, pid, h, "sceNpManagerIntIsTemporarySignout", 0);
    n += patch_arg2_u32(log, pid, h, "sceNpManagerIntGetAuthServerErrorFlag", 0);
    n += patch_arg2_u32(log, pid, h, "sceNpManagerIntGetPlusMemberTypeNB", 2);
    n += patch_arg3_u32(log, pid, h, "sceNpManagerIntGetPlusMemberType", 2);
    n += patch_ret0(log, pid, h, "sceNpManagerIntCheckNpAvailabilityByPid");

    /* The linked account's bearer is required for all NP token paths. */
    const char *vsh_token = native_token;
    const char *bc_token = native_token;
    const char *title_token = native_token;
    n += patch_token_str(log, pid, h, "sceNpManagerIntGetVshAccessToken", 3, vsh_token);
    n += patch_token_str(log, pid, h, "sceNpManagerIntUpdateVshAccessToken", 3, vsh_token);
    n += patch_token_str(log, pid, h, "sceNpManagerIntGetVshAccessTokenWithCheck", 4, vsh_token);
    n += patch_token_str(log, pid, h, "sceNpManagerIntGetBcAccessToken", 3, bc_token);
    n += patch_token_str(log, pid, h, "sceNpManagerIntGetBcAccessTokenWithCheck", 4, bc_token);
    n += patch_token_str(log, pid, h, "sceNpManagerIntGetTitleToken", 4, title_token);
    n += patch_token_str(log, pid, h, "sceNpManagerIntGetTitleTokenWithCheck", 5, title_token);
    return n;
}

typedef struct {
    uint64_t account_id;
    char online_id[20];
    char native_token[16];
    char server_origin[96];
} FreedomIdentity;

/* account.cfg: ACCOUNT_ID ONLINE_ID TOKEN [ORIGIN]. The optional 4th field
 * (myPSN2) is the full server origin the title used, e.g.
 * http://192.168.0.50:9443 after LAN discovery; three-field records keep
 * using the baked brand host. */
static bool valid_server_origin(const char *value) {
    const size_t length = strlen(value);
    if (length < 10 || length >= 96) return false;
    if (strncmp(value, "http://", 7) != 0 && strncmp(value, "https://", 8) != 0) return false;
    for (size_t i = 0; i < length; ++i) {
        const char c = value[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '.' || c == '-' || c == ':' ||
              c == '/' || c == '_')) return false;
    }
    return true;
}

/* Override the baked server identity from a validated account.cfg origin.
 * Derives the bare hostname (module-string patches, TLS SNI) and the
 * host[:port] part (plain-HTTP URL rewrites by the hostname sweep). */
static void freedom_apply_server_origin(const char *origin) {
    const char *p = strstr(origin, "://") + 3;
    size_t origin_len = strlen(origin);
    while (origin_len > 0 && origin[origin_len - 1] == '/') origin_len--;
    if (origin_len >= sizeof(freedom_host_origin)) origin_len = sizeof(freedom_host_origin) - 1;
    memcpy(freedom_host_origin, origin, origin_len);
    freedom_host_origin[origin_len] = '\0';
    freedom_host_http = strncmp(origin, "http://", 7) == 0;
    size_t part_len = strcspn(p, "/");
    if (part_len >= sizeof(freedom_host_part)) part_len = sizeof(freedom_host_part) - 1;
    memcpy(freedom_host_part, p, part_len);
    freedom_host_part[part_len] = '\0';
    size_t name_len = strcspn(freedom_host_part, ":");
    if (name_len >= sizeof(freedom_host_name)) name_len = sizeof(freedom_host_name) - 1;
    memcpy(freedom_host_name, freedom_host_part, name_len);
    freedom_host_name[name_len] = '\0';
    freedom_host_overridden = 1;
}

static bool parse_account_cfg(FreedomIdentity *identity, char *line) {
    identity->account_id = 0;
    identity->online_id[0] = '\0';
    identity->native_token[0] = '\0';
    identity->server_origin[0] = '\0';

    char *id_text = strtok(line, " \t\r\n");
    char *oid = strtok(NULL, " \t\r\n");
    char *token = strtok(NULL, " \t\r\n");
    char *extra = strtok(NULL, " \t\r\n");
    if (!id_text || !oid || !token || !oid[0] || strlen(oid) > 16) return false;
    if (extra) {
        if (!valid_server_origin(extra)) return false;
        if (strtok(NULL, " \t\r\n")) return false;
        strcpy(identity->server_origin, extra);
    }
    for (const char *p = id_text; *p; p++)
        if (*p < '0' || *p > '9') return false;
    errno = 0;
    char *end = NULL;
    unsigned long long id = strtoull(id_text, &end, 10);
    if (errno == ERANGE || !end || *end || id == 0) return false;
    identity->account_id = (uint64_t)id;
    strcpy(identity->online_id, oid);

    if (strlen(token) != 15) return false;
    for (const char *p = token; *p; p++)
        if (!((*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
              (*p >= '0' && *p <= '9') || *p == '-' || *p == '_')) return false;
    strcpy(identity->native_token, token);
    return true;
}

/* Fail closed before starting a resident payload without a linked account. */
static bool load_account_cfg(FreedomIdentity *identity, const char *cfg_path) {
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) return false;
    FILE *cfg = fopen(cfg_path, "r");
    if (freedom_user_file_end(original_euid) != 0) {
        if (cfg) fclose(cfg);
        return false;
    }
    if (!cfg) return false;
    char line[192];
    if (!fgets(line, sizeof(line), cfg)) { fclose(cfg); return false; }
    int trailing = fgetc(cfg);
    bool extra_data = trailing != EOF || ferror(cfg);
    fclose(cfg);
    if (extra_data || (!strchr(line, '\n') && strlen(line) == sizeof(line) - 1)) return false;
    return parse_account_cfg(identity, line);
}

int main(void) {
    /* The resident patch offsets are validated for 13.60 only.  Refuse every
     * other firmware before touching configuration, processes, or memory.
     * myPSN2: the gate is shared via freedom_fw.h; an experimental 14.40
     * build additionally starts there but skips the patch classes that have
     * not been re-measured on 14.40 hardware yet (see PORT-14.40.md). */
    const uint32_t freedom_fw = (kernel_get_fw_version() >> 16) & 0xffffU;
    if (!freedom_fw_supported(freedom_fw)) {
        ps5_notify(FREEDOM_FW_REQUIRED_TEXT);
        return 1;
    }
    const int fw_classes_verified = freedom_fw_patch_classes_verified(freedom_fw);
    const int fw_party_verified = freedom_fw_party_verified(freedom_fw);
    (void)fw_classes_verified; /* still referenced in probe-only builds below */
    (void)fw_party_verified;
#if FREEDOM_TLS_PROBE_ONLY
    mkdir("/data/freedom", 0777);
    FILE *probe_log = fopen("/data/freedom/tls_probe.log", "a");
    if (!probe_log) return 1;
    pid_t shellui = find_pid_by_name("SceShellUI");
    fprintf(probe_log, "Freedom Network Client " FREEDOM_CLIENT_VERSION " probe-only ShellUI pid=%d\n",
            (int)shellui);
    if (shellui > 0) probe_shellui_libressl3(probe_log, shellui);
    fclose(probe_log);
    return shellui > 0 ? 0 : 1;
#endif
    const int32_t local_user = freedom_current_local_user();
    char user_dir[80], account_path[112];
    if (freedom_user_dir(local_user, user_dir, sizeof(user_dir)) != 0) {
        ps5_notify("Freedom: sign in to a local PS5 user first");
        return 1;
    }
    snprintf(account_path, sizeof(account_path), "%s/account.cfg", user_dir);
    FreedomIdentity identity;
    if (!load_account_cfg(&identity, account_path)) {
        FILE *error_log = fopen("/data/freedom/freedom.log", "a");
        if (error_log) {
            fprintf(error_log, "[IDENTITY] missing or invalid account.cfg; expected ACCOUNT_ID ONLINE_ID 15-char-token [ORIGIN]\n");
            fclose(error_log);
        }
        ps5_notify("Freedom: open Freedom Sign In on this PS5 user first");
        return 1;
    }
    if (identity.server_origin[0])
        freedom_apply_server_origin(identity.server_origin);
    /* Only one resident sweep may run. Keep this fd open for the process
     * lifetime; the kernel releases the advisory lock on exit. */
    mkdir("/data/freedom", 0777);
    int resident_lock = open("/data/freedom/resident.lock", O_RDWR | O_CREAT, 0600);
    if (resident_lock < 0 || flock(resident_lock, LOCK_EX | LOCK_NB) != 0) {
        if (resident_lock >= 0) close(resident_lock);
        ps5_notify("Freedom: client already running");
        return 0;
    }
    FILE *log = fopen("/data/freedom/freedom.log", "a");
    if (!log) return 1;

    uint64_t account_id = identity.account_id;
    const char *online_id = identity.online_id;

    if (freedom_host_overridden)
        fprintf(log, "[HOST] runtime server origin %s host=%s\n",
                freedom_host_origin, freedom_host_name);
    fprintf(log, "Freedom Network Client " FREEDOM_CLIENT_VERSION " (LibreSSL3 %s)\nAccount: %llu (%s); NP token: %s\n",
            FREEDOM_TLS_MODE_NAME,
            (unsigned long long)account_id, online_id,
            "per-console");
    fflush(log);
    setvbuf(log, NULL, _IONBF, 0);

    char npwebapi_after[128];
    snprintf(npwebapi_after, sizeof(npwebapi_after), "%s/%%s/%%s", freedom_host_origin);
    static const char *procs[] = { "SceShellCore", "SceShellUI", "ScePartyDaemon" };
#if FREEDOM_PUSH2_URL_PATCH
    pid_t push2_url_pid = -1;
#endif
#if FREEDOM_PUSH2_ELIGIBILITY_PATCH
    pid_t push2_gate_pid = -1;
#endif
    int total_patches = 0;
    for (int i = 0; i < 3; i++) {
        pid_t pid = find_pid_by_name(procs[i]);
        fprintf(log, "=== %s (pid=%d) ===\n", procs[i], (int)pid);
        if (pid <= 0) continue;

        int swept = sweep_process(log, pid, false); /* boot: no heap writes */
        fprintf(log, "  [SWEEP] %d Sony hostnames rewritten\n", swept);
        log_np_modules(log, pid);
        total_patches += swept;
        fflush(log);

#if FREEDOM_PUSH2_URL_PATCH
        if (i == 0) {
            int push2 = patch_shellcore_push2_url(log, pid);
            if (push2 > 0) push2_url_pid = pid;
            if (push2 == 1) total_patches++;
        }
#endif
#if FREEDOM_PUSH2_ELIGIBILITY_PATCH
        if (i == 0) {
            int gate = patch_shellcore_push2_eligibility(log, pid);
            if (gate > 0) push2_gate_pid = pid;
            if (gate == 1) total_patches++;
        }
#endif

        total_patches += patch_module_string(log, pid,
                            "libSceNpWebApi2.sprx", "sceNpWebApi2CreateRequest",
                            "https://ps5.%s.playstation.net/api/%s",
                            npwebapi_after);
        total_patches += patch_module_string(log, pid,
                            "libSceNpManager.sprx", "sceNpGetState",
                            "asm.%s.community.playstation.net",
                            freedom_host_name);
        total_patches += patch_np_signed_in(log, pid, account_id, online_id,
                                           identity.native_token);
        {
            int ssl = patch_ssl_bypass(log, pid, 1, freedom_fw);
            if (ssl > 0) fprintf(log, "  [SSL] %d verify sites patched\n", ssl);
            total_patches += ssl;
        }
        if (i == 1) {
#if FREEDOM_HERMES_URL_PATCH
            if (fw_classes_verified && !freedom_host_overridden) {
                total_patches += patch_hermes_profile_hosts(log, pid, HERMES_PROFILE_FAST);
            } else if (fw_classes_verified) {
                fprintf(log, "  [HOST] Hermes profile-host patch skipped: runtime server host override (baked slot length preserved)\n");
            } else {
                fprintf(log, "  [FW] Hermes profile-host patch skipped on 0x%x: heap layout not re-measured\n",
                        freedom_fw);
            }
#endif
            int tls = probe_shellui_libressl3(log, pid);
            if (tls > 0) total_patches += tls;
        }
        fflush(log);
    }

    /* v0.4.6: force ScePartyDaemon member-data validation to success
     * (party create was rolled back with 0x80553719
     * INVALID_MEMBER_DATA_VALUE).  Idempotent pattern patch; also re-applied
     * in the loop below in case the daemon restarts. */
    {
        pid_t ppid = find_pid_by_name("ScePartyDaemon");
        if (ppid > 0) {
            int fixed = 0;
            if (fw_party_verified) {
                fixed = patch_party_error_returns(log, ppid);
            } else {
                fprintf(log, "  [FW] party error-return patch skipped on 0x%x: pattern not re-verified\n",
                        freedom_fw);
            }
            fprintf(log, "  [FIX] %d party error-returns patched\n", fixed);
            total_patches += fixed;
        }
    }

    fprintf(log, "Total patches applied: %d\n", total_patches);
    fflush(log);

    /* v0.4.3c: continuous re-sweep.  Party/voice hosts are materialized into
     * the heap at party-screen time (envelope2 party_config.env, bclog
     * events, asm community) — after our boot sweep.  Loop re-sweeps every
     * 15 s.  Heap writes (raw copyin, no RWX flip, verify-before-write) are
     * enabled ONLY for ScePartyDaemon — boot crashes showed heap writes to
     * the shell processes are not safe. */
    /* v0.5.0: continuous loop also re-applies SSL bypass (libSceSsl/libSceHttp
     * may be lazily loaded after boot) and re-sweeps. Heap writes are enabled
     * ONLY for ScePartyDaemon — boot crashes showed heap writes to the shell
     * processes are not safe. */
    /* v0.5.1: lighter maintenance loop.  PartyDaemon heap re-sweep + party
     * error-returns every 15 s (cheap, needed for dynamic party hosts);
     * shell re-sweeps + SSL bypass every 60 s (modules load once at boot). */
    char toast[160];
    snprintf(toast, sizeof(toast), "Freedom " FREEDOM_CLIENT_VERSION " %s looping (%s) [%d]",
             FREEDOM_TLS_MODE_NAME, online_id, total_patches);
    ps5_notify(toast);
#if FREEDOM_VOICE_PRESENCE
    FreedomVoicePresence voice_presence;
    int voice_started = freedom_voice_presence_start(&voice_presence, local_user,
        account_id, online_id, identity.native_token) == 0;
    fprintf(log, "[VOICE] resident presence worker started=%d\n", voice_started);
#endif
    int tick = 0;
    int unknown_user_ticks = 0;
    for (;;) {
        sleep(15);
        int32_t observed_user = freedom_current_local_user();
        if (observed_user < 0) unknown_user_ticks++;
        else unknown_user_ticks = 0;
        if ((observed_user >= 0 && observed_user != local_user) ||
            unknown_user_ticks >= 3) {
            fprintf(log, "[USER] foreground user changed; stopping resident client\n");
#if FREEDOM_VOICE_PRESENCE
            if (voice_started) freedom_voice_presence_stop(&voice_presence);
#endif
            fclose(log);
            close(resident_lock);
            return 0;
        }
#if FREEDOM_VOICE_PRESENCE
        if (!voice_started || !atomic_load(&voice_presence.voice_alive) ||
            !atomic_load(&voice_presence.discovery_alive)) {
            fprintf(log, "[VOICE] restarting stopped presence worker\n");
            if (voice_started) freedom_voice_presence_stop(&voice_presence);
            voice_started = freedom_voice_presence_start(&voice_presence, local_user,
                account_id, online_id, identity.native_token) == 0;
            fprintf(log, "[VOICE] restart result=%d\n", voice_started);
        }
#endif
        tick++;
        int swept = 0;
        pid_t ppid = find_pid_by_name("ScePartyDaemon");
        if (ppid > 0) {
            swept += sweep_process(log, ppid, true); /* heap writes on */
            int fixed = fw_party_verified ? patch_party_error_returns(log, ppid) : 0;
            if (fixed > 0) {
                fprintf(log, "[LOOP] %d party error-returns patched\n", fixed);
                fflush(log);
            }
        }
        /* v0.5.4: catch late-spawning RNPS applets (Friends tab etc.).
         * Every tick (15 s): the applet spawns on tab-open and attempts TLS
         * immediately, so a 60 s cadence misses it on first press. */
        for (int i = 0; i < 3; i++) {
            pid_t pid = find_pid_by_name(procs[i]);
            if (tick % 4 == 0 && pid > 0 && pid != ppid)
                swept += sweep_process(log, pid, false);
#if FREEDOM_PUSH2_URL_PATCH
            if (i == 0 && tick % 4 == 0 && pid > 0 && pid != push2_url_pid) {
                if (patch_shellcore_push2_url(log, pid) > 0) push2_url_pid = pid;
            }
#endif
#if FREEDOM_PUSH2_ELIGIBILITY_PATCH
            if (i == 0 && tick % 4 == 0 && pid > 0 && pid != push2_gate_pid) {
                if (patch_shellcore_push2_eligibility(log, pid) > 0) push2_gate_pid = pid;
            }
#endif
            if (pid > 0) {
                patch_ssl_bypass(log, pid, 0, freedom_fw);
                if (i == 1) {
#if FREEDOM_HERMES_URL_PATCH
                    /* Fast each tick, extra Action Card segments every 60 s,
                     * remaining observed segments every 120 s. */
                    int pass = tick % 8 == 0 ? HERMES_PROFILE_FULL :
                               tick % 4 == 0 ? HERMES_PROFILE_EXTENDED :
                               HERMES_PROFILE_FAST;
                    patch_hermes_profile_hosts(log, pid, pass);
#endif
                    probe_shellui_libressl3(log, pid);
                }
            }
        }
        patch_ssl_all(log, freedom_fw);
        if (swept > 0) {
            fprintf(log, "[LOOP] re-swept %d hostnames\n", swept);
            fflush(log);
        }
    }
}
