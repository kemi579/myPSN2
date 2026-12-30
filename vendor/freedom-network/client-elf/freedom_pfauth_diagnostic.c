/* Firmware 13.60 only. Temporary ShellUI pfAuth return-code diagnostic.
 * Build with -DFREEDOM_RESTORE_PFAUTH=1 to restore the saved prologue. */
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <sys/mman.h>

static pid_t shellui(void) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) || !len) return -1;
    len += len / 4;
    char *p = malloc(len);
    if (!p) return -1;
    pid_t found = -1;
    if (!sysctl(mib, 4, p, &len, NULL, 0)) {
        for (size_t off = 0; off + sizeof(struct kinfo_proc) <= len;) {
            struct kinfo_proc *k = (void *)(p + off);
            if (k->ki_structsize <= 0) break;
            if (!strcmp(k->ki_comm, "SceShellUI")) {found = k->ki_pid; break;}
            off += k->ki_structsize;
        }
    }
    free(p);
    return found;
}

int main(void) {
    if (((kernel_get_fw_version() >> 16) & 0xffffU) != 0x1360U) return 1;
    mkdir("/data/freedom", 0700);
    FILE *f = fopen("/data/freedom/pfauth_diagnostic.log", "w");
    if (!f) return 2;
    pid_t pid = shellui();
    uint32_t handle = 0;
    if (pid <= 0 || kernel_dynlib_handle(pid, "libSceNpManager.sprx", &handle)) {
        fprintf(f, "ShellUI/NP module unavailable\n"); fclose(f); return 3;
    }
    intptr_t addr = kernel_dynlib_dlsym(pid, handle, "sceNpManagerIntPfAuth");
    if (addr <= 0) {fprintf(f, "pfAuth symbol unavailable\n"); fclose(f); return 4;}
    const unsigned char original[3] = {0x55,0x48,0x89};
    const unsigned char stub[3] = {0x31,0xc0,0xc3};
#ifdef FREEDOM_RESTORE_PFAUTH
    const unsigned char *before = stub, *after = original;
#else
    const unsigned char *before = original, *after = stub;
#endif
    unsigned char got[3];
    if (mdbg_copyout(pid, addr, got, 3) && kernel_proc_copyout(pid, addr, got, 3)) {
        fprintf(f, "read failed\n"); fclose(f); return 5;
    }
    if (memcmp(got, before, 3)) {
        fprintf(f, "prewrite mismatch pid=%d address=%llx bytes=%02x%02x%02x\n",
            pid, (unsigned long long)addr, got[0], got[1], got[2]); fclose(f); return 6;
    }
    intptr_t page = addr & ~(intptr_t)0x3fff;
    if (kernel_set_vmem_protection(pid, page, 0x4000, PROT_READ|PROT_WRITE|PROT_EXEC)) {
        fprintf(f, "writable protection failed\n"); fclose(f); return 7;
    }
    int wrote = !mdbg_copyin(pid, after, addr, 3) || !kernel_proc_copyin(pid, after, addr, 3);
    int restored = !kernel_set_vmem_protection(pid, page, 0x4000, PROT_READ|PROT_EXEC);
    int readback = !mdbg_copyout(pid, addr, got, 3) || !kernel_proc_copyout(pid, addr, got, 3);
    fprintf(f, "%s pid=%d address=%llx wrote=%d protectionRestored=%d verified=%d\n",
#ifdef FREEDOM_RESTORE_PFAUTH
        "restore",
#else
        "apply",
#endif
        pid, (unsigned long long)addr, wrote, restored,
        readback && !memcmp(got, after, 3));
    fclose(f);
    return wrote && restored && readback && !memcmp(got, after, 3) ? 0 : 8;
}
