// Read-only 13.60 login route discovery. Never writes another process.
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/user.h>

static pid_t find_pid(const char *name) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) != 0 || !len) return -1;
    len += len / 4;
    uint8_t *entries = malloc(len);
    if (!entries) return -1;
    pid_t result = -1;
    if (sysctl(mib, 4, entries, &len, NULL, 0) == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_proc) <= len;) {
            struct kinfo_proc *process = (struct kinfo_proc *)(entries + off);
            if (process->ki_structsize <= 0) break;
            if (strcmp(process->ki_comm, name) == 0) {
                result = process->ki_pid;
                break;
            }
            off += (size_t)process->ki_structsize;
        }
    }
    free(entries);
    return result;
}

static int read_remote(pid_t pid, uint64_t address, void *data, size_t len) {
    if (mdbg_copyout(pid, (intptr_t)address, data, len) == 0) return 1;
    return kernel_proc_copyout(pid, (intptr_t)address, data, len) == 0;
}

static void scan_process(FILE *log, const char *name) {
    static const char *needles[] = {
        "cdlg:loginmgr", "rnps-loginmgr-dialog", "NPXS40260"
    };
    enum { CHUNK = 16384, OVERLAP = 31, MAX_MAP = 64 * 1024 * 1024 };
    pid_t pid = find_pid(name);
    fprintf(log, "%s pid=%d\n", name, (int)pid);
    if (pid <= 0) return;

    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) != 0 || !len) return;
    len += len / 4;
    uint8_t *maps = malloc(len);
    uint8_t *window = malloc(CHUNK + OVERLAP);
    if (!maps || !window) {
        free(window);
        free(maps);
        return;
    }
    size_t total_scanned = 0;
    if (sysctl(mib, 4, maps, &len, NULL, 0) == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_vmentry) <= len;) {
            struct kinfo_vmentry *map = (struct kinfo_vmentry *)(maps + off);
            if (map->kve_structsize <= 0) break;
            uint64_t start = (uint64_t)map->kve_start;
            uint64_t end = (uint64_t)map->kve_end;
            size_t size = end > start && end - start <= MAX_MAP ? (size_t)(end - start) : 0;
            /* Backed maps plus bounded, non-executable heap maps only. The
             * route can be materialized from urlconfig at runtime. */
            int eligible = map->kve_path[0] ||
                (!(map->kve_protection & KVME_PROT_EXEC) && size <= 16 * 1024 * 1024);
            if (size && eligible && total_scanned < 256 * 1024 * 1024 &&
                (map->kve_protection & KVME_PROT_READ)) {
                total_scanned += size;
                size_t matched = 0;
                for (size_t pos = 0; pos < size && matched < 16;) {
                    size_t amount = size - pos < CHUNK + OVERLAP ? size - pos : CHUNK + OVERLAP;
                    if (!read_remote(pid, start + pos, window, amount)) break;
                    for (size_t n = 0; n < sizeof(needles) / sizeof(needles[0]); n++) {
                        size_t length = strlen(needles[n]);
                        for (size_t i = 0; i + length <= amount && i < CHUNK; i++) {
                            if (memcmp(window + i, needles[n], length) != 0) continue;
                            fprintf(log, "  match=%s address=0x%llx map_start=0x%llx offset=0x%llx protection=0x%x path=%s\n",
                                needles[n], (unsigned long long)(start + pos + i),
                                (unsigned long long)start, (unsigned long long)map->kve_offset,
                                map->kve_protection, map->kve_path);
                            if (++matched >= 16) break;
                        }
                    }
                    pos += CHUNK;
                }
            }
            off += (size_t)map->kve_structsize;
        }
    }
    free(window);
    free(maps);
}

int main(void) {
    if (((kernel_get_fw_version() >> 16) & 0xffffU) != 0x1360U) {
        fprintf(stderr, "Freedom: unsupported firmware - 13.60 required\n");
        return 1;
    }
    mkdir("/data/freedom", 0700);
    FILE *log = fopen("/data/freedom/login_route_probe.log", "w");
    if (!log) return 2;
    setvbuf(log, NULL, _IONBF, 0);
    scan_process(log, "SceShellCore");
    scan_process(log, "SceShellUI");
    fclose(log);

    /* Development-only report return to the directly connected workstation.
     * The file contains route labels, addresses, and module paths only. */
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd >= 0) {
        struct sockaddr_in peer;
        memset(&peer, 0, sizeof(peer));
        peer.sin_family = AF_INET;
        peer.sin_port = htons(9099);
        peer.sin_addr.s_addr = inet_addr("192.0.2.101");
        if (connect(fd, (struct sockaddr *)&peer, sizeof(peer)) == 0) {
            log = fopen("/data/freedom/login_route_probe.log", "r");
            if (log) {
                char buffer[512];
                size_t count;
                while ((count = fread(buffer, 1, sizeof(buffer), log)) != 0)
                    (void)send(fd, buffer, count, 0);
                fclose(log);
            }
        }
        close(fd);
    }
    return 0;
}
