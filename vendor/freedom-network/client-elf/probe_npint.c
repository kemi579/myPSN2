#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>

static pid_t find_pid(const char *target) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || len == 0) return -1;
    len += len / 4;
    uint8_t *buf = malloc(len);
    if (!buf) return -1;
    pid_t found = -1;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_proc) <= len;) {
            struct kinfo_proc *kp = (struct kinfo_proc *)(buf + off);
            if (kp->ki_structsize <= 0) break;
            if (strcmp(kp->ki_comm, target) == 0) { found = kp->ki_pid; break; }
            off += (size_t)kp->ki_structsize;
        }
    }
    free(buf);
    return found;
}

static int rd(pid_t pid, uint64_t addr, void *buf, size_t len) {
    if (mdbg_copyout(pid, (intptr_t)addr, buf, len) == 0) return 1;
    return kernel_proc_copyout(pid, (intptr_t)addr, buf, len) == 0;
}

int main(void) {
    mkdir("/data/freedom", 0777);
    FILE *f = fopen("/data/freedom/probe_npint.log", "w");
    if (!f) return 1;

    pid_t pid = find_pid("SceShellUI");
    fprintf(f, "SceShellUI pid=%d\n", (int)pid);
    uint32_t h = 0;
    if (pid > 0 && kernel_dynlib_handle(pid, "libSceNpManager.sprx", &h) == 0) {
        static const char *syms[] = {
            "sceNpManagerIntGetSigninState",
            "sceNpManagerIntGetAccountType",
            "sceNpManagerIntGetAccountId",
            "sceNpManagerIntGetOnlineId",
            "sceNpManagerIntGetAccountCountryA",
            "sceNpManagerIntGetAccountLanguageA",
            "sceNpManagerIntGetNpEnv",
            "sceNpManagerIntGetAccountNpEnv",
            "sceNpManagerIntGetPlusMemberType",
            "sceNpManagerIntGetPlusMemberTypeNB",
            "sceNpManagerIntGetVshAccessToken",
            "sceNpManagerIntGetVshAccessTokenWithCheck",
            "sceNpManagerIntGetTitleToken",
            "sceNpManagerIntGetTitleTokenWithCheck",
            "sceNpManagerIntGetBcAccessToken",
            "sceNpManagerIntGetClientCredentialAccessToken",
            "sceNpManagerIntIsSubAccount",
            "sceNpManagerIntIsTemporarySignout",
            "sceNpManagerIntGetAuthServerErrorFlag",
            "sceNpManagerIntCheckNpAvailabilityByPid",
            "sceNpManagerIntPfAuth",
            "sceNpManagerIntGetCachedAccountInfo",
            "sceNpManagerIntGetUserIdByAccountId",
            "sceNpManagerIntGetUserIdByOnlineId",
            "sceNpManagerIntGetAccountCountry",
            "sceNpManagerIntGetAccountLanguage",
            NULL
        };
        for (int i = 0; syms[i]; i++) {
            intptr_t a = kernel_dynlib_dlsym(pid, h, syms[i]);
            fprintf(f, "%-48s 0x%llx", syms[i], (unsigned long long)(uint64_t)a);
            if (a > 0) {
                uint8_t b[24] = {0};
                if (rd(pid, (uint64_t)a, b, sizeof(b))) {
                    fprintf(f, " :");
                    for (int j = 0; j < 24; j++) fprintf(f, " %02x", b[j]);
                }
            }
            fprintf(f, "\n");
        }
    }
    fclose(f);
    return 0;
}
