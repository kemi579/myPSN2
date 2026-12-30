/* One-boot maintenance tool: release the verified old Freedom resident lock. */
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <unistd.h>

int main(void) {
    FILE *log = fopen("/data/freedom/stop_resident_probe.log", "w");
    if (!log) return 1;
    int target = -1;
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t size = 0;
    if (sysctl(mib, 4, NULL, &size, NULL, 0) != 0 || size == 0) {
        fprintf(log, "process inventory unavailable\n");
        fclose(log);
        return 2;
    }
    size += size / 4;
    uint8_t *buffer = malloc(size);
    if (!buffer) { fclose(log); return 2; }
    int matches = 0, self_matches = 0;
    if (sysctl(mib, 4, buffer, &size, NULL, 0) == 0) {
        for (size_t offset = 0; offset + sizeof(struct kinfo_proc) <= size;) {
            struct kinfo_proc *info = (struct kinfo_proc *)(buffer + offset);
            if (info->ki_structsize <= 0 ||
                offset + (size_t)info->ki_structsize > size) break;
            if (strcmp(info->ki_comm, "payload.elf") == 0) {
                matches++;
                if (info->ki_pid == getpid()) self_matches++;
                else target = info->ki_pid;
            }
            offset += (size_t)info->ki_structsize;
        }
    }
    free(buffer);
    if (matches != 2 || self_matches != 1 || target <= 0 ||
        getpid() == target) {
        /* The probe itself is also a payload.elf while loaded. */
        fprintf(log, "resident identity mismatch matches=%d target=%d self=%d\n",
                matches, target, self_matches);
        fclose(log);
        return 2;
    }
    int result = kill(target, SIGTERM);
    fprintf(log, "verified resident pid=%d signal_result=%d\n", target, result);
    fclose(log);
    return result == 0 ? 0 : 3;
}
