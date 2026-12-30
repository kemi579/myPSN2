/* Retired NPXS40260 diagnostic for PS5 13.60. Its decrypted Root is blank,
 * no Get Started launch of this app was observed, and the state stub below
 * fails closed. Do not run this as a login implementation.
 */
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <sys/stat.h>
#include <sys/mman.h>

typedef struct {
    int32_t type;
    int32_t target_id;
    int32_t user_id;
    int32_t unk1;
    int32_t unk2;
    int32_t app_id;
    int32_t error_num;
    int32_t unk3;
    uint8_t use_icon_image_uri;
    char message[1024];
    char icon_uri[1024];
    uint8_t unk4[1024];
} SceNotificationRequest;
extern int sceKernelSendNotificationRequest(int, SceNotificationRequest *, size_t, int);
static void ps5_notify(const char *message) {
    SceNotificationRequest req;
    memset(&req, 0, sizeof(req));
    req.target_id = -1;
    snprintf(req.message, sizeof(req.message), "%s", message);
    sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
}

static int has_login_mapping(pid_t pid) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_VMMAP, pid };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) != 0 || !len) return 0;
    uint8_t *maps = malloc(len);
    if (!maps) return 0;
    int found = 0;
    if (sysctl(mib, 4, maps, &len, NULL, 0) == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_vmentry) <= len;) {
            struct kinfo_vmentry *map = (struct kinfo_vmentry *)(maps + off);
            if (map->kve_structsize <= 0) break;
            if (strstr(map->kve_path, "NPXS40260")) { found = 1; break; }
            off += (size_t)map->kve_structsize;
        }
    }
    free(maps);
    return found;
}

static pid_t rnps_login_pid(void) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t len = 0;
    if (sysctl(mib, 4, NULL, &len, NULL, 0) < 0 || !len) return -1;
    len += len / 4;
    uint8_t *buf = malloc(len);
    if (!buf) return -1;
    pid_t found = -1;
    if (sysctl(mib, 4, buf, &len, NULL, 0) == 0) {
        for (size_t off = 0; off + sizeof(struct kinfo_proc) <= len;) {
            struct kinfo_proc *kp = (struct kinfo_proc *)(buf + off);
            if (kp->ki_structsize <= 0) break;
            if (strcmp(kp->ki_comm, "SceRNPSApp") == 0 &&
                has_login_mapping(kp->ki_pid)) {
                found = kp->ki_pid;
                break;
            }
            off += (size_t)kp->ki_structsize;
        }
    }
    free(buf);
    return found;
}

static int read_process(pid_t pid, uint64_t address, void *out, size_t size) {
    return mdbg_copyout(pid, (intptr_t)address, out, size) == 0 ? 0 : -1;
}

static int write_process(pid_t pid, uint64_t address, const void *data, size_t size) {
    uint8_t verify[16];
    /* A rejected size or read failure must never be reported as a patch. The
     * 21-byte state stub below therefore fails closed until this experiment is
     * redesigned around the actual Get Started owner. */
    if (size > sizeof(verify) ||
        read_process(pid, address, verify, size) != 0) return -1;
    if (memcmp(verify, data, size) == 0) return 0;
    uint64_t page = address & ~0x3fffULL;
    if (kernel_set_vmem_protection(pid, (intptr_t)page, 0x4000, 7) != 0) return -1;
    int rc = mdbg_copyin(pid, data, (intptr_t)address, size);
    kernel_set_vmem_protection(pid, (intptr_t)page, 0x4000, PROT_READ | PROT_EXEC);
    if (rc != 0 || read_process(pid, address, verify, size) != 0 ||
        memcmp(verify, data, size) != 0) return -1;
    return 0;
}

/* A function must still have its ordinary frame prologue and must not already
 * be a one-byte return. Exact module/symbol/PID selection is checked by caller. */
static intptr_t guarded_symbol(FILE *log, pid_t pid, uint32_t module, const char *symbol) {
    intptr_t fn = kernel_dynlib_dlsym(pid, module, symbol);
    if (fn <= 0) {
        fprintf(log, "[LOGIN] unresolved %s pid=%d; no write\n", symbol, pid);
        return -1;
    }
    uint8_t before[4] = {0};
    if (read_process(pid, (uint64_t)fn, before, sizeof(before)) != 0) return -1;
    static const uint8_t prologue[3] = { 0x55, 0x48, 0x89 };
    if (memcmp(before, prologue, sizeof(prologue)) != 0) {
        fprintf(log, "[LOGIN] instruction guard mismatch %s @ %p: %02x %02x %02x %02x; no write\n",
                symbol, (void *)fn, before[0], before[1], before[2], before[3]);
        return -1;
    }
    return fn;
}

static int return_success(FILE *log, pid_t pid, intptr_t fn, const char *symbol) {
    const uint8_t success[] = { 0x31, 0xc0, 0xc3 };
    if (write_process(pid, (uint64_t)fn, success, sizeof(success)) != 0) {
        fprintf(log, "[LOGIN] patch/readback failed %s @ %p\n", symbol, (void *)fn);
        return -1;
    }
    fprintf(log, "[LOGIN] %s @ %p guarded return-success installed\n", symbol, (void *)fn);
    return 0;
}

static int return_signed_in(FILE *log, pid_t pid, intptr_t fn) {
    /* Test the required output pointer, store signed-in state 3, return zero. */
    const uint8_t code[] = {
        0x48,0x85,0xf6,0x74,0x0d,0x48,0xb8,0x03,0,0,0,0,0,0,0,
        0x48,0x89,0x06,0x31,0xc0,0xc3
    };
    if (write_process(pid, (uint64_t)fn, code, sizeof(code)) != 0) return -1;
    fprintf(log, "[LOGIN] Freedom signed-in state installed for NPXS40260\n");
    return 0;
}

int main(void) {
    if (((kernel_get_fw_version() >> 16) & 0xffffU) != 0x1360U) {
        ps5_notify("Freedom: unsupported firmware - 13.60 required");
        return 1;
    }
    mkdir("/data/freedom", 0777);
    FILE *log = fopen("/data/freedom/rnps_login_patch.log", "a");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    fprintf(log, "[LOGIN] experimental genuine-NPXS40260 patch; firmware 13.60\n");
    pid_t applied = -1;
    for (int attempt = 0; attempt < 120; attempt++) {
        pid_t pid = rnps_login_pid();
        if (pid > 0 && pid != applied) {
            uint32_t module = 0;
            if (kernel_dynlib_handle(pid, "libSceNpManager.sprx", &module) == 0) {
                /* Do not partially activate: state and Signin must both guard and
                 * read back successfully. Otherwise this launch remains Sony's. */
                intptr_t state = guarded_symbol(log, pid, module, "sceNpManagerIntGetSigninState");
                intptr_t signin = guarded_symbol(log, pid, module, "sceNpManagerIntSignin");
                if (state > 0 && signin > 0 &&
                    return_signed_in(log, pid, state) == 0 &&
                    return_success(log, pid, signin, "sceNpManagerIntSignin") == 0) {
                    applied = pid;
                    ps5_notify("Freedom native login ready - Freedom credentials only");
                    fprintf(log, "[LOGIN] NPXS40260 pid=%d patched; bundle unchanged\n", pid);
                } else {
                    fprintf(log, "[LOGIN] incomplete/mismatched launch pid=%d; retrying next launch\n", pid);
                }
            }
        }
        sleep(1);
    }
    fclose(log);
    return 0;
}
