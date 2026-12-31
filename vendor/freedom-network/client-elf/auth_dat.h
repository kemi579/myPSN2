/*
 * An opaque activation template was excluded from the public source snapshot.
 * This build dependency must be supplied and reviewed locally. Never commit
 * account-bound activation material or copy another user's credentials here.
 * See README.md for the limitations of this sanitized research snapshot.
 *
 * myPSN2 addition (MYPSN2-PATCHES.md): with FREEDOM_SKIP_AUTH_DAT=1 the build
 * carries no template and the signin step skips writing auth.dat entirely;
 * the target user must then be pre-activated by an external activator (e.g.
 * Epinorr AIO-Activator) before this ELF is injected. The skip flag takes
 * precedence over a staged header so a placeholder can never be written to
 * the console by accident.
 */
#ifndef FREEDOM_SKIP_AUTH_DAT
#define FREEDOM_SKIP_AUTH_DAT 0
#endif

#if FREEDOM_SKIP_AUTH_DAT
#define FREEDOM_AUTH_DAT_FROM_TEMPLATE 0
static const unsigned char auth_dat[] = { 0x00 };
#elif __has_include("auth_dat.private.h")
#include "auth_dat.private.h"
#define FREEDOM_AUTH_DAT_FROM_TEMPLATE 1
#else
#error "Activation template omitted from public release; supply a reviewed local input before building."
#endif
