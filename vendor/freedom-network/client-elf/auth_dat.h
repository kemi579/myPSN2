/*
 * An opaque activation template was excluded from the public source snapshot.
 * This build dependency must be supplied and reviewed locally. Never commit
 * account-bound activation material or copy another user's credentials here.
 * See README.md for the limitations of this sanitized research snapshot.
 */
#if __has_include("auth_dat.private.h")
#include "auth_dat.private.h"
#else
#error "Activation template omitted from public release; supply a reviewed local input before building."
#endif
