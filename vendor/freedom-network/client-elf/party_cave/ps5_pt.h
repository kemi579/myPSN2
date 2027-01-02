/* Vendored from PartyLink (https://github.com/PXVLOMUSIC/partylink-ps5),
 * MIT License (see PARTYLINK-LICENSE in this directory), Copyright (c) 2026 PXVLOMUSIC.
 * myPSN2 change: none to the logic; used as the gated FREEDOM_PARTY_AUDIO_CAVE probe.
 */
#ifndef PSN_PS5_PT_H
#define PSN_PS5_PT_H

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>
#include <machine/reg.h>

/** Busca un proceso por su nombre exacto (kinfo_proc.ki_comm). Devuelve -1 si no existe. */
pid_t ps5_pt_find_pid(const char *comm);

/** Adjunta ptrace al proceso objetivo y espera su parada inicial. */
int ps5_pt_attach(pid_t pid);

/** Desadjunta ptrace del proceso objetivo. */
int ps5_pt_detach(pid_t pid, int sig);

int ps5_pt_getregs(pid_t pid, struct reg *r);
int ps5_pt_setregs(pid_t pid, const struct reg *r);

int ps5_pt_copyin(pid_t pid, const void *buf, intptr_t addr, size_t len);
int ps5_pt_copyout(pid_t pid, intptr_t addr, void *buf, size_t len);

int ps5_pt_step(pid_t pid);
int ps5_pt_continue(pid_t pid, int sig);

/** Ejecuta una syscall de hasta 6 argumentos en el proceso remoto usando HoLVWNanBBc + 0xa. */
long ps5_pt_syscall6(pid_t pid, int sysno,
                     uint64_t a1, uint64_t a2, uint64_t a3,
                     uint64_t a4, uint64_t a5, uint64_t a6);

intptr_t ps5_pt_mmap(pid_t pid, intptr_t addr, size_t len, int prot,
                     int flags, int fd, off_t off);
int ps5_pt_munmap(pid_t pid, intptr_t addr, size_t len);

/**
 * Mapea páginas en el proceso remoto (RW), copia `code` y aplica RX vía kernel_mprotect.
 * Devuelve la dirección base remota o 0 en error.
 */
intptr_t ps5_pt_alloc_code(pid_t pid, const void *code, size_t len, size_t *out_map_len);

/**
 * Invoca una función en el proceso remoto usando una dirección de retorno `trap_addr`
 * que apunta a una instrucción `0xCC` (int3), espera SIGTRAP, lee RAX y restaura bak_reg.
 */
int ps5_pt_call_trap(pid_t pid, intptr_t trap_addr, intptr_t fn_addr,
                     uint64_t a1, uint64_t a2, uint64_t a3,
                     uint64_t a4, uint64_t a5, uint64_t a6,
                     int64_t *out_rax);

#endif /* PSN_PS5_PT_H */
