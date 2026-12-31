// SPDX-License-Identifier: GPL-3.0-or-later
/* myPSN2 local addition (see ../MYPSN2-PATCHES.md): shared firmware gate for
 * the resident/community/signin/setup build. The default reproduces upstream
 * exactly: only firmware 13.60 (0x1360) is accepted.
 *
 * Building with FREEDOM_ALLOW_FW_1440=1 (see build_community.sh) additionally
 * accepts 14.40 (0x1440) for the experimental port candidate. On 14.40 the
 * resident skips the patch classes that have not been re-measured on hardware
 * yet (Hermes heap-host patch, party error-return workaround); the remaining
 * classes are self-verifying at runtime (exact string/function-symbol lookup
 * or expected-byte checks) and fail closed when nothing matches.
 * This does NOT claim verified 14.40 support; see the myPSN2 repository's
 * docs/PORT-14.40.md for the re-measurement checklist. */
#ifndef FREEDOM_FW_H
#define FREEDOM_FW_H

#include <stdint.h>

#ifndef FREEDOM_ALLOW_FW_1440
#define FREEDOM_ALLOW_FW_1440 0
#endif

#if FREEDOM_ALLOW_FW_1440
#define FREEDOM_FW_REQUIRED_TEXT "Freedom: unsupported firmware - 13.60/14.40 required"
#else
#define FREEDOM_FW_REQUIRED_TEXT "Freedom: unsupported firmware - 13.60 required"
#endif

static inline int freedom_fw_supported(uint32_t fw) {
#if FREEDOM_ALLOW_FW_1440
    return fw == 0x1360U || fw == 0x1440U;
#else
    return fw == 0x1360U;
#endif
}

/* Non-symbolic patch classes (heap layout, byte-pattern workarounds) are
 * currently only measured on 13.60. */
static inline int freedom_fw_patch_classes_verified(uint32_t fw) {
    return fw == 0x1360U;
}

/* Party error-return immediates (mov eax/ecx/ebx, 0x80553719|0x80553721)
 * were re-measured on 14.40 from the operator's console 2026-12-31:
 * --scan-hex over ScePartyDaemon's main image found all 17 resident sites
 * (6x mov eax + 9x mov ecx + 1x mov ebx for 0x80553719, 1x mov eax for
 * 0x80553721) at stable module offsets, exactly the 13.60 census. The
 * resident's 5-byte exact patterns still fail closed per site. */
static inline int freedom_fw_party_verified(uint32_t fw) {
    return fw == 0x1360U || fw == 0x1440U;
}

#endif /* FREEDOM_FW_H */
