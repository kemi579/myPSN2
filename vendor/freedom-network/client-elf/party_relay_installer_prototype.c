/* Compile-only FW 13.60 PartyDaemon relay installer prototype.
 *
 * There is deliberately no main() and no deployable ELF in this file. A
 * caller must supply a builder-validated event and fresh live graph. This
 * code has never run on a PS5. See docs/PROTOCOL-NOTES.md for the retained research summary.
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

extern long __syscall(long number, ...);

#define RELAY_MAP_SIZE 0x20000U
#define RELAY_DATA_SIZE 0x4000U
#define RELAY_CAVE_OFFSET 0x8A70ECULL
#define RELAY_CAVE_END_OFFSET 0x8A8000ULL
#define RELAY_GOT_OFFSET 0xB62E00ULL
#define RELAY_DECODER_OFFSET 0x622020ULL
#define RELAY_E2E_RECEIVE_OFFSET 0x624070ULL
#define RELAY_VOICE_ACTIVATION_OFFSET 0x2CE050ULL
#define RELAY_CONNECTION_OFFSET 0x2D1AB0ULL
#define RELAY_VTABLE_OFFSET 0xB1E038ULL
#define RELAY_THREAD_OFFSET 0x14C10ULL
#define RELAY_CODE_MAX 0xB4U
#define RELAY_SENTINEL_OFFSET 0xC0U

enum relay_install_result {
    RELAY_INSTALLED = 0,
    RELAY_REJECTED = -1,
    RELAY_PRELAUNCH_FAILED = -2,
    RELAY_LAUNCH_AMBIGUOUS = -3,
};

struct relay_install_config {
    pid_t pid;
    uint64_t eboot_base;
    uint64_t code_address;
    uint64_t listener;
    uint64_t parent;
    uint64_t session_object;
    uint64_t group;
    uint64_t local_peer;
    uint64_t remote_peer; /* nonzero only for an update to an inactive remote */
    uint64_t remote_connection;
    uint64_t local_account_id;
    uint64_t remote_account_id;
    char context_id[37];
    char session_id[37];
    const uint8_t *code;
    size_t code_length;
    const char *body_json;
    size_t body_length;
    bool smoke_only; /* state 2: worker returns without calling decoder */
    bool activate_remote; /* one-shot native 0 -> 1 voice activation callback */
    bool direct_connect; /* diagnostic call on an existing remote connection */
    bool custom_message; /* deliver through sequenced customMessage instead */
    bool direct_e2e; /* one synchronous concrete E2E receive; status in frame */
    uint32_t e2e_type, e2e_sequence;
    const uint8_t *e2e_body;
    size_t e2e_body_length;
    const uint8_t *e2e_program; /* 0x100-byte native token slots */
    size_t e2e_program_count;
    bool reuse_code; /* exact existing RX trampoline and sentinel; new data map */
};

struct relay_frame {
    uint32_t magic, version;
    uint64_t decoder, listener, to_peer, from_peer, context, topic, json, json_len;
    uint32_t state, pad;
};
_Static_assert(sizeof(struct relay_frame) == 80, "relay frame ABI changed");

static const uint8_t before_cave[16] = {
    0x75,0xf2,0x48,0x83,0xc4,0x08,0x5b,0x5d,
    0xc6,0x05,0x35,0x0f,0x2c,0x00,0x01,0xc3,
};
static const uint8_t decoder_head[16] = {
    0x55,0x48,0x89,0xe5,0x41,0x57,0x41,0x56,
    0x41,0x55,0x41,0x54,0x53,0x48,0x81,0xec,
};
static const uint8_t e2e_receive_head[18] = {
    0x55,0x48,0x89,0xe5,0x41,0x57,0x41,0x56,
    0x41,0x55,0x41,0x54,0x53,0x48,0x81,0xec,0x98,0x00,
};
static const uint8_t voice_activation_head[17] = {
    0x55,0x48,0x89,0xe5,0x41,0x57,0x41,0x56,
    0x41,0x55,0x41,0x54,0x53,0x48,0x83,0xec,0x38,
};
static const uint8_t connection_head[18] = {
    0x55,0x48,0x89,0xe5,0x41,0x57,0x41,0x56,
    0x41,0x55,0x41,0x54,0x53,0x48,0x81,0xec,0x48,0x01,
};
static const uint8_t thread_head[24] = {
    0x55,0x48,0x89,0xe5,0x45,0x31,0xc9,0xe8,
    0xa4,0x2f,0xff,0xff,0x8d,0x88,0x00,0x00,
    0x02,0x80,0x85,0xc0,0x0f,0x45,0xc1,0x5d,
};
static const char topic[] = "psn:sessionManager:sys:v2:ps:members:created";
static const char custom_topic[] = "psn:sessionManager:sys:v2:ps:customMessage:created";
static const char worker_name[] = "FreedomRelay";
static bool ptrace_credential_restore_failed;

static int read_bytes(pid_t pid, uint64_t address, void *out, size_t size) {
    return kernel_proc_copyout(pid, (intptr_t)address, out, size);
}
static int read_u64(pid_t pid, uint64_t address, uint64_t *out) {
    return read_bytes(pid, address, out, sizeof(*out));
}
static int expect_bytes(pid_t pid, uint64_t address, const void *expected, size_t size) {
    uint8_t buffer[256];
    if (size > sizeof(buffer) || read_bytes(pid, address, buffer, size) != 0) return -1;
    return memcmp(buffer, expected, size) == 0 ? 0 : -1;
}
static int expect_zeros(pid_t pid, uint64_t address, size_t size) {
    uint8_t buffer[256];
    while (size) {
        size_t n = size < sizeof(buffer) ? size : sizeof(buffer);
        if (read_bytes(pid, address, buffer, n) != 0) return -1;
        for (size_t i = 0; i < n; i++) if (buffer[i] != 0) return -1;
        address += n;
        size -= n;
    }
    return 0;
}

static bool contains_text(const char *haystack, size_t haystack_length,
                          const char *needle) {
    const size_t needle_length = strlen(needle);
    if (needle_length > haystack_length) return false;
    for (size_t i = 0; i <= haystack_length - needle_length; i++) {
        if (memcmp(haystack + i, needle, needle_length) == 0) return true;
    }
    return false;
}

static uint64_t fnv1a64(const uint8_t *bytes, size_t size) {
    uint64_t hash = 2000000000000000001ULL;
    for (size_t i = 0; i < size; i++) {
        hash ^= bytes[i];
        hash *= 1099511628211ULL;
    }
    return hash;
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
                if (result >= 0) { result = -1; break; } /* ambiguous PID */
                result = info->ki_pid;
            }
            offset += (size_t)info->ki_structsize;
        }
    }
    free(buffer);
    return result;
}

/* From a separate payload, temporarily use SCE debugger credentials for one
 * ptrace operation, restoring authid and caps before returning. The caller
 * remains single-threaded throughout this transaction. */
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
    /* Report the ptrace result even if restoring our credentials failed:
     * PT_ATTACH/PT_CONTINUE may have succeeded and require recovery. */
    return value;
}

/* A bounded wait. A different stop signal is never treated as completion. */
static int wait_stopped(pid_t pid, int *status) {
    for (int i = 0; i < 2500; i++) {
        pid_t got = waitpid(pid, status, WNOHANG);
        if (got == pid) return WIFSTOPPED(*status) ? 0 : -1;
        if (got < 0) return -1;
        usleep(2000);
    }
    return -1;
}

static int pt_io(pid_t pid, uint64_t address, void *buffer, size_t size, int operation) {
    struct ptrace_io_desc descriptor;
    memset(&descriptor, 0, sizeof(descriptor));
    descriptor.piod_op = operation;
    descriptor.piod_offs = (void *)(uintptr_t)address;
    descriptor.piod_addr = buffer;
    descriptor.piod_len = size;
    if (pt(PT_IO, pid, &descriptor, 0) != 0) return -1;
    return descriptor.piod_len == size ? 0 : -1;
}

/* Called only while PartyDaemon is PT_ATTACH-stopped. The resolved+0xA
 * gadget must begin with 0f 05. Stop immediately after that one syscall;
 * never step its RET through the interrupted daemon thread's stack. */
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
        /* A failed transition may still have run; do not guess its state. */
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
        /* Unexpected stop: leave the target attached for manual inspection. */
        return -1;
    }
    *target_stopped = true;
    *result = (uint64_t)current.r_rax;
    bool syscall_failed = (current.r_rflags & 1) != 0;
    if (pt(PT_SETREGS, pid, &saved, 0) != 0) return -1;
    return syscall_failed ? -1 : 0;
}

static int preflight(const struct relay_install_config *config,
                     uint64_t *thread_function, uint64_t *gadget, FILE *log) {
#define PREFLIGHT_FAIL(stage) do { fprintf(log, "preflight rejected: %s\n", stage); return -1; } while (0)
    const pid_t pid = config->pid;
    const uint64_t base = config->eboot_base;
    const uint64_t cave_start = base + RELAY_CAVE_OFFSET;
    const uint64_t cave_end = base + RELAY_CAVE_END_OFFSET;
    if (((kernel_get_fw_version() >> 16) & 0xffffU) != 0x1360U ||
        pid <= 0 || find_pid_by_name("ScePartyDaemon") != pid ||
        kernel_dynlib_mapbase_addr(pid, 0) != (intptr_t)base ||
        config->code_address < cave_start || config->code_address % 16 != 0 ||
        config->code_address > cave_end - RELAY_SENTINEL_OFFSET - 1 ||
        config->code_length != RELAY_CODE_MAX || !config->code ||
        fnv1a64(config->code, config->code_length) !=
            (config->direct_e2e ? (config->e2e_program ?
                0x03fa9b0060392cbbULL : 0xbdfb052f7d6eee3bULL) :
             (config->activate_remote || config->direct_connect) ?
                0xd8f9bfe80a5243a1ULL : 0x1170456867b475cfULL) ||
        (config->smoke_only && (config->activate_remote || config->direct_connect || config->direct_e2e)) ||
        ((config->activate_remote && config->direct_connect) ||
         (config->direct_e2e && (config->activate_remote || config->direct_connect ||
                                 !config->custom_message || !config->remote_peer))) ||
        (config->direct_e2e && ((!config->e2e_body) != (config->e2e_body_length == 0) ||
                                config->e2e_body_length > 0x1000 ||
                                config->body_length > 0x400 ||
                                (!config->e2e_program && config->e2e_program_count) ||
                                (config->e2e_program &&
                                 (config->e2e_program_count == 0 ||
                                  config->e2e_program_count > 16)))) ||
        (!config->direct_e2e && (config->e2e_program || config->e2e_program_count)) ||
        !config->body_json || config->body_length == 0 ||
        config->body_length > RELAY_DATA_SIZE - 0x401 ||
        config->context_id[36] != 0 || config->session_id[36] != 0 ||
        !config->local_account_id || !config->remote_account_id ||
        config->local_account_id == config->remote_account_id) PREFLIGHT_FAIL("identity/image bounds");
    char session_needle[80], member_needle[80];
    snprintf(session_needle, sizeof(session_needle), "\"sessionId\":\"%s\"", config->session_id);
    snprintf(member_needle, sizeof(member_needle), "\"accountId\":\"%llu\"",
             (unsigned long long)config->remote_account_id);
    if (!contains_text(config->body_json, config->body_length, session_needle) ||
        !contains_text(config->body_json, config->body_length, member_needle) ||
        (config->custom_message &&
            (!contains_text(config->body_json, config->body_length,
                "\"channel\":\"miranda:12\"") ||
             !contains_text(config->body_json, config->body_length,
                "\"payload\":\"ver=1.0, type=binary, body="))) ||
        (!config->custom_message && !config->smoke_only &&
            !contains_text(config->body_json, config->body_length,
                "\"voiceChatActivated\":true"))) PREFLIGHT_FAIL("body shape");
    int cave_prot = kernel_get_vmem_protection(pid, (intptr_t)cave_start, 0x100);
    int cave_before = expect_bytes(pid, cave_start - sizeof(before_cave),
                                   before_cave, sizeof(before_cave));
    int cave_zero = 0;
    int existing_code = 0;
    if (config->reuse_code) {
        static const uint8_t sentinel = 0xCC;
        existing_code = expect_bytes(pid, config->code_address,
                                     config->code, config->code_length) ||
            expect_bytes(pid, config->code_address + RELAY_SENTINEL_OFFSET,
                         &sentinel, sizeof(sentinel));
    } else {
        cave_zero = (config->activate_remote || config->direct_connect || config->direct_e2e) ?
            expect_zeros(pid, config->code_address, RELAY_SENTINEL_OFFSET + 1) :
            expect_zeros(pid, cave_start, (size_t)(cave_end - cave_start));
    }
    int decoder_guard = config->direct_connect ?
        expect_bytes(pid, base + RELAY_CONNECTION_OFFSET,
                     connection_head, sizeof(connection_head)) :
        config->direct_e2e ?
        expect_bytes(pid, base + RELAY_E2E_RECEIVE_OFFSET,
                     e2e_receive_head, sizeof(e2e_receive_head)) :
        config->activate_remote ?
        expect_bytes(pid, base + RELAY_VOICE_ACTIVATION_OFFSET,
                     voice_activation_head, sizeof(voice_activation_head)) :
        expect_bytes(pid, base + RELAY_DECODER_OFFSET,
                     decoder_head, sizeof(decoder_head));
    if ((cave_prot & (PROT_READ | PROT_WRITE | PROT_EXEC)) != PROT_EXEC ||
        cave_before != 0 || cave_zero != 0 || existing_code != 0 ||
        decoder_guard != 0) {
        fprintf(log, "cave guards: prot=%d before=%d zero=%d code=%d decoder=%d\n",
                cave_prot, cave_before, cave_zero, existing_code, decoder_guard);
        PREFLIGHT_FAIL("cave/decoder guards");
    }

    uint64_t value = 0;
    if (read_u64(pid, config->listener, &value) != 0 ||
        value != base + RELAY_VTABLE_OFFSET ||
        read_u64(pid, config->listener + 0x68, &value) != 0 ||
        value != config->parent ||
        read_u64(pid, config->parent + 0x310, &value) != 0 ||
        value != config->listener ||
        read_u64(pid, config->parent + 0x18, &value) != 0 ||
        value != config->local_account_id ||
        expect_bytes(pid, config->session_object + 0x14,
                     config->context_id, 37) != 0 ||
        expect_bytes(pid, config->session_object + 0xE8,
                     config->session_id, 37) != 0 ||
        read_u64(pid, base + RELAY_GOT_OFFSET, &value) != 0) PREFLIGHT_FAIL("listener/session guards");

    uint32_t parent_state = 0, platform = 0;
    if (read_bytes(pid, config->parent + 0x328, &parent_state, 4) != 0 ||
        parent_state != 2 ||
        read_bytes(pid, config->parent + 0x20, &platform, 4) != 0 ||
        platform != 5) PREFLIGHT_FAIL("parent state/platform");
    uint64_t group_vtable = 0, peer_id = 0;
    uint8_t active = 0;
    if (read_u64(pid, config->group, &group_vtable) != 0 ||
        group_vtable != base + 0xB09220 ||
        expect_bytes(pid, config->group + 0x41, config->session_id, 37) != 0 ||
        read_u64(pid, config->local_peer + 0x10, &peer_id) != 0 ||
        peer_id != config->local_account_id ||
        read_bytes(pid, config->local_peer + 0x68, &active, 1) != 0 ||
        active != 1) PREFLIGHT_FAIL("RTC group/local peer");
    uint8_t group_ready = 0;
    uint32_t local_active_count = 0;
    uint64_t peers = 0, vector_start = 0, vector_end = 0, sole_peer = 0;
    size_t peer_slots = config->remote_peer ? 2 : 1;
    if (read_bytes(pid, config->group + 0x40, &group_ready, 1) != 0 ||
        group_ready != 1 ||
        read_u64(pid, config->group + 0x1E0, &peers) != 0 || !peers ||
        read_u64(pid, peers + 0x10, &vector_start) != 0 ||
        read_u64(pid, peers + 0x18, &vector_end) != 0 ||
        vector_end != vector_start + 8 * peer_slots ||
        read_u64(pid, vector_start, &sole_peer) != 0 ||
        sole_peer != config->local_peer ||
        read_bytes(pid, peers + 0x28, &local_active_count, 4) != 0 ||
        local_active_count != 1) PREFLIGHT_FAIL("RTC peer vector");
    if (config->remote_peer) {
        uint64_t remote_peer = 0, remote_id = 0;
        uint8_t remote_active = 1, remote_topology_gate = 1;
        if (read_u64(pid, vector_start + 8, &remote_peer) != 0 ||
            remote_peer != config->remote_peer ||
            read_u64(pid, remote_peer + 0x10, &remote_id) != 0 ||
            remote_id != config->remote_account_id ||
            read_bytes(pid, remote_peer + 0x68, &remote_active, 1) != 0 ||
            remote_active != 0 ||
            (config->activate_remote &&
             (read_bytes(pid, remote_peer + 0x71, &remote_topology_gate, 1) != 0 ||
              remote_topology_gate != 1))) PREFLIGHT_FAIL("inactive remote peer guard");
    }
    if (config->direct_connect) {
        uint64_t connections = 0, connection = 0;
        uint32_t connection_state = 0;
        uint8_t connection_flags[2] = {0, 0}, sfu_enabled = 1;
        if (!config->remote_connection ||
            read_u64(pid, config->group + 0x2A0, &connections) != 0 ||
            !connections ||
            read_u64(pid, config->group + 0x2A8, &value) != 0 ||
            value != connections + 8 ||
            read_u64(pid, connections, &connection) != 0 ||
            connection != config->remote_connection ||
            expect_bytes(pid, connection + 0x10,
                         "freedom-native-probe-0001", 25) != 0 ||
            read_bytes(pid, connection + 0x98, &connection_state, 4) != 0 ||
            connection_state != 2 ||
            read_bytes(pid, connection + 0x9C, connection_flags, 2) != 0 ||
            connection_flags[0] != 1 || connection_flags[1] > 1 ||
            read_bytes(pid, config->group + 0x201, &sfu_enabled, 1) != 0 ||
            sfu_enabled != 0) PREFLIGHT_FAIL("direct connection guards");
    } else if (config->remote_connection) {
        PREFLIGHT_FAIL("unexpected remote connection");
    }

    uint32_t handle = 0;
    if (kernel_dynlib_handle(pid, "libkernel_sys.sprx", &handle) != 0) PREFLIGHT_FAIL("libkernel handle");
    uint64_t libkernel_base = (uint64_t)kernel_dynlib_mapbase_addr(pid, handle);
    if (!libkernel_base || value != libkernel_base + RELAY_THREAD_OFFSET ||
        kernel_get_vmem_protection(pid, (intptr_t)value, 24) != PROT_EXEC ||
        expect_bytes(pid, value, thread_head, sizeof(thread_head)) != 0) PREFLIGHT_FAIL("pthread target");
    *thread_function = value;
    intptr_t resolved = kernel_dynlib_resolve(pid, 1, "HoLVWNanBBc");
    if (!resolved) resolved = kernel_dynlib_resolve(pid, 0x2001, "HoLVWNanBBc");
    if (resolved <= 0) PREFLIGHT_FAIL("syscall resolve");
    *gadget = (uint64_t)resolved + 0xA;
    static const uint8_t syscall_op[2] = {0x0f, 0x05};
    if (kernel_get_vmem_protection(pid, (intptr_t)*gadget, 16) != PROT_EXEC ||
        expect_bytes(pid, *gadget, syscall_op, sizeof(syscall_op)) != 0)
        PREFLIGHT_FAIL("syscall gadget");
    return 0;
}

/* The caller must have already validated the exact Push2 envelope with
 * relay_frame_builder.py. This function remains an offline prototype. */
int freedom_party_relay_install(const struct relay_install_config *config, FILE *log) {
    if (!config || !log) return RELAY_REJECTED;
    uint64_t thread_function = 0, gadget = 0;
    if (preflight(config, &thread_function, &gadget, log) != 0) return RELAY_REJECTED;

    const pid_t pid = config->pid;
    const uint64_t code_page = config->code_address & ~0x3fffULL;
    uint64_t map = 0;
    bool attached = false, stopped = false, have_regs = false;
    bool code_page_touched = false, launched = false, rollback_clean = true;
    bool remote_count_touched = false, remote_peer_touched = false;
    ptrace_credential_restore_failed = false;
    struct reg original_regs;
    int answer = RELAY_PRELAUNCH_FAILED;
    int status = 0;
    if (pt(PT_ATTACH, pid, NULL, 0) != 0) {
        if (ptrace_credential_restore_failed) {
            fprintf(log, "installer ptrace credential restoration failed during attach\n");
            return RELAY_LAUNCH_AMBIGUOUS;
        }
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
    /* A detached preflight is only a hint: objects can change before attach. */
    uint64_t second_thread = 0, second_gadget = 0;
    if (preflight(config, &second_thread, &second_gadget, log) != 0 ||
        second_thread != thread_function || second_gadget != gadget) goto cleanup;
    uint64_t raw = 0;
    if (remote_syscall(pid, gadget, SYS_mmap, 0, RELAY_MAP_SIZE,
                       PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON,
                       (uint64_t)-1, 0, &raw, &stopped) != 0 ||
        !raw || raw == UINT64_MAX || raw % 0x4000 != 0) goto cleanup;
    map = raw;
    /* Record the valid returned mapping before further validation, so a
     * protection-query mismatch still takes the prelaunch unmap path. */
    if (ptrace_credential_restore_failed ||
        kernel_get_vmem_protection(pid, (intptr_t)map, RELAY_DATA_SIZE) !=
            (PROT_READ | PROT_WRITE)) goto cleanup;

    uint8_t *image = calloc(1, RELAY_DATA_SIZE);
    if (!image) goto cleanup;
    struct relay_frame frame = {
        .magic = 0x594C5246, .version = 1,
        .decoder = config->eboot_base + (config->direct_connect ?
            RELAY_CONNECTION_OFFSET : config->direct_e2e ?
            RELAY_E2E_RECEIVE_OFFSET : config->activate_remote ?
            RELAY_VOICE_ACTIVATION_OFFSET : RELAY_DECODER_OFFSET),
        .listener = config->direct_connect ? config->remote_connection :
            config->activate_remote ? config->group : config->listener,
        .to_peer = (config->activate_remote || config->direct_connect) ? 0 :
            config->e2e_program ? map + 0x1000 : map + 0x300,
        .from_peer = (config->activate_remote || config->direct_connect) ? 1 : map + 0x320,
        .context = config->activate_remote ? config->remote_peer :
            config->direct_connect ? config->remote_connection : map + 0x3A0,
        .topic = map + 0x340, .json = map + 0x400,
        .json_len = config->e2e_program ? config->e2e_program_count : config->body_length,
        .state = config->smoke_only ? 2 : 0,
    };
    memcpy(image + 0x200, &frame, sizeof(frame));
    memcpy(image + 0x300, &config->local_account_id, 8);
    *(uint32_t *)(void *)(image + 0x308) = 5;
    memcpy(image + 0x320, &config->remote_account_id, 8);
    *(uint32_t *)(void *)(image + 0x328) = 5;
    if (config->custom_message) {
        memcpy(image + 0x340, custom_topic, sizeof(custom_topic));
    } else {
        memcpy(image + 0x340, topic, sizeof(topic));
    }
    memcpy(image + 0x380, worker_name, sizeof(worker_name));
    /* The sequenced custom-message branch treats RCX as the Party2 session
     * UUID, unlike member events which use the native Push2 context UUID. */
    memcpy(image + 0x3A0, config->custom_message ? config->session_id : config->context_id,
           sizeof(config->context_id));
    memcpy(image + 0x400, config->body_json, config->body_length);
    image[0x400 + config->body_length] = 0;
    if (config->direct_e2e) {
        memset(image + 0x300, 0, 0x30);
        *(uint32_t *)(void *)(image + 0x308) = config->e2e_type;
        *(uint32_t *)(void *)(image + 0x30C) = config->e2e_sequence;
        if (config->e2e_body_length) {
            memcpy(image + 0x800, config->e2e_body, config->e2e_body_length);
            *(uint64_t *)(void *)(image + 0x320) = map + 0x800;
        }
    }
    if (config->e2e_program) {
        for (size_t i = 0; i < config->e2e_program_count; i++) {
            size_t offset = 0x1000 + i * 0x100;
            memcpy(image + offset, config->e2e_program + i * 0x100, 0x100);
            uint64_t *key = (uint64_t *)(void *)(image + offset + 0x18);
            uint64_t *value = (uint64_t *)(void *)(image + offset + 0x20);
            uint64_t *payload = (uint64_t *)(void *)(image + offset + 0x88);
            if (*key) *key += map + offset;
            if (*value) *value += map + offset;
            if (*payload) *payload += map + offset;
        }
    }
    if (pt_io(pid, map, image, RELAY_DATA_SIZE, PIOD_WRITE_D) != 0) {
        free(image); goto cleanup;
    }
    uint8_t *verify = malloc(RELAY_DATA_SIZE);
    if (!verify || pt_io(pid, map, verify, RELAY_DATA_SIZE, PIOD_READ_D) != 0 ||
        memcmp(verify, image, RELAY_DATA_SIZE) != 0) {
        free(verify); free(image); goto cleanup;
    }
    free(verify); free(image);
    fprintf(log, "relay frame prepared; pid=%d map=0x%llx code=0x%llx\n",
            pid, (unsigned long long)map, (unsigned long long)config->code_address);
    if (ptrace_credential_restore_failed) goto cleanup;

    if (!config->reuse_code) {
        code_page_touched = true;
        if (kernel_set_vmem_protection(pid, (intptr_t)code_page, 0x4000,
                                       PROT_READ | PROT_WRITE | PROT_EXEC) != 0) goto cleanup;
        uint8_t code_and_sentinel[RELAY_SENTINEL_OFFSET + 1];
        memset(code_and_sentinel, 0, sizeof(code_and_sentinel));
        memcpy(code_and_sentinel, config->code, config->code_length);
        code_and_sentinel[RELAY_SENTINEL_OFFSET] = 0xCC;
        if (pt_io(pid, config->code_address, code_and_sentinel,
                  sizeof(code_and_sentinel), PIOD_WRITE_D) != 0 ||
            expect_bytes(pid, config->code_address, code_and_sentinel,
                         sizeof(code_and_sentinel)) != 0 ||
            kernel_set_vmem_protection(pid, (intptr_t)code_page, 0x4000,
                                       PROT_EXEC) != 0 ||
            kernel_get_vmem_protection(pid, (intptr_t)code_page, 0x4000) !=
                PROT_EXEC) goto cleanup;
    }

    if (config->activate_remote) {
        uint64_t peers = 0;
        uint32_t active_count = 2;
        uint8_t remote_active = 1;
        if (read_u64(pid, config->group + 0x1E0, &peers) != 0 || !peers ||
            pt_io(pid, peers + 0x28, &active_count, 4, PIOD_WRITE_D) != 0)
            goto cleanup;
        remote_count_touched = true;
        if (pt_io(pid, config->remote_peer + 0x68, &remote_active, 1,
                  PIOD_WRITE_D) != 0) goto cleanup;
        remote_peer_touched = true;
    }

    /* Private call stack: no write to the interrupted thread's red zone. */
    uint64_t sentinel = config->code_address + RELAY_SENTINEL_OFFSET;
    uint64_t call_sp = map + RELAY_MAP_SIZE - 8;
    if (pt_io(pid, call_sp, &sentinel, 8, PIOD_WRITE_D) != 0) goto cleanup;
    struct reg call_regs = original_regs;
    call_regs.r_rip = (int64_t)thread_function;
    call_regs.r_rsp = (int64_t)call_sp;
    call_regs.r_rdi = (int64_t)(map + 0x280);
    call_regs.r_rsi = 0;
    call_regs.r_rdx = (int64_t)config->code_address;
    call_regs.r_rcx = (int64_t)(map + 0x200);
    call_regs.r_r8 = (int64_t)(map + 0x380);
    if (pt(PT_SETREGS, pid, &call_regs, 0) != 0) goto cleanup;
    if (ptrace_credential_restore_failed) goto cleanup;
    launched = true; /* The call may run even if the transition reports an error. */
    stopped = false;
    if (pt(PT_CONTINUE, pid, (void *)1, 0) != 0) {
        answer = RELAY_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    if (wait_stopped(pid, &status) != 0) {
        answer = RELAY_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    stopped = true;
    if (WSTOPSIG(status) != SIGTRAP ||
        pt(PT_GETREGS, pid, &call_regs, 0) != 0 ||
        (uint64_t)call_regs.r_rip != sentinel + 1) {
        /* The stopped thread may have faulted; preserve it for inspection. */
        stopped = false;
        answer = RELAY_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    if (call_regs.r_rax != 0) {
        fprintf(log, "scePthreadCreate returned 0x%llx; no retry attempted\n",
                (unsigned long long)call_regs.r_rax);
        answer = RELAY_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    if (pt(PT_SETREGS, pid, &original_regs, 0) != 0) {
        answer = RELAY_LAUNCH_AMBIGUOUS;
        goto cleanup;
    }
    fprintf(log, "relay worker launched; pid=%d map=0x%llx code=0x%llx mode=%s\n",
            pid, (unsigned long long)map,
            (unsigned long long)config->code_address,
            config->direct_connect ? "direct remote connection" :
            config->direct_e2e ? (config->e2e_program ?
                "direct E2E token program" : "direct E2E receive") :
            config->activate_remote ? "remote voice activation" :
            config->smoke_only ? "pre-delivered smoke" : "member event");
    answer = RELAY_INSTALLED;

cleanup:
    if (stopped && !launched) {
        if (config->activate_remote &&
            (remote_count_touched || remote_peer_touched)) {
            uint64_t peers = 0;
            uint32_t active_count = 1;
            uint8_t remote_active = 0;
            bool restored = read_u64(pid, config->group + 0x1E0, &peers) == 0 && peers &&
                (!remote_count_touched ||
                 pt_io(pid, peers + 0x28, &active_count, 4, PIOD_WRITE_D) == 0) &&
                (!remote_peer_touched ||
                 pt_io(pid, config->remote_peer + 0x68, &remote_active, 1,
                       PIOD_WRITE_D) == 0);
            if (!restored) {
                answer = RELAY_LAUNCH_AMBIGUOUS;
                rollback_clean = false;
            }
        }
        if (code_page_touched) {
            uint8_t zeros[RELAY_SENTINEL_OFFSET + 1] = {0};
            bool writable = kernel_set_vmem_protection(pid,
                    (intptr_t)code_page, 0x4000,
                    PROT_READ | PROT_WRITE | PROT_EXEC) == 0;
            bool erased = writable &&
                pt_io(pid, config->code_address, zeros, sizeof(zeros),
                      PIOD_WRITE_D) == 0 &&
                expect_zeros(pid, config->code_address,
                             sizeof(zeros)) == 0;
            /* RX restoration is independent of whether the erase worked. */
            bool rx_restored = kernel_set_vmem_protection(pid,
                    (intptr_t)code_page, 0x4000,
                    PROT_EXEC) == 0 &&
                kernel_get_vmem_protection(pid, (intptr_t)code_page, 0x4000) ==
                    PROT_EXEC;
            if (!erased || !rx_restored) {
                answer = RELAY_LAUNCH_AMBIGUOUS;
                rollback_clean = false;
            }
        }
        if (map) {
            uint64_t ignored = 0;
            if (remote_syscall(pid, gadget, SYS_munmap,
                    map, RELAY_MAP_SIZE, 0, 0, 0, 0, &ignored,
                    &stopped) != 0 ||
                ignored != 0) {
                answer = RELAY_LAUNCH_AMBIGUOUS;
                rollback_clean = false;
            }
        }
    }
    if (stopped && have_regs && pt(PT_SETREGS, pid, &original_regs, 0) != 0) {
        answer = RELAY_LAUNCH_AMBIGUOUS;
        rollback_clean = false;
    }
    if (attached && !stopped) {
        fprintf(log, "relay installer lost a clean stop; manual inspection required\n");
        answer = RELAY_LAUNCH_AMBIGUOUS;
    } else if (attached && !rollback_clean) {
        fprintf(log, "relay rollback incomplete; target left stopped for inspection\n");
        answer = RELAY_LAUNCH_AMBIGUOUS;
    } else if (attached && pt(PT_DETACH, pid, (void *)1, 0) != 0) {
        answer = RELAY_LAUNCH_AMBIGUOUS;
    }
    if (ptrace_credential_restore_failed) {
        fprintf(log, "installer ptrace credential restoration failed\n");
        answer = RELAY_LAUNCH_AMBIGUOUS;
    }
    return answer;
}
