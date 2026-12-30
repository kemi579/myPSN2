// Diagnostic only: list process IDs/names; does not signal or modify processes.
#include <ps5/kernel.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <string.h>
#include <unistd.h>
#include <sys/types.h>
#include <sys/sysctl.h>
#include <sys/user.h>

int main(void) {
    FILE *log = fopen("/data/freedom/voice_audio_processes.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t length = 0;
    if (sysctl(mib, 4, NULL, &length, NULL, 0) < 0 || !length) return 2;
    length += length / 4;
    uint8_t *entries = malloc(length);
    if (!entries) return 3;
    if (sysctl(mib, 4, entries, &length, NULL, 0) < 0) return 4;
    for (size_t offset = 0; offset + sizeof(struct kinfo_proc) <= length;) {
        struct kinfo_proc *process = (struct kinfo_proc *)(entries + offset);
        if (process->ki_structsize <= 0) break;
        printf("pid=%d ppid=%d name=%s\n", process->ki_pid,
               process->ki_ppid, process->ki_comm);
        fprintf(log, "pid=%d ppid=%d name=%s\n", process->ki_pid,
                process->ki_ppid, process->ki_comm);
        if (strcmp(process->ki_comm, "ScePartyDaemon") == 0) {
            intptr_t base = kernel_dynlib_mapbase_addr(process->ki_pid, 0);
            printf("Party identity pid=%d eboot=0x%llx\n", process->ki_pid,
                   (unsigned long long)base);
            fprintf(log, "Party identity pid=%d eboot=0x%llx\n", process->ki_pid,
                    (unsigned long long)base);
        }
        offset += (size_t)process->ki_structsize;
    }
    free(entries);
    fclose(log);
    return 0;
}
