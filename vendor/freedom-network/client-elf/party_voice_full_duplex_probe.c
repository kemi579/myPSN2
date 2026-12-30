/*
 * Experimental FW 13.60 duplex probe with dynamic PartyDaemon PID and base.
 * The worker runs AudioIn/AudioOut in ScePartyDaemon without Party2/RTC.
 * This installer sends microphone PCM to a PC LAN bridge and receives playback;
 * it is not a direct-to-VPS client or a releasable voice implementation.
 */
#include <ps5/kernel.h>
#include <sys/ptrace.h>
#include <sys/syscall.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <sys/mman.h>
#include <signal.h>
#include <unistd.h>
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <poll.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>

extern long __syscall(long number, ...);
extern int sceNetInit(void);
extern int sceNetSocket(const char *, int, int, int);
extern int sceNetConnect(int, const struct sockaddr *, unsigned int);
extern int sceNetRecv(int, void *, size_t, int);
extern int sceNetSend(int, const void *, size_t, int);
extern int sceNetSocketClose(int);
extern int sceNetSetsockopt(int, int, int, const void *, unsigned int);
extern int sceUserServiceInitialize(const void *);
extern int sceUserServiceGetForegroundUser(int32_t *);

#define PARTY_THREAD_OFFSET 0x14C10ULL
#define MIC_MAP_SIZE 0x20000U
#define MIC_IMAGE_SIZE 0x2000U
#define MIC_CODE_SIZE_MAX 0xC00U
#define MIC_SENTINEL_OFFSET 0xC00U
#define MIC_SHARED_OFFSET 0x1000U
#define MIC_THREAD_SLOT_OFFSET 0x1800U
#define MIC_NAME_OFFSET 0x1840U
#define MIC_LOAD_RESULT_OFFSET 0x1880U
#define MIC_LOAD_PATH_OFFSET 0x1900U
#define MIC_READ_GRAINS 1500U /* eight seconds of native loopback. */
#define MIC_MAGIC 0x4D494C50U
#define MIC_VERSION 1U

#include "party_voice_full_duplex_worker_data.h"

enum mic_install_result {
    MIC_INSTALLED = 0,
    MIC_REJECTED = -1,
    MIC_PRELAUNCH_FAILED = -2,
    MIC_LAUNCH_AMBIGUOUS = -3,
};

/* Keep this layout identical to party_voice_full_duplex_worker.S. */
struct mic_shared {
    uint32_t magic, version;
    uint64_t in_init, in_open, in_input, in_close;
    uint64_t out_init, out_open, out_output, out_set_volume, out_close;
    uint32_t state, stage;
    int32_t in_init_error, in_open_error, in_read_error, in_close_error;
    int32_t out_init_error, out_open_error, out_output_error, out_close_error;
    int32_t in_handle, out_handle;
    uint32_t grains_read, peak;
    int32_t volume[2];
    volatile uint32_t capture_ready, playback_ready, done;
    int32_t user_id;
    uint32_t max_grains; /* zero runs until done; diagnostics use a finite cap */
    uint32_t capture_timeout;
    uint8_t reserved[88];
    uint8_t capture_pcm[512];
    uint8_t playback_pcm[1024];
};
_Static_assert(sizeof(struct mic_shared) == 1792, "loopback shared ABI changed");
_Static_assert(MIC_SHARED_OFFSET + sizeof(struct mic_shared) <= MIC_THREAD_SLOT_OFFSET,
               "thread handle overlaps audio buffers");
_Static_assert(MIC_LOAD_PATH_OFFSET + sizeof("/system/common/lib/libSceAudioIn.sprx") <=
               MIC_IMAGE_SIZE, "loader path exceeds initial image");
_Static_assert(offsetof(struct mic_shared, state) == 80, "worker state ABI changed");
_Static_assert(offsetof(struct mic_shared, capture_ready) == 144, "capture flag ABI changed");
_Static_assert(offsetof(struct mic_shared, playback_ready) == 148, "playback flag ABI changed");
_Static_assert(offsetof(struct mic_shared, done) == 152, "stop flag ABI changed");
_Static_assert(offsetof(struct mic_shared, user_id) == 156, "user ID ABI changed");
_Static_assert(offsetof(struct mic_shared, max_grains) == 160, "grain limit ABI changed");
_Static_assert(offsetof(struct mic_shared, capture_timeout) == 164, "watchdog ABI changed");
_Static_assert(offsetof(struct mic_shared, capture_pcm) == 256, "capture PCM ABI changed");
_Static_assert(offsetof(struct mic_shared, playback_pcm) == 768, "playback PCM ABI changed");
_Static_assert(sizeof(party_voice_full_duplex_worker) <= MIC_CODE_SIZE_MAX,
               "raw microphone worker exceeds its code page allocation");

static const uint8_t thread_head[24] = {
    0x55,0x48,0x89,0xe5,0x45,0x31,0xc9,0xe8,
    0xa4,0x2f,0xff,0xff,0x8d,0x88,0x00,0x00,
    0x02,0x80,0x85,0xc0,0x0f,0x45,0xc1,0x5d,
};
static const char worker_name[] = "FreedomVoiceDx";
static const char audio_path[] = "/system/common/lib/libSceAudioIn.sprx";
static bool ptrace_credential_restore_failed;

static int read_bytes(pid_t pid, uint64_t address, void *out, size_t size) {
    return kernel_proc_copyout(pid, (intptr_t)address, out, size);
}

static int expect_bytes(pid_t pid, uint64_t address,
                        const void *expected, size_t size) {
    uint8_t buffer[256];
    if (size > sizeof(buffer) || read_bytes(pid, address, buffer, size) != 0)
        return -1;
    return memcmp(buffer, expected, size) == 0 ? 0 : -1;
}

static pid_t find_pid_by_name(const char *target) {
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t size = 0;
    if (sysctl(mib, 4, NULL, &size, NULL, 0) != 0 || !size) return -1;
    size += size / 4;
    uint8_t *buffer = malloc(size);
    if (!buffer) return -1;
    pid_t result = -1;
    if (sysctl(mib, 4, buffer, &size, NULL, 0) == 0) {
        size_t offset = 0;
        while (offset + sizeof(struct kinfo_proc) <= size) {
            struct kinfo_proc *info = (struct kinfo_proc *)(buffer + offset);
            if (info->ki_structsize <= 0) break;
            if (strcmp(info->ki_comm, target) == 0) {
                if (result >= 0) { result = -1; break; }
                result = info->ki_pid;
            }
            offset += (size_t)info->ki_structsize;
        }
    }
    free(buffer);
    return result;
}

/* Borrow debugger credentials for exactly one ptrace operation, then restore. */
static long pt(int operation, pid_t pid, void *address, int data) {
    pid_t self = getpid();
    uint64_t old_authid = kernel_get_ucred_authid(self);
    uint8_t old_caps[16], full_caps[16];
    if (!old_authid || kernel_get_ucred_caps(self, old_caps) != 0) return -1;
    memset(full_caps, 0xff, sizeof(full_caps));
    if (kernel_set_ucred_authid(self, 0x4800000000010003ULL) != 0) return -1;
    if (kernel_set_ucred_caps(self, full_caps) != 0) {
        if (kernel_set_ucred_authid(self, old_authid) != 0)
            ptrace_credential_restore_failed = true;
        return -1;
    }
    long value = __syscall(SYS_ptrace, operation, pid, address, data);
    int caps_restore = kernel_set_ucred_caps(self, old_caps);
    int auth_restore = kernel_set_ucred_authid(self, old_authid);
    if (caps_restore != 0 || auth_restore != 0)
        ptrace_credential_restore_failed = true;
    return value;
}

static int wait_stopped(pid_t pid, int *status) {
    for (int i = 0; i < 2500; i++) {
        pid_t got = waitpid(pid, status, WNOHANG);
        if (got == pid) return WIFSTOPPED(*status) ? 0 : -1;
        if (got < 0) return -1;
        usleep(2000);
    }
    return -1;
}

static int pt_io(pid_t pid, uint64_t address, void *buffer,
                 size_t size, int operation) {
    struct ptrace_io_desc descriptor;
    memset(&descriptor, 0, sizeof(descriptor));
    descriptor.piod_op = operation;
    descriptor.piod_offs = (void *)(uintptr_t)address;
    descriptor.piod_addr = buffer;
    descriptor.piod_len = size;
    if (pt(PT_IO, pid, &descriptor, 0) != 0) return -1;
    return descriptor.piod_len == size ? 0 : -1;
}

/* Stop immediately after the syscall instruction, never after the gadget ret. */
static int remote_syscall(pid_t pid, uint64_t gadget, uint64_t number,
                          uint64_t arg0, uint64_t arg1, uint64_t arg2,
                          uint64_t arg3, uint64_t arg4, uint64_t arg5,
                          uint64_t *result, bool *target_stopped) {
    struct reg saved, current;
    if (pt(PT_GETREGS, pid, &saved, 0) != 0) return -1;
    current = saved;
    current.r_rip = (int64_t)gadget;
    current.r_rax = (int64_t)number;
    current.r_rdi = (int64_t)arg0;
    current.r_rsi = (int64_t)arg1;
    current.r_rdx = (int64_t)arg2;
    current.r_r10 = (int64_t)arg3;
    current.r_r8 = (int64_t)arg4;
    current.r_r9 = (int64_t)arg5;
    if (pt(PT_SETREGS, pid, &current, 0) != 0) return -1;
    if (pt(PT_STEP, pid, (void *)1, 0) != 0) {
        *target_stopped = false;
        return -1;
    }
    *target_stopped = false;
    int status = 0;
    if (wait_stopped(pid, &status) != 0) return -1;
    if (WSTOPSIG(status) != SIGTRAP ||
        pt(PT_GETREGS, pid, &current, 0) != 0 ||
        (uint64_t)current.r_rip != gadget + 2 ||
        (uint64_t)current.r_rsp != (uint64_t)saved.r_rsp) {
        return -1;
    }
    *target_stopped = true;
    *result = (uint64_t)current.r_rax;
    bool syscall_failed = (current.r_rflags & 1) != 0;
    if (pt(PT_SETREGS, pid, &saved, 0) != 0) return -1;
    return syscall_failed ? -1 : 0;
}

static int preflight(pid_t pid, uint64_t *thread_function, uint64_t *gadget,
                     uint32_t *kernel_handle, FILE *log) {
    uint32_t firmware = (kernel_get_fw_version() >> 16) & 0xffffU;
    pid_t named_pid = find_pid_by_name("ScePartyDaemon");
    intptr_t actual_base = kernel_dynlib_mapbase_addr(pid, 0);
    fprintf(log, "identity firmware=0x%x named_pid=%d map_base=0x%llx\n",
            firmware, named_pid, (unsigned long long)actual_base);
    if (firmware != 0x1360U || named_pid != pid ||
        actual_base <= 0 || ((uint64_t)actual_base & 0x3fffU) != 0) {
        fprintf(log, "preflight rejected: firmware/PID/eboot identity\n");
        return -1;
    }
    if (kernel_dynlib_handle(pid, "libkernel_sys.sprx", kernel_handle) != 0) {
        fprintf(log, "preflight rejected: libkernel handle\n");
        return -1;
    }
    uint64_t base_kernel = (uint64_t)kernel_dynlib_mapbase_addr(pid, *kernel_handle);
    uint64_t thread = base_kernel + PARTY_THREAD_OFFSET;
    if (!base_kernel ||
        kernel_get_vmem_protection(pid, (intptr_t)thread, sizeof(thread_head)) !=
            PROT_EXEC ||
        expect_bytes(pid, thread, thread_head, sizeof(thread_head)) != 0) {
        fprintf(log, "preflight rejected: scePthreadCreate target\n");
        return -1;
    }
    intptr_t resolved = kernel_dynlib_resolve(pid, 1, "HoLVWNanBBc");
    if (!resolved) resolved = kernel_dynlib_resolve(pid, 0x2001, "HoLVWNanBBc");
    if (resolved <= 0) {
        fprintf(log, "preflight rejected: syscall resolve\n");
        return -1;
    }
    *gadget = (uint64_t)resolved + 0xA;
    static const uint8_t syscall_op[2] = {0x0f, 0x05};
    if (kernel_get_vmem_protection(pid, (intptr_t)*gadget, 16) != PROT_EXEC ||
        expect_bytes(pid, *gadget, syscall_op, sizeof(syscall_op)) != 0) {
        fprintf(log, "preflight rejected: syscall gadget\n");
        return -1;
    }
    *thread_function = thread;
    return 0;
}

static int resolve_audio_symbols(pid_t pid, uint32_t *audio_handle,
                                 struct mic_shared *shared, FILE *log) {
    static const char *const in_names[4] = {
        "sceAudioInInit", "sceAudioInOpen", "sceAudioInInput", "sceAudioInClose"
    };
    static const char *const out_names[5] = {
        "sceAudioOutInit", "sceAudioOutOpen", "sceAudioOutOutput",
        "sceAudioOutSetVolume", "sceAudioOutClose"
    };
    uint64_t addresses[9];
    uint32_t out_handle;
    if (kernel_dynlib_handle(pid, "libSceAudioIn.sprx", audio_handle) != 0 ||
        kernel_dynlib_handle(pid, "libSceAudioOut.sprx", &out_handle) != 0)
        return -1;
    for (size_t i = 0; i < 4; ++i) {
        intptr_t p = kernel_dynlib_dlsym(pid, *audio_handle, in_names[i]);
        if (p <= 0 || kernel_get_vmem_protection(pid, p, 1) != PROT_EXEC) return -1;
        addresses[i] = (uint64_t)p;
    }
    for (size_t i = 0; i < 5; ++i) {
        intptr_t p = kernel_dynlib_dlsym(pid, out_handle, out_names[i]);
        if (p <= 0 || kernel_get_vmem_protection(pid, p, 1) != PROT_EXEC) return -1;
        addresses[i + 4] = (uint64_t)p;
    }
    shared->in_init = addresses[0]; shared->in_open = addresses[1];
    shared->in_input = addresses[2]; shared->in_close = addresses[3];
    shared->out_init = addresses[4]; shared->out_open = addresses[5];
    shared->out_output = addresses[6]; shared->out_set_volume = addresses[7];
    shared->out_close = addresses[8];
    shared->volume[0] = shared->volume[1] = 32767;
    fprintf(log, "AudioIn/AudioOut symbols resolved and RX-verified\n");
    return 0;
}


static int install_worker(FILE *log, pid_t *out_pid, uint64_t *out_map,
                          uint32_t max_grains) {
    uint64_t thread_function = 0, gadget = 0;
    uint32_t kernel_handle = 0, audio_handle = 0;
    const pid_t pid = find_pid_by_name("ScePartyDaemon");
    if (pid <= 0 || preflight(pid, &thread_function, &gadget, &kernel_handle, log) != 0)
        return MIC_REJECTED;

    uint64_t map = 0;
    bool attached = false, stopped = false, have_regs = false;
    bool launched = false, rollback_clean = true;
    struct reg original_regs, call_regs;
    int answer = MIC_PRELAUNCH_FAILED;
    int status = 0;
    ptrace_credential_restore_failed = false;

    if (pt(PT_ATTACH, pid, NULL, 0) != 0) {
        if (ptrace_credential_restore_failed) return MIC_LAUNCH_AMBIGUOUS;
        return answer;
    }
    attached = true;
    if (wait_stopped(pid, &status) != 0) goto cleanup;
    stopped = true;
    if (WSTOPSIG(status) != SIGSTOP ||
        pt(PT_GETREGS, pid, &original_regs, 0) != 0) {
        stopped = false;
        goto cleanup;
    }
    have_regs = true;
    if (ptrace_credential_restore_failed) goto cleanup;

    uint64_t second_thread = 0, second_gadget = 0;
    uint32_t second_kernel = 0;
    if (preflight(pid, &second_thread, &second_gadget, &second_kernel, log) != 0 ||
        second_thread != thread_function || second_gadget != gadget ||
        second_kernel != kernel_handle) goto cleanup;

    uint64_t raw = 0;
    int mmap_status = remote_syscall(pid, gadget, SYS_mmap, 0, MIC_MAP_SIZE,
                       PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON,
                       (uint64_t)-1, 0, &raw, &stopped);
    fprintf(log, "remote mmap status=%d raw=0x%llx stopped=%d\n",
            mmap_status, (unsigned long long)raw, stopped);
    if (mmap_status != 0 ||
        !raw || raw == UINT64_MAX || raw % 0x4000 != 0) goto cleanup;
    map = raw;
    if (ptrace_credential_restore_failed ||
        kernel_get_vmem_protection(pid, (intptr_t)map, MIC_MAP_SIZE) !=
            (PROT_READ | PROT_WRITE)) {
        fprintf(log, "mapped memory protection verification failed\n");
        goto cleanup;
    }
    fprintf(log, "private mapping created map=0x%llx\n",
            (unsigned long long)map);

    uint8_t *image = calloc(1, MIC_IMAGE_SIZE);
    if (!image) { fprintf(log, "private image allocation failed\n"); goto cleanup; }
    memcpy(image, party_voice_full_duplex_worker, sizeof(party_voice_full_duplex_worker));
    image[MIC_SENTINEL_OFFSET] = 0xCC;
    struct mic_shared shared;
    memset(&shared, 0, sizeof(shared));
    shared.magic = MIC_MAGIC;
    shared.version = MIC_VERSION;
    shared.in_handle = -1;
    shared.out_handle = -1;
    shared.max_grains = max_grains;
    int user_init = sceUserServiceInitialize(NULL);
    int user_get = sceUserServiceGetForegroundUser(&shared.user_id);
    if (user_get != 0 || shared.user_id < 0) {
        fprintf(log, "foreground user unavailable init=0x%x get=0x%x id=%d\n",
                (unsigned)user_init, (unsigned)user_get, shared.user_id);
        free(image);
        goto cleanup;
    }
    memcpy(image + MIC_SHARED_OFFSET, &shared, sizeof(shared));
    memcpy(image + MIC_NAME_OFFSET, worker_name, sizeof(worker_name));
    memcpy(image + MIC_LOAD_PATH_OFFSET, audio_path, sizeof(audio_path));
    uint64_t sentinel = map + MIC_SENTINEL_OFFSET;
    uint64_t call_sp = map + MIC_MAP_SIZE - 8;
    int image_write = pt_io(pid, map, image, MIC_IMAGE_SIZE, PIOD_WRITE_D);
    int stack_write = image_write == 0 ?
        pt_io(pid, call_sp, &sentinel, sizeof(sentinel), PIOD_WRITE_D) : -1;
    fprintf(log, "private writes image=%d stack=%d\n", image_write, stack_write);
    if (image_write != 0 || stack_write != 0) {
        free(image);
        goto cleanup;
    }
    uint8_t *verify = malloc(MIC_IMAGE_SIZE);
    int image_read = !verify ? -1 :
        pt_io(pid, map, verify, MIC_IMAGE_SIZE, PIOD_READ_D);
    int image_compare = image_read == 0 ? memcmp(verify, image, MIC_IMAGE_SIZE) : -1;
    fprintf(log, "private readback read=%d compare=%d\n", image_read, image_compare);
    if (!verify || image_read != 0 || image_compare != 0) {
        free(verify);
        free(image);
        goto cleanup;
    }
    free(verify);
    free(image);

    /* This anonymous mapping remains one VM entry on the target. Keep the
     * short-lived private probe mapping RWX so its shared status stays writable. */
    int protect_status = kernel_set_vmem_protection(
        pid, (intptr_t)map, MIC_MAP_SIZE, PROT_READ | PROT_WRITE | PROT_EXEC);
    int mapping_protection = kernel_get_vmem_protection(
        pid, (intptr_t)map, MIC_MAP_SIZE);
    fprintf(log, "protection set=%d mapping=%d\n",
            protect_status, mapping_protection);
    if (protect_status != 0 || mapping_protection !=
        (PROT_READ | PROT_WRITE | PROT_EXEC)) goto cleanup;

    /* Prefer an existing module. Only if absent, invoke target load_prx once. */
    if (kernel_dynlib_handle(pid, "libSceAudioIn.sprx", &audio_handle) != 0) {
        uint64_t load_prx = (uint64_t)kernel_dynlib_dlsym(
            pid, kernel_handle, "__sys_dynlib_load_prx");
        const char *load_name = "__sys_dynlib_load_prx";
        if (!load_prx ||
            kernel_get_vmem_protection(pid, (intptr_t)load_prx, 1) != PROT_EXEC) {
            fprintf(log, "AudioIn is absent and target load_prx is unavailable\n");
            goto cleanup;
        }
        fprintf(log, "AudioIn absent; one remote %s call\n", load_name);
        call_regs = original_regs;
        call_regs.r_rip = (int64_t)load_prx;
        call_regs.r_rsp = (int64_t)call_sp;
        call_regs.r_rdi = (int64_t)(map + MIC_LOAD_PATH_OFFSET);
        call_regs.r_rsi = 0;
        call_regs.r_rdx = (int64_t)(map + MIC_LOAD_RESULT_OFFSET);
        call_regs.r_rcx = 0;
        call_regs.r_r8 = 0;
        call_regs.r_r9 = 0;
        if (pt(PT_SETREGS, pid, &call_regs, 0) != 0) goto cleanup;
        stopped = false;
        if (pt(PT_CONTINUE, pid, (void *)1, 0) != 0) {
            answer = MIC_LAUNCH_AMBIGUOUS;
            goto cleanup;
        }
        if (wait_stopped(pid, &status) != 0) {
            answer = MIC_LAUNCH_AMBIGUOUS;
            goto cleanup;
        }
        stopped = true;
        if (WSTOPSIG(status) != SIGTRAP ||
            pt(PT_GETREGS, pid, &call_regs, 0) != 0 ||
            (uint64_t)call_regs.r_rip != sentinel + 1) {
            stopped = false;
            answer = MIC_LAUNCH_AMBIGUOUS;
            goto cleanup;
        }
        if (call_regs.r_rax != 0) {
            fprintf(log, "remote load_prx returned 0x%llx; no retry attempted\n",
                    (unsigned long long)call_regs.r_rax);
            if (pt(PT_SETREGS, pid, &original_regs, 0) != 0)
                answer = MIC_LAUNCH_AMBIGUOUS;
            goto cleanup;
        }
        if (pt(PT_SETREGS, pid, &original_regs, 0) != 0) {
            answer = MIC_LAUNCH_AMBIGUOUS;
            goto cleanup;
        }
        fprintf(log, "remote load_prx returned zero; a loaded module is not rolled back\n");
    }
    if (resolve_audio_symbols(pid, &audio_handle, &shared, log) != 0 ||
        pt_io(pid, map + MIC_SHARED_OFFSET, &shared, sizeof(shared),
              PIOD_WRITE_D) != 0 ||
        expect_bytes(pid, map + MIC_SHARED_OFFSET, &shared, 160) != 0)
        goto cleanup;

#ifndef FREEDOM_PARTY_AUDIO_DRIVER
    puts("relay microphone echo begins in three seconds; get ready to speak");
    usleep(3000000);
#endif
    /* One scePthreadCreate call on the private stack, with an int3 return. */
    call_regs = original_regs;
    call_regs.r_rip = (int64_t)thread_function;
    call_regs.r_rsp = (int64_t)call_sp;
    call_regs.r_rdi = (int64_t)(map + MIC_THREAD_SLOT_OFFSET);
    call_regs.r_rsi = 0;
    call_regs.r_rdx = (int64_t)map;
    call_regs.r_rcx = (int64_t)(map + MIC_SHARED_OFFSET);
    call_regs.r_r8 = (int64_t)(map + MIC_NAME_OFFSET);
    if (pt(PT_SETREGS, pid, &call_regs, 0) != 0) goto cleanup;
    if (ptrace_credential_restore_failed) goto cleanup;
    launched = true; /* A failed transition can still have started the thread. */
    stopped = false;
    if (pt(PT_CONTINUE, pid, (void *)1, 0) != 0) {
        answer = MIC_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    if (wait_stopped(pid, &status) != 0) {
        answer = MIC_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    stopped = true;
    if (WSTOPSIG(status) != SIGTRAP ||
        pt(PT_GETREGS, pid, &call_regs, 0) != 0 ||
        (uint64_t)call_regs.r_rip != sentinel + 1) {
        stopped = false;
        answer = MIC_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    if (call_regs.r_rax != 0) {
        fprintf(log, "scePthreadCreate returned 0x%llx; no retry attempted\n",
                (unsigned long long)call_regs.r_rax);
        answer = MIC_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    if (pt(PT_SETREGS, pid, &original_regs, 0) != 0) {
        answer = MIC_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    fprintf(log, "microphone worker launched; pid=%d map=0x%llx grains=%u\n",
            pid, (unsigned long long)map, max_grains);
    answer = MIC_INSTALLED;

cleanup:
    if (stopped && !launched) {
        if (map) {
            uint64_t ignored = 0;
            if (remote_syscall(pid, gadget, SYS_munmap, map, MIC_MAP_SIZE,
                               0, 0, 0, 0, &ignored, &stopped) != 0 ||
                ignored != 0) {
                answer = MIC_LAUNCH_AMBIGUOUS;
                rollback_clean = false;
            }
        }
    }
    if (stopped && have_regs && pt(PT_SETREGS, pid, &original_regs, 0) != 0) {
        answer = MIC_LAUNCH_AMBIGUOUS;
        rollback_clean = false;
    }
    if (attached && !stopped) {
        fprintf(log, "installer lost a clean stop; target left attached for inspection\n");
        answer = MIC_LAUNCH_AMBIGUOUS;
    } else if (attached && !rollback_clean) {
        fprintf(log, "rollback incomplete; target left stopped for inspection\n");
        answer = MIC_LAUNCH_AMBIGUOUS;
    } else if (attached && pt(PT_DETACH, pid, (void *)1, 0) != 0) {
        answer = MIC_LAUNCH_AMBIGUOUS;
    }
    if (ptrace_credential_restore_failed) {
        fprintf(log, "installer ptrace credential restoration failed\n");
        answer = MIC_LAUNCH_AMBIGUOUS;
    }
    if (answer != MIC_INSTALLED) return answer;
    *out_pid = pid;
    *out_map = map;
    return MIC_INSTALLED;
}

/* Join the completed remote thread before releasing its executable map. */
static int reclaim_worker(FILE *log, pid_t pid, uint64_t map) {
    uint64_t thread_fn = 0, gadget = 0, thread_handle = 0;
    uint32_t kernel_handle = 0;
    struct mic_shared shared;
    static const uint8_t timed_join_head[] = {0xb8,0x16,0x00,0x00,0x00,0x48,0x85,0xd2};
    int result = -1, status = 0;
    bool attached = false, stopped = false, have_regs = false;
    struct reg saved, call_regs;
    if (pid <= 0 || map < 0x10000 || (map & 0x3fffU) != 0 ||
        preflight(pid, &thread_fn, &gadget, &kernel_handle, log) != 0 ||
        kernel_get_vmem_protection(pid, (intptr_t)map, MIC_MAP_SIZE) !=
            (PROT_READ | PROT_WRITE | PROT_EXEC) ||
        expect_bytes(pid, map, party_voice_full_duplex_worker, 128) != 0 ||
        kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET, &shared,
                            sizeof(shared)) != 0 ||
        shared.magic != MIC_MAGIC || shared.version != MIC_VERSION ||
        shared.state != 2 ||
        kernel_proc_copyout(pid, map + MIC_THREAD_SLOT_OFFSET,
                            &thread_handle, sizeof(thread_handle)) != 0 ||
        thread_handle < 0x10000 ||
        kernel_get_vmem_protection(pid, (intptr_t)thread_handle, 8) !=
            (PROT_READ | PROT_WRITE)) {
        fprintf(log, "reclaim preflight refused pid=%d map=0x%llx\n",
                pid, (unsigned long long)map);
        return -1;
    }
    intptr_t join = kernel_dynlib_dlsym(pid, kernel_handle, "pthread_timedjoin_np");
    if (join <= 0 || kernel_get_vmem_protection(pid, join, 8) != PROT_EXEC ||
        expect_bytes(pid, join, timed_join_head, sizeof(timed_join_head)) != 0)
        return -1;
    struct timespec deadline;
    if (clock_gettime(CLOCK_REALTIME, &deadline) != 0) return -1;
    deadline.tv_sec += 2;
    if (kernel_proc_copyin(pid, &deadline, map + MIC_LOAD_RESULT_OFFSET,
                           sizeof(deadline)) != 0) return -1;
    if (pt(PT_ATTACH, pid, NULL, 0) != 0) return -1;
    attached = true;
    if (wait_stopped(pid, &status) != 0) goto finish;
    stopped = true;
    if (WSTOPSIG(status) != SIGSTOP || pt(PT_GETREGS, pid, &saved, 0) != 0)
        goto finish;
    have_regs = true;
    uint64_t verified_handle = 0;
    if (kernel_proc_copyout(pid, map + MIC_THREAD_SLOT_OFFSET,
                            &verified_handle, 8) != 0 || verified_handle != thread_handle ||
        kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET,
                            &shared, sizeof(shared)) != 0 || shared.state != 2)
        goto finish;
    call_regs = saved;
    call_regs.r_rip = join;
    call_regs.r_rsp = map + MIC_MAP_SIZE - 8;
    call_regs.r_rdi = thread_handle;
    call_regs.r_rsi = 0;
    call_regs.r_rdx = map + MIC_LOAD_RESULT_OFFSET;
    if (pt(PT_SETREGS, pid, &call_regs, 0) != 0) goto finish;
    stopped = false;
    if (pt(PT_CONTINUE, pid, (void *)1, 0) != 0) goto finish;
    if (wait_stopped(pid, &status) != 0) goto finish;
    stopped = true;
    if (WSTOPSIG(status) != SIGTRAP || pt(PT_GETREGS, pid, &call_regs, 0) != 0 ||
        (uint64_t)call_regs.r_rip != map + MIC_SENTINEL_OFFSET + 1)
        goto finish;
    fprintf(log, "timed_join_return=%lld\n", (long long)call_regs.r_rax);
    if (pt(PT_SETREGS, pid, &saved, 0) != 0) goto finish;
    have_regs = false;
    if (call_regs.r_rax != 0) goto finish;
    uint64_t unmapped = UINT64_MAX;
    if (remote_syscall(pid, gadget, SYS_munmap, map, MIC_MAP_SIZE,
                       0, 0, 0, 0, &unmapped, &stopped) != 0 || unmapped != 0)
        goto finish;
    fprintf(log, "unmap_result=%llu\n", (unsigned long long)unmapped);
    result = 0;
finish:
    if (attached && stopped && have_regs) (void)pt(PT_SETREGS, pid, &saved, 0);
    if (attached && stopped) {
        int detach = pt(PT_DETACH, pid, (void *)1, 0);
        fprintf(log, "detach=%d\n", detach);
        if (detach != 0) result = -1;
    } else if (attached) {
        fprintf(log, "target stop lost; debugger inspection required\n");
        result = -1;
    }
    if (ptrace_credential_restore_failed) result = -1;
    fprintf(log, "reclaim_result=%d\n", result);
    return result;
}

#ifndef FREEDOM_PARTY_AUDIO_DRIVER
static int run_pc_bridge(FILE *log, pid_t pid, uint64_t map) {
    /* The native 48 kHz grain cadence bounds normal capture to about two sec. */
    uint32_t sent_frames = 0, received_frames = 0;
    int socket = -1;
    if (sceNetInit() == 0)
        socket = sceNetSocket("freedom_voice_duplex", AF_INET, SOCK_STREAM, 0);
    if (socket >= 0) {
        struct sockaddr_in bridge;
        memset(&bridge, 0, sizeof(bridge));
        bridge.sin_family = AF_INET; bridge.sin_port = htons(19210);
        bridge.sin_addr.s_addr = inet_addr("192.0.2.101");
        if (sceNetConnect(socket, (const struct sockaddr *)&bridge, sizeof(bridge)) == 0) {
            int16_t native[1024], wire[320];
            uint8_t rx_frame[1024];
            size_t rx_offset = 0;
            int stop = 0;
            for (int grain = 0; grain < 1500 && !stop; ++grain) {
                int have_capture = 0;
                for (int wait = 0; wait < 15000 && !stop && !have_capture; ++wait) {
                    uint32_t capture_ready = 0, playback_ready = 1;
                    kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET + 144, &capture_ready, 4);
                    kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET + 148, &playback_ready, 4);
                    have_capture = capture_ready != 0;
                    if (rx_offset == sizeof(rx_frame) && !playback_ready) {
                        if (kernel_proc_copyin(pid, rx_frame, map + MIC_SHARED_OFFSET + 768, 1024) != 0) {
                            stop = 1; break;
                        }
                        uint32_t ready = 1;
                        kernel_proc_copyin(pid, &ready, map + MIC_SHARED_OFFSET + 148, 4);
                        ++received_frames;
                        rx_offset = 0;
                    }
                    if (rx_offset < sizeof(rx_frame)) {
                        struct pollfd pfd = { .fd = socket, .events = POLLIN };
                        if (poll(&pfd, 1, 1) > 0 && (pfd.revents & POLLIN)) {
                            int n = sceNetRecv(socket, rx_frame + rx_offset,
                                               sizeof(rx_frame) - rx_offset, 0);
                            if (n <= 0) { stop = 1; break; }
                            rx_offset += (size_t)n;
                        }
                    } else usleep(1000);
                }
                if (!have_capture || kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET + 256,
                        (uint8_t *)native + (grain % 4) * 512, 512) != 0) break;
                uint32_t clear = 0;
                kernel_proc_copyin(pid, &clear, map + MIC_SHARED_OFFSET + 144, 4);
                if (grain % 4 != 3) continue;
                /* Diagnostic 1024->320 mapping speeds 21.33 ms of capture into
                 * 20 ms of wire audio. Production must use a continuous 3:1
                 * resampler and carry source samples across grains. */
                for (int i = 0; i < 320; ++i) wire[i] = native[(i * 1024) / 320];
                size_t offset = 0;
                while (offset < 640) {
                    struct pollfd tx = { .fd = socket, .events = POLLOUT };
                    if (poll(&tx, 1, 20) <= 0 || !(tx.revents & POLLOUT)) {
                        stop = 1;
                        break;
                    }
                    int n = sceNetSend(socket, (uint8_t *)wire + offset, 640 - offset, 0);
                    if (n <= 0) { stop = 1; break; }
                    offset += (size_t)n;
                }
                if (offset == 640) ++sent_frames;
            }
        }
    }
    uint32_t done = 1;
    kernel_proc_copyin(pid, &done, map + MIC_SHARED_OFFSET + 152, 4);
    if (socket >= 0) sceNetSocketClose(socket);
    printf("relay microphone frames sent=%u received=%u\n", sent_frames, received_frames);
    usleep(1000000);
    struct mic_shared result;
    memset(&result, 0, sizeof(result));
    int copy_status = kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET,
                                          &result, sizeof(result));
    printf("party loopback: copyout=%d state=%u stage=%u grains=%u peak=%u\n",
           copy_status, result.state, result.stage, result.grains_read, result.peak);
    printf("input init/open/read/close=0x%08x/0x%08x/0x%08x/0x%08x output init/open/write/close=0x%08x/0x%08x/0x%08x/0x%08x\n",
           (uint32_t)result.in_init_error, (uint32_t)result.in_open_error,
           (uint32_t)result.in_read_error, (uint32_t)result.in_close_error,
           (uint32_t)result.out_init_error, (uint32_t)result.out_open_error,
           (uint32_t)result.out_output_error, (uint32_t)result.out_close_error);
    fprintf(log, "copyout=%d state=%u stage=%u grains=%u peak=%u\n",
            copy_status, result.state, result.stage, result.grains_read, result.peak);
    bool in_init_ok = result.in_init_error == 0 || result.in_init_error == (int32_t)0x8026000c || result.in_init_error == (int32_t)0x8026000e;
    bool out_init_ok = result.out_init_error == 0 || result.out_init_error == (int32_t)0x8026000c || result.out_init_error == (int32_t)0x8026000e;
    if (copy_status != 0 || result.magic != MIC_MAGIC || result.version != MIC_VERSION ||
        result.state != 2 || !in_init_ok || !out_init_ok || result.in_open_error < 0 ||
        result.out_open_error < 0 || result.in_read_error != 256 ||
        result.out_output_error != 256 || result.in_close_error != 0 ||
        result.out_close_error != 0 || result.grains_read != MIC_READ_GRAINS)
        return MIC_LAUNCH_AMBIGUOUS;
    return MIC_INSTALLED;
}

int main(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    FILE *log = fopen("/data/freedom/party_voice_full_duplex_probe.log", "w");
    if (!log) {
        puts("cannot open party microphone probe log");
        return 1;
    }
    setvbuf(log, NULL, _IONBF, 0);
    puts("experimental Party duplex probe via PC LAN bridge; no Party2/RTC");
    fprintf(log, "experimental Party duplex probe; dynamic pid and eboot base\n");
    pid_t pid = -1;
    uint64_t map = 0;
    int result = install_worker(log, &pid, &map, MIC_READ_GRAINS);
    if (result == MIC_INSTALLED) result = run_pc_bridge(log, pid, map);
    if (pid > 0 && map && reclaim_worker(log, pid, map) != 0)
        result = MIC_LAUNCH_AMBIGUOUS;
    printf("party microphone installer result=%d\n", result);
    fprintf(log, "party microphone installer result=%d\n", result);
    fclose(log);
    return result == MIC_INSTALLED ? 0 : 1;
}
#endif
