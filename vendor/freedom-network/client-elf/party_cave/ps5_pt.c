/* Vendored from PartyLink (https://github.com/PXVLOMUSIC/partylink-ps5),
 * MIT License (see PARTYLINK-LICENSE in this directory), Copyright (c) 2026 PXVLOMUSIC.
 * myPSN2 change: none to the logic; used as the gated FREEDOM_PARTY_AUDIO_CAVE probe.
 */
#include "ps5_pt.h"

#include <errno.h>
#include <ps5/kernel.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/proc.h>
#include <sys/ptrace.h>
#include <sys/syscall.h>
#include <sys/sysctl.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef PAGE_SIZE
#define PAGE_SIZE 4096u
#endif

static int sys_ptrace(int request, pid_t pid, caddr_t addr, int data) {
    pid_t mypid = getpid();
    uint64_t authid = (uint64_t)kernel_get_ucred_authid(mypid);
    uint8_t caps[16];
    uint8_t privcaps[16];
    memset(privcaps, 0xff, sizeof(privcaps));

    if (authid == 0) {
        errno = EPERM;
        return -1;
    }
    if (kernel_get_ucred_caps(mypid, caps) != 0) {
        errno = EPERM;
        return -1;
    }

    (void)kernel_set_ucred_authid(mypid, (intptr_t)0x4800000000010003ULL);
    (void)kernel_set_ucred_caps(mypid, privcaps);

    int ret = (int)syscall(SYS_ptrace, request, pid, addr, data);
    int saved_errno = errno;

    (void)kernel_set_ucred_caps(mypid, caps);
    (void)kernel_set_ucred_authid(mypid, (intptr_t)authid);

    errno = saved_errno;
    return ret;
}

static intptr_t pt_resolve_sys(pid_t pid, const char *nid) {
    intptr_t addr = kernel_dynlib_resolve(pid, 0x2001, nid);
    if (addr) {
        return addr;
    }
    return kernel_dynlib_resolve(pid, 0x1, nid);
}

pid_t ps5_pt_find_pid(const char *comm) {
    if (!comm || !comm[0]) {
        return -1;
    }
    int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PROC, 0 };
    size_t buf_size = 0;
    if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) != 0 || buf_size == 0) {
        return -1;
    }
    void *buf = malloc(buf_size);
    if (!buf) {
        return -1;
    }

    pid_t found = -1;
    if (sysctl(mib, 4, buf, &buf_size, NULL, 0) == 0) {
        for (void *ptr = buf; ptr < (void *)((uint8_t *)buf + buf_size);) {
            struct kinfo_proc *ki = (struct kinfo_proc *)ptr;
            if (strcmp(ki->ki_comm, comm) == 0) {
                found = ki->ki_pid;
                break;
            }
            if (ki->ki_structsize <= 0) {
                break;
            }
            ptr = (uint8_t *)ptr + ki->ki_structsize;
        }
    }
    free(buf);
    return found;
}

int ps5_pt_attach(pid_t pid) {
    if (sys_ptrace(PT_ATTACH, pid, 0, 0) == -1) {
        return -1;
    }
    if (waitpid(pid, NULL, 0) == -1) {
        return -1;
    }
    return 0;
}

int ps5_pt_detach(pid_t pid, int sig) {
    return sys_ptrace(PT_DETACH, pid, 0, sig);
}

int ps5_pt_getregs(pid_t pid, struct reg *r) {
    return sys_ptrace(PT_GETREGS, pid, (caddr_t)r, 0);
}

int ps5_pt_setregs(pid_t pid, const struct reg *r) {
    return sys_ptrace(PT_SETREGS, pid, (caddr_t)r, 0);
}

int ps5_pt_copyin(pid_t pid, const void *buf, intptr_t addr, size_t len) {
    struct ptrace_io_desc iod = {
        .piod_op = PIOD_WRITE_D,
        .piod_offs = (void *)addr,
        .piod_addr = (void *)buf,
        .piod_len = len
    };
    return sys_ptrace(PT_IO, pid, (caddr_t)&iod, 0);
}

int ps5_pt_copyout(pid_t pid, intptr_t addr, void *buf, size_t len) {
    struct ptrace_io_desc iod = {
        .piod_op = PIOD_READ_D,
        .piod_offs = (void *)addr,
        .piod_addr = buf,
        .piod_len = len
    };
    return sys_ptrace(PT_IO, pid, (caddr_t)&iod, 0);
}

int ps5_pt_step(pid_t pid) {
    if (sys_ptrace(PT_STEP, pid, (caddr_t)1, 0) != 0) {
        return -1;
    }
    if (waitpid(pid, NULL, 0) < 0) {
        return -1;
    }
    return 0;
}

int ps5_pt_continue(pid_t pid, int sig) {
    return sys_ptrace(PT_CONTINUE, pid, (caddr_t)1, sig);
}

long ps5_pt_syscall6(pid_t pid, int sysno,
                     uint64_t a1, uint64_t a2, uint64_t a3,
                     uint64_t a4, uint64_t a5, uint64_t a6) {
    intptr_t addr = pt_resolve_sys(pid, "HoLVWNanBBc");
    if (!addr) {
        return -1;
    }
    addr += 0xa;

    struct reg jmp_reg;
    struct reg bak_reg;
    if (ps5_pt_getregs(pid, &bak_reg) != 0) {
        return -1;
    }

    memcpy(&jmp_reg, &bak_reg, sizeof(jmp_reg));
    jmp_reg.r_rip = (uint64_t)addr;
    jmp_reg.r_rax = (uint64_t)sysno;
    jmp_reg.r_rdi = a1;
    jmp_reg.r_rsi = a2;
    jmp_reg.r_rdx = a3;
    jmp_reg.r_r10 = a4;
    jmp_reg.r_r8  = a5;
    jmp_reg.r_r9  = a6;

    if (ps5_pt_setregs(pid, &jmp_reg) != 0) {
        return -1;
    }

    while (jmp_reg.r_rsp <= bak_reg.r_rsp) {
        if (ps5_pt_step(pid) != 0 || ps5_pt_getregs(pid, &jmp_reg) != 0) {
            (void)ps5_pt_setregs(pid, &bak_reg);
            return -1;
        }
    }

    if (ps5_pt_setregs(pid, &bak_reg) != 0) {
        return -1;
    }
    return (long)jmp_reg.r_rax;
}

intptr_t ps5_pt_mmap(pid_t pid, intptr_t addr, size_t len, int prot,
                     int flags, int fd, off_t off) {
    return (intptr_t)ps5_pt_syscall6(pid, SYS_mmap, (uint64_t)addr, (uint64_t)len,
                                     (uint64_t)prot, (uint64_t)flags,
                                     (uint64_t)(int64_t)fd, (uint64_t)off);
}

int ps5_pt_munmap(pid_t pid, intptr_t addr, size_t len) {
    return (int)ps5_pt_syscall6(pid, SYS_munmap, (uint64_t)addr, (uint64_t)len,
                                0ULL, 0ULL, 0ULL, 0ULL);
}

intptr_t ps5_pt_alloc_code(pid_t pid, const void *code, size_t len, size_t *out_map_len) {
    if (!code || len == 0) {
        return 0;
    }
    size_t map_len = (len + PAGE_SIZE - 1u) & ~(size_t)(PAGE_SIZE - 1u);
    intptr_t remote = ps5_pt_mmap(pid, 0, map_len, PROT_READ | PROT_WRITE,
                                  MAP_PRIVATE | MAP_ANON, -1, 0);
    if (remote == -1 || remote == 0) {
        return 0;
    }
    if (ps5_pt_copyin(pid, code, remote, len) != 0) {
        (void)ps5_pt_munmap(pid, remote, map_len);
        return 0;
    }
    if (kernel_mprotect(pid, remote, map_len, PROT_READ | PROT_EXEC) != 0) {
        (void)ps5_pt_munmap(pid, remote, map_len);
        return 0;
    }
    if (out_map_len) {
        *out_map_len = map_len;
    }
    return remote;
}

int ps5_pt_call_trap(pid_t pid, intptr_t trap_addr, intptr_t fn_addr,
                     uint64_t a1, uint64_t a2, uint64_t a3,
                     uint64_t a4, uint64_t a5, uint64_t a6,
                     int64_t *out_rax) {
    if (!trap_addr || !fn_addr) {
        return -1;
    }

    struct reg bak_reg;
    struct reg jmp_reg;
    if (ps5_pt_getregs(pid, &bak_reg) != 0) {
        return -1;
    }

    uint64_t new_rsp = (((uint64_t)bak_reg.r_rsp - 256ULL) & ~15ULL) - 8ULL;
    uint64_t ret_ip  = (uint64_t)trap_addr;
    if (ps5_pt_copyin(pid, &ret_ip, (intptr_t)new_rsp, sizeof(ret_ip)) != 0) {
        return -1;
    }

    memcpy(&jmp_reg, &bak_reg, sizeof(jmp_reg));
    jmp_reg.r_rip = (uint64_t)fn_addr;
    jmp_reg.r_rsp = new_rsp;
    jmp_reg.r_rdi = a1;
    jmp_reg.r_rsi = a2;
    jmp_reg.r_rdx = a3;
    jmp_reg.r_rcx = a4;
    jmp_reg.r_r8  = a5;
    jmp_reg.r_r9  = a6;

    if (ps5_pt_setregs(pid, &jmp_reg) != 0) {
        return -1;
    }
    if (ps5_pt_continue(pid, 0) != 0) {
        (void)ps5_pt_setregs(pid, &bak_reg);
        return -1;
    }

    int status = 0;
    if (waitpid(pid, &status, 0) == -1) {
        (void)ps5_pt_setregs(pid, &bak_reg);
        return -1;
    }

    struct reg end_reg;
    int rc = 0;
    if (!WIFSTOPPED(status) || WSTOPSIG(status) != SIGTRAP) {
        struct reg err_reg;
        unsigned long erip = 0;
        if (ps5_pt_getregs(pid, &err_reg) == 0) {
            erip = (unsigned long)err_reg.r_rip;
        }
        fprintf(stderr, "[ps5_pt] call_trap unexpected status=0x%x sig=%d rip=0x%lx\n",
                status, WIFSTOPPED(status) ? WSTOPSIG(status) : -1, erip);
        rc = -1;
    } else if (ps5_pt_getregs(pid, &end_reg) != 0) {
        rc = -1;
    } else if (out_rax) {
        *out_rax = (int64_t)end_reg.r_rax;
    }

    if (ps5_pt_setregs(pid, &bak_reg) != 0) {
        return -1;
    }
    return rc;
}
