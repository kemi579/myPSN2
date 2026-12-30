/* Raw position-independent Party-process direct AudioOut playback probe. */
.intel_syntax noprefix
.section .text.freedom_party_playback_worker,"ax",@progbits
.global freedom_party_playback_worker
.type freedom_party_playback_worker, @function
freedom_party_playback_worker:
    push rbx
    push r12
    push r13
    push r14
    push r15
    test rdi, rdi
    je .Lreturn_invalid
    cmp dword ptr [rdi], 0x504c4159       /* "PLAY" */
    jne .Lreturn_invalid
    cmp dword ptr [rdi + 4], 1
    jne .Lreturn_invalid
    mov r12, rdi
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
    cmp qword ptr [r12 + 88], 0
    je .Lfinish
    cmp qword ptr [r12 + 32], 0
    je .Lfinish

    /* 256 stereo signed16 samples = 1024 bytes. Five pushes align calls. */
    sub rsp, 1024
    mov dword ptr [r12 + 44], 1
    call r13
    mov dword ptr [r12 + 48], eax
    test eax, eax
    je .Lopen
    cmp eax, 0x8026000c
    je .Lopen
    cmp eax, 0x8026000e
    jne .Lfinish_with_buffer
.Lopen:
    mov dword ptr [r12 + 44], 2
    mov edi, 0xff
    xor esi, esi
    xor edx, edx
    mov ecx, 256
    mov r8d, 48000
    mov r9d, 1
    call qword ptr [r12 + 16]
    mov dword ptr [r12 + 52], eax
    test eax, eax
    js .Lfinish_with_buffer
    mov dword ptr [r12 + 64], eax

    mov dword ptr [r12 + 44], 3
    mov edi, eax
    mov esi, 3
    lea rdx, [r12 + 80]
    call qword ptr [r12 + 88]
    mov dword ptr [r12 + 72], eax

    mov dword ptr [r12 + 44], 4
    xor r15d, r15d                       /* submitted frames */
    mov r14d, 0                          /* phase */
.Lframe:
    xor ecx, ecx
.Lsample:
    mov r8d, r14d
    shr r8d, 16
    cmp r8d, 32768
    jae .Lupper
    lea r9d, [r8d + r8d - 32768]
    jmp .Lscale
.Lupper:
    mov r9d, 32767
    sub r8d, 32768
    lea r8d, [r8d + r8d]
    sub r9d, r8d
.Lscale:
    imul r9d, r9d, 12000
    sar r9d, 15
    mov word ptr [rsp + rcx * 4], r9w
    mov word ptr [rsp + rcx * 4 + 2], r9w
    add r14d, 39370534                   /* 440 Hz at 48 kHz */
    inc ecx
    cmp ecx, 256
    jb .Lsample
    mov edi, dword ptr [r12 + 64]
    mov rsi, rsp
    call qword ptr [r12 + 24]
    mov dword ptr [r12 + 56], eax
    cmp eax, 256
    jne .Lclose
    inc r15d
    mov dword ptr [r12 + 68], r15d
    cmp r15d, 750
    jb .Lframe
.Lclose:
    mov dword ptr [r12 + 44], 5
    mov edi, dword ptr [r12 + 64]
    call qword ptr [r12 + 32]
    mov dword ptr [r12 + 60], eax
    mov dword ptr [r12 + 64], -1
.Lfinish_with_buffer:
    add rsp, 1024
.Lfinish:
    mov dword ptr [r12 + 44], 6
    mov dword ptr [r12 + 40], 2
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
.size freedom_party_playback_worker, .-freedom_party_playback_worker
.section .note.GNU-stack,"",@progbits
