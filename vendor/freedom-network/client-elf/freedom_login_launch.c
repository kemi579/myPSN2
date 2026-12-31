/* Standalone Freedom browser destinations. */
#include "freedom_login_launch.h"
#include <stddef.h>
#include <stdio.h>

extern int sceUserServiceInitialize(void *);
extern int sceUserServiceTerminate(void);
extern int sceSystemServiceLaunchWebBrowser(const char *, void *);

/* myPSN2: resident main() applies the account.cfg server origin before any
 * launch helper runs, so the browser follows the discovered LAN server. */
extern char freedom_host_origin[96];

int freedom_login_launch(int create_account) {
    char url[160];
    snprintf(url, sizeof(url), "%s/freedom/console/%s", freedom_host_origin,
             create_account ? "#create" : "?login=1");
    int initialized = sceUserServiceInitialize(NULL);
    int rc = sceSystemServiceLaunchWebBrowser(url, NULL);
    if (initialized == 0) sceUserServiceTerminate();
    return rc;
}

int freedom_friends_launch(void) {
    char url[160];
    snprintf(url, sizeof(url), "%s/freedom/console/", freedom_host_origin);
    int initialized = sceUserServiceInitialize(NULL);
    int rc = sceSystemServiceLaunchWebBrowser(url, NULL);
    if (initialized == 0) sceUserServiceTerminate();
    return rc;
}
