/* Party-only AudioIn -> AudioOut loopback. No network or Party2/RTC. */
.intel_syntax noprefix
.section .text.freedom_party_microphone_loopback_worker,"ax",@progbits
.global freedom_party_microphone_loopback_worker
.type freedom_party_microphone_loopback_worker, @function
freedom_party_microphone_loopback_worker:
    push rbx
    push r12
    push r13
    push r14
    push r15
    test rdi, rdi
    je .Lreturn_invalid
    cmp dword ptr [rdi], 0x4d494c50       /* "MILP" */
    jne .Lreturn_invalid
    cmp dword ptr [rdi + 4], 1
    jne .Lreturn_invalid
    mov r12, rdi
    xor eax, eax
    mov edx, 1
    lock cmpxchg dword ptr [r12 + 80], edx
    jne .Ldone
    sub rsp, 1536                         /* mono input + stereo output */
    mov dword ptr [r12 + 84], 1
    call qword ptr [r12 + 8]
    mov dword ptr [r12 + 88], eax
    test eax, eax
    je .Lin_open
    cmp eax, 0x8026000c
    je .Lin_open
    cmp eax, 0x8026000e
    jne .Lfinish
.Lin_open:
    mov dword ptr [r12 + 84], 2
    mov edi, 413205312
    xor esi, esi
    xor edx, edx
    mov ecx, 256
    mov r8d, 48000
    xor r9d, r9d
    call qword ptr [r12 + 16]
    mov dword ptr [r12 + 92], eax
    test eax, eax
    js .Lfinish
    mov dword ptr [r12 + 120], eax
    mov dword ptr [r12 + 84], 3
    call qword ptr [r12 + 40]
    mov dword ptr [r12 + 104], eax
    test eax, eax
    je .Lout_open
    cmp eax, 0x8026000c
    je .Lout_open
    cmp eax, 0x8026000e
    jne .Lclose_in
.Lout_open:
    mov dword ptr [r12 + 84], 4
    mov edi, 0xff
    xor esi, esi
    xor edx, edx
    mov ecx, 256
    mov r8d, 48000
    mov r9d, 1
    call qword ptr [r12 + 48]
    mov dword ptr [r12 + 108], eax
    test eax, eax
    js .Lclose_in
    mov dword ptr [r12 + 124], eax
    mov edi, eax
    mov esi, 3
    lea rdx, [r12 + 136]
    call qword ptr [r12 + 64]
    mov dword ptr [r12 + 84], 5
    xor r15d, r15d
.Lloop:
    mov edi, dword ptr [r12 + 120]
    mov rsi, rsp
    call qword ptr [r12 + 24]
    mov dword ptr [r12 + 96], eax
    cmp eax, 256
    jne .Lclose_out
    xor ecx, ecx
    xor r14d, r14d
.Lcopy:
    movsx r8d, word ptr [rsp + rcx * 2]
    mov r9d, r8d
    sar r9d, 31
    xor r8d, r9d
    sub r8d, r9d
    cmp r8d, r14d
    cmova r14d, r8d
    movsx r8d, word ptr [rsp + rcx * 2]
    mov word ptr [rsp + 512 + rcx * 4], r8w
    mov word ptr [rsp + 512 + rcx * 4 + 2], r8w
    inc ecx
    cmp ecx, 256
    jb .Lcopy
    mov dword ptr [r12 + 132], r14d
    mov edi, dword ptr [r12 + 124]
    lea rsi, [rsp + 512]
    call qword ptr [r12 + 56]
    mov dword ptr [r12 + 112], eax
    cmp eax, 256
    jne .Lclose_out
    inc r15d
    mov dword ptr [r12 + 128], r15d
    cmp r15d, 1500                        /* eight seconds */
    jb .Lloop
.Lclose_out:
    mov dword ptr [r12 + 84], 6
    mov edi, dword ptr [r12 + 124]
    call qword ptr [r12 + 72]
    mov dword ptr [r12 + 116], eax
    mov dword ptr [r12 + 124], -1
.Lclose_in:
    mov dword ptr [r12 + 84], 7
    mov edi, dword ptr [r12 + 120]
    call qword ptr [r12 + 32]
    mov dword ptr [r12 + 100], eax
    mov dword ptr [r12 + 120], -1
.Lfinish:
    add rsp, 1536
    mov dword ptr [r12 + 84], 8
    mov dword ptr [r12 + 80], 2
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
.size freedom_party_microphone_loopback_worker, .-freedom_party_microphone_loopback_worker
.section .note.GNU-stack,"",@progbits
