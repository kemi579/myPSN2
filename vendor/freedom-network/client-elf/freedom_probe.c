// Freedom Network — Live PS5 Symbol & Prologue Probe (read-only, zero patches)
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <unistd.h>

static pid_t find_pid_by_name(const char *target) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return -1;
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

static void probe_sym(FILE *f, pid_t pid, const char *mod, const char *sym) {
    uint32_t h = 0;
    if (kernel_dynlib_handle(pid, mod, &h) != 0) {
        fprintf(f, "  [MISS MOD] %s :: %s\n", mod, sym);
        return;
    }
    intptr_t addr = kernel_dynlib_dlsym(pid, h, sym);
    if (addr <= 0) {
        fprintf(f, "  [MISS SYM] %s (h=%u) :: %s\n", mod, h, sym);
        return;
    }
    uint8_t bytes[16];
    memset(bytes, 0, sizeof(bytes));
    mdbg_copyout(pid, (uintptr_t)addr, bytes, sizeof(bytes));
    fprintf(f, "  [OK] %-24s :: %-38s @ 0x%012lx  bytes=", mod, sym, (unsigned long)addr);
    for (int i = 0; i < 16; i++) fprintf(f, "%02x", bytes[i]);
    fprintf(f, "\n");
}

int main(void) {
    mkdir("/data/freedom", 0777);
    FILE *f = fopen("/data/freedom/probe.log", "w");
    if (!f) return 1;

    static const char *procs[] = { "SceShellCore", "SceShellUI", "ScePartyDaemon" };
    for (int p = 0; p < 3; p++) {
        pid_t pid = find_pid_by_name(procs[p]);
        fprintf(f, "=== Process: %s (pid=%d) ===\n", procs[p], (int)pid);
        if (pid <= 0) continue;

        probe_sym(f, pid, "libSceNet.sprx", "sceNetResolverStartNtoa");
        probe_sym(f, pid, "libSceNet.sprx", "sceNetResolverStartNtoaMultipleRecords");
        probe_sym(f, pid, "libSceNet.sprx", "sceNetConnect");

        probe_sym(f, pid, "libSceSsl.sprx", "X509_verify_cert");
        probe_sym(f, pid, "libSceSsl.sprx", "SSL_get_verify_result");
        probe_sym(f, pid, "libSceSsl.sprx", "sceSslInit");
        probe_sym(f, pid, "libSceLibreSsl.sprx", "X509_verify_cert");
        probe_sym(f, pid, "libSceLibreSsl.sprx", "SSL_get_verify_result");
        probe_sym(f, pid, "libSceLibreSsl3.sprx", "X509_verify_cert");
        probe_sym(f, pid, "libSceLibreSsl3.sprx", "SSL_get_verify_result");

        probe_sym(f, pid, "libSceHttp.sprx", "sceHttpsSetSslCallback");
        probe_sym(f, pid, "libSceHttp.sprx", "sceHttpCreateConnectionWithURL");
        probe_sym(f, pid, "libSceHttp2.sprx", "sceHttp2CreateRequestWithURL");
        probe_sym(f, pid, "libSceHttp2.sprx", "sceHttp2SetSslCallback");

        probe_sym(f, pid, "libSceNpManager.sprx", "sceNpGetState");
        probe_sym(f, pid, "libSceNpManager.sprx", "sceNpGetOnlineId");
        probe_sym(f, pid, "libSceNpManager.sprx", "sceNpGetAccountIdA");
        probe_sym(f, pid, "libSceNpWebApi2.sprx", "sceNpWebApi2CreateRequest");
    }

    fclose(f);
    return 0;
}
