/* Freedom SceNetResolver probe — exercises the same resolver service the
 * shell's libSceNet uses, independent of libc getaddrinfo.
 */
#include <stdio.h>
#include <string.h>
#include <stdint.h>
#include <netinet/in.h>
#include <arpa/inet.h>

typedef unsigned int SceSize;
extern int sceNetResolverCreate(int *rid, void *param, SceSize paramSize);
extern int sceNetResolverDestroy(int rid);
extern int sceNetResolverStartNtoa(int rid, const char *hostname, struct in_addr *addr,
                                   unsigned int timeout, unsigned int retries, int flags);
extern int sceNetResolverAbort(int rid);

static FILE *lg;

static void try_host(int rid, const char *host) {
    struct in_addr addr;
    memset(&addr, 0, sizeof(addr));
    int rc = sceNetResolverStartNtoa(rid, host, &addr, 5 /*s*/, 2, 0);
    if (rc < 0) {
        fprintf(lg, "[RES] %s -> FAIL rc=0x%08x\n", host, (unsigned)rc);
    } else {
        fprintf(lg, "[RES] %s -> %s\n", host, inet_ntoa(addr));
    }
    fflush(lg);
}

int main(void) {
    lg = fopen("/data/freedom/probe.log", "w");
    if (!lg) return 1;
    fprintf(lg, "=== SceNetResolver probe ===\n");
    fflush(lg);

    int rid = -1;
    int rc = sceNetResolverCreate(&rid, NULL, 0);
    fprintf(lg, "[RES] resolverCreate rc=0x%08x rid=%d\n", (unsigned)rc, rid);
    fflush(lg);

    if (rc == 0 && rid >= 0) {
        try_host(rid, "server.example.invalid");
        try_host(rid, "urlconfig.api.playstation.com");
        try_host(rid, "google.com");
        sceNetResolverDestroy(rid);
    }
    fprintf(lg, "=== res probe done ===\n");
    fflush(lg);
    fclose(lg);
    return 0;
}
