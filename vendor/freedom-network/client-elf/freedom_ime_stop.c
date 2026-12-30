/* One-shot cleanup for the IME test that blocked in sceImeDialogInit.
 * Refuses to signal a PID that no longer names payload.elf. */
#include <ps5/kernel.h>
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <unistd.h>

int main(void) {
    const pid_t target = 176;
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t size = 0;
    int read_rc = sysctl(mib, 4, NULL, &size, NULL, 0);
    size += size / 4;
    unsigned char *buffer = read_rc == 0 ? malloc(size) : NULL;
    if (!buffer) return 2;
    read_rc = sysctl(mib, 4, buffer, &size, NULL, 0);
    int match = 0;
    if (read_rc == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_proc) <= size;) {
            struct kinfo_proc *info = (struct kinfo_proc *)(void *)(buffer + off);
            if (info->ki_structsize <= 0) break;
            if (info->ki_pid == target &&
                strcmp(info->ki_comm, "payload.elf") == 0) match = 1;
            off += (size_t)info->ki_structsize;
        }
    }
    free(buffer);
    int kill_rc = match ? kill(target, SIGKILL) : -1;
    int error = errno;
    FILE *log = fopen("/data/freedom/ime_stop.log", "w");
    if (log) {
        fprintf(log, "pid=%d read=%d size=%zu match=%d kill=%d errno=%d\n",
                target, read_rc, size, match, kill_rc, error);
        fclose(log);
    }
    return kill_rc == 0 ? 0 : 3;
}
