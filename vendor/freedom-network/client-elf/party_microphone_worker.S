/*
 * Raw, position-independent Party-process microphone worker.
 *
 * SysV x86-64 entry: RDI = struct party_microphone_shared *.
 * All code and pointers live in the installer's private mapping. This file
 * deliberately has no data, PLT, libc, compiler helpers, or relocations.
 */
.intel_syntax noprefix
.section .text.freedom_party_microphone_worker,"ax",@progbits
.global freedom_party_microphone_worker
.type freedom_party_microphone_worker, @function
freedom_party_microphone_worker:
    push rbx
    push r12
    push r13
    push r14
    push r15
    test rdi, rdi
    je .Lreturn_invalid
    cmp dword ptr [rdi], 0x4d494350       /* "MICP" */
    jne .Lreturn_invalid
    cmp dword ptr [rdi + 4], 1
    jne .Lreturn_invalid
    mov r12, rdi

    /* A duplicate launch must not open or read the microphone again. */
    xor eax, eax
    mov edx, 1
    lock cmpxchg dword ptr [r12 + 40], edx
    jne .Ldone

    mov r13, qword ptr [r12 + 8]
    mov r11, qword ptr [r12 + 16]
    test r13, r13
    je .Lfinish
    test r11, r11
    je .Lfinish
    cmp qword ptr [r12 + 24], 0
    je .Lfinish
    cmp qword ptr [r12 + 32], 0
    je .Lfinish

    /* 512-byte signed16 mono grain; five pushes also align every call. */
    sub rsp, 512

    mov dword ptr [r12 + 44], 1           /* init */
    call r13
    mov dword ptr [r12 + 48], eax
    test eax, eax
    je .Lopen
    cmp eax, 0x8026000c                   /* already initialized */
    je .Lopen
    cmp eax, 0x8026000e                   /* already initialized */
    jne .Lfinish_with_buffer

.Lopen:
    mov dword ptr [r12 + 44], 2           /* open */
    mov edi, 413205312
    xor esi, esi                          /* type 0 */
    xor edx, edx                          /* index 0 */
    mov ecx, 256                          /* 48 kHz grain */
    mov r8d, 48000
    xor r9d, r9d                          /* signed16 mono */
    call qword ptr [r12 + 16]
    mov dword ptr [r12 + 52], eax
    test eax, eax
    js .Lfinish_with_buffer
    mov dword ptr [r12 + 64], eax

    mov dword ptr [r12 + 44], 3           /* read: 375 * 256 / 48000 = 2 s */
    xor ebx, ebx                          /* successful grains */
    xor r14d, r14d                        /* nonzero grains */
    xor r15d, r15d                        /* absolute full-scale peak */

.Lread_grain:
    mov edi, dword ptr [r12 + 64]
    mov rsi, rsp
    call qword ptr [r12 + 24]
    mov dword ptr [r12 + 56], eax
    cmp eax, 256                         /* one complete native grain */
    jne .Lclose

    inc ebx
    mov dword ptr [r12 + 68], ebx
    xor ecx, ecx
    xor r10d, r10d                        /* this grain's absolute peak */

.Lsample_loop:
    movsx r8d, word ptr [rsp + rcx * 2]
    mov r9d, r8d
    sar r9d, 31
    xor r8d, r9d
    sub r8d, r9d                          /* 0..32768, including -32768 */
    cmp r8d, r15d
    cmova r15d, r8d
    cmp r8d, r10d
    cmova r10d, r8d
    inc ecx
    cmp ecx, 256
    jb .Lsample_loop

    test r10d, r10d
    setne al
    movzx eax, al
    add r14d, eax
    mov dword ptr [r12 + 72], r14d
    mov dword ptr [r12 + 76], r15d
    cmp ebx, 375
    jb .Lread_grain

.Lclose:
    mov dword ptr [r12 + 44], 4           /* close */
    mov edi, dword ptr [r12 + 64]
    call qword ptr [r12 + 32]
    mov dword ptr [r12 + 60], eax
    mov dword ptr [r12 + 64], -1

.Lfinish_with_buffer:
    add rsp, 512
.Lfinish:
    mov dword ptr [r12 + 44], 5
    mov dword ptr [r12 + 40], 2           /* terminal: copyout is meaningful */
.Ldone:
    xor eax, eax
    pop r15
    pop r14
    pop r13
    pop r12
    pop rbx
    ret

.Lreturn_invalid:
    mov rax, -1
    pop r15
    pop r14
    pop r13
    pop r12
    pop rbx
    ret
.size freedom_party_microphone_worker, .-freedom_party_microphone_worker
.section .note.GNU-stack,"",@progbits
