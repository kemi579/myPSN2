.text
.global freedom_relay_e2e_program
freedom_relay_e2e_program:
    push %rbx
    push %r12
    push %r13
    push %r14
    push %r15
    test %rdi, %rdi
    jz invalid
    cmpl $0x594c5246, (%rdi)
    jne invalid
    cmpl $1, 4(%rdi)
    jne invalid
    mov %rdi, %r12
    xor %eax, %eax
    mov $1, %edx
    lock cmpxchg %edx, 0x48(%r12)
    jnz done
    mov 0x10(%r12), %r13
    mov 0x18(%r12), %r14
    mov 0x40(%r12), %r15d
    test %r13, %r13
    jz fail
    test %r14, %r14
    jz fail
    test %r15d, %r15d
    jz fail
    xor %ebx, %ebx
loop:
    lea 1(%rbx), %eax
    mov %eax, 0x48(%r12)
    mov %r13, %rdi
    mov %r14, %rsi
    call *8(%r12)
    mov %eax, 0x4c(%r12)
    test %eax, %eax
    js done
    inc %ebx
    add $0x100, %r14
    cmp %r15d, %ebx
    jb loop
    movl $2, 0x48(%r12)
    jmp done
fail:
    movl $0x80559245, 0x4c(%r12)
done:
    pop %r15
    pop %r14
    pop %r13
    pop %r12
    pop %rbx
    xor %eax, %eax
    ret
invalid:
    jmp done
