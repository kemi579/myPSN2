/* ShellUI x86-64 SysV observer prototype. Never install without full guards.
 * A nearby call-site trampoline jumps here with the original arguments.
 * Patch the unique 0x11.. and 0x22.. immediates with the verified live
 * decrypt helper address and an initialized 16-byte status region.
 * Status qwords: all helper calls, matching account HBC calls.
 */
.intel_syntax noprefix
.section .text
.global rnps_decrypt_observer
.type rnps_decrypt_observer,@function
rnps_decrypt_observer:
    push rbx
    mov rbx, rdi
    movabs rax, 0x2222222222222222
    inc qword ptr [rax]
    movabs rax, 0x1111111111111111
    call rax
    test eax, eax
    jne .done
    movabs rcx, 0x5244454853504e52
    cmp qword ptr [rbx], rcx
    jne .done
    cmp dword ptr [rbx + 0x1c], 0xb40
    jne .done
    cmp dword ptr [rbx + 0x24], 0x340ae0
    jne .done
    movabs rcx, 0x1f1903c103bc1fc6
    cmp qword ptr [rbx + 0xb40], rcx
    jne .done
    cmp dword ptr [rbx + 0xb48], 89
    jne .done
    movabs rcx, 0x2222222222222222
    inc qword ptr [rcx + 8]
.done:
    pop rbx
    ret
.size rnps_decrypt_observer, .-rnps_decrypt_observer
