// Resolve worker-thread entry points in ScePartyDaemon without attaching to it.
// This payload only queries module handles/symbols and reads their first bytes.
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>

static pid_t find_party_daemon(void) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0};
    size_t length = 0;
    if (sysctl(mib, 4, NULL, &length, NULL, 0) != 0 || length == 0)
        return -1;
    length += length / 4;
    uint8_t *entries = malloc(length);
    if (!entries)
        return -1;
    pid_t found = -1;
    if (sysctl(mib, 4, entries, &length, NULL, 0) == 0) {
        for (size_t offset = 0; offset + sizeof(struct kinfo_proc) <= length;) {
            struct kinfo_proc *entry = (struct kinfo_proc *)(entries + offset);
            if (entry->ki_structsize <= 0 ||
                offset + (size_t)entry->ki_structsize > length)
                break;
            if (strcmp(entry->ki_comm, "ScePartyDaemon") == 0) {
                found = entry->ki_pid;
                break;
            }
            offset += (size_t)entry->ki_structsize;
        }
    }
    free(entries);
    return found;
}

static void probe(FILE *log, pid_t pid, uint32_t handle, const char *symbol) {
    intptr_t address = kernel_dynlib_dlsym(pid, handle, symbol);
    if (address <= 0) {
        fprintf(log, "  %-22s unresolved\n", symbol);
        return;
    }
    uint8_t prologue[32] = {0};
    int read_status = mdbg_copyout(pid, address, prologue, sizeof(prologue));
    if (read_status != 0)
        read_status = kernel_proc_copyout(pid, address, prologue, sizeof(prologue));
    fprintf(log, "  %-22s 0x%llx read=%d bytes=",
            symbol, (unsigned long long)(uint64_t)address, read_status);
    if (read_status == 0) {
        for (size_t i = 0; i < sizeof(prologue); ++i)
            fprintf(log, "%02x", prologue[i]);
    }
    fputc('\n', log);
}

int main(void) {
    mkdir("/data/freedom", 0777);
    FILE *log = fopen("/data/freedom/probe_party_daemon_symbols.log", "w");
    if (!log)
        return 1;
    pid_t pid = find_party_daemon();
    fprintf(log, "ScePartyDaemon pid=%d\n", (int)pid);
    if (pid <= 0) {
        fclose(log);
        return 2;
    }

    static const char *modules[] = {
        "libkernel_sys.sprx", "libkernel_web.sprx", "libkernel.sprx",
        "libSceLibcInternal.sprx", NULL
    };
    static const char *symbols[] = {
        "pthread_create", "scePthreadCreate", "pthread_join",
        "scePthreadJoin", "pthread_tryjoin_np", "scePthreadTryjoin",
        "pthread_timedjoin_np", "scePthreadTimedjoin", "pthread_exit",
        "scePthreadExit", NULL
    };
    for (size_t module_index = 0; modules[module_index]; ++module_index) {
        uint32_t handle = 0;
        int status = kernel_dynlib_handle(pid, modules[module_index], &handle);
        fprintf(log, "%s handle_rc=%d handle=%u\n",
                modules[module_index], status, handle);
        if (status != 0)
            continue;
        for (size_t symbol_index = 0; symbols[symbol_index]; ++symbol_index)
            probe(log, pid, handle, symbols[symbol_index]);
    }
    fclose(log);
    return 0;
}
