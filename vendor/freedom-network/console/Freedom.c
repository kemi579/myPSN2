// SPDX-License-Identifier: GPL-3.0-or-later
// Standalone URL shortcut. Login and Friends are handled by Freedom in the browser.
#include <stdio.h>
#include <stdlib.h>
#include "../client-elf/freedom_login_launch.h"

int main(void) {
#ifdef FREEDOM_OPEN_LOGIN
    const int rc = freedom_login_launch(0);
#else
    const int rc = freedom_friends_launch();
#endif
    if (rc != 0) {
        fprintf(stderr, "Freedom could not open the browser (0x%x)\n", (unsigned)rc);
        return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}
