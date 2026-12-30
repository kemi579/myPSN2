/* Standalone Freedom browser destinations. */
#include "freedom_login_launch.h"
#include <stddef.h>

extern int sceUserServiceInitialize(void *);
extern int sceUserServiceTerminate(void);
extern int sceSystemServiceLaunchWebBrowser(const char *, void *);

int freedom_login_launch(int create_account) {
    const char *url = create_account
        ? "https://server.example.invalid/freedom/console/#create"
        : "https://server.example.invalid/freedom/console/?login=1";
    int initialized = sceUserServiceInitialize(NULL);
    int rc = sceSystemServiceLaunchWebBrowser(url, NULL);
    if (initialized == 0) sceUserServiceTerminate();
    return rc;
}

int freedom_friends_launch(void) {
    int initialized = sceUserServiceInitialize(NULL);
    int rc = sceSystemServiceLaunchWebBrowser("https://server.example.invalid/freedom/console/", NULL);
    if (initialized == 0) sceUserServiceTerminate();
    return rc;
}
