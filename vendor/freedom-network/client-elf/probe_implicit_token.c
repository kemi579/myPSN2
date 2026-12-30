#include <ps5/kernel.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>

static pid_t shellui_pid(void) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t size = 0;
    if (sysctl(mib, 4, NULL, &size, NULL, 0) != 0 || !size) return -1;
    size += size / 4;
    uint8_t *buffer = malloc(size);
    if (!buffer) return -1;
    pid_t found = -1;
    if (sysctl(mib, 4, buffer, &size, NULL, 0) == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_proc) <= size;) {
            struct kinfo_proc *info = (struct kinfo_proc *)(buffer + off);
            if (info->ki_structsize <= 0) break;
            if (strcmp(info->ki_comm, "SceShellUI") == 0) {
                if (found > 0) { found = -1; break; }
                found = info->ki_pid;
            }
            off += (size_t)info->ki_structsize;
        }
    }
    free(buffer);
    return found;
}

int main(void) {
    if (((kernel_get_fw_version() >> 16) & 0xffffU) != 0x1360U) return 1;
    FILE *out = fopen("/data/freedom/probe_implicit_token.log", "w");
    if (!out) return 1;
    chmod("/data/freedom/probe_implicit_token.log", 0600);
    pid_t pid = shellui_pid();
    uint32_t handle = 0;
    intptr_t address = 0;
    if (pid > 0 && kernel_dynlib_handle(pid, "libSceNpManager.sprx", &handle) == 0)
        address = kernel_dynlib_dlsym(pid, handle,
            "sceNpManagerIntGetAccessTokenViaImplicitFlow");
    fprintf(out, "pid=%d handle=%u address=0x%llx\n", (int)pid, handle,
            (unsigned long long)(uint64_t)address);
    if (address > 0) {
        uint8_t bytes[64];
        if (kernel_proc_copyout(pid, address, bytes, sizeof(bytes)) == 0) {
            for (size_t i = 0; i < sizeof(bytes); ++i)
                fprintf(out, "%02x%s", bytes[i], i + 1 == sizeof(bytes) ? "\n" : " ");
        } else fprintf(out, "read_failed\n");
    }
    fclose(out);
    return 0;
}
