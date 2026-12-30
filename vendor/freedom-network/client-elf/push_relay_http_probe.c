/* Standalone, read-only TLS diagnostic. Build separately from freedom.elf.
 * Loading this ELF must be a deliberate later test; it makes one GET only. */
#include "push_relay_http.h"

#include <stdint.h>
#include <stdio.h>

int main(void) {
    FILE *log = fopen("/data/freedom/push_http_probe.log", "a");
    if (!log) return 1;
    FreedomPushHttp client;
    int rc = freedom_push_http_open(&client, "/data/freedom/account.cfg");
    if (rc != 0) {
        fprintf(log, "open failed sce=0x%08x\n", (uint32_t)rc);
        fclose(log);
        return 1;
    }
    FreedomPushHttpResult result;
    rc = freedom_push_http_probe_tls(&client, &result);
    fprintf(log, "tls_probe result=%d http=%d sce=0x%08x ssl=0x%08x verify=0x%08x\n",
            rc, result.http_status, (uint32_t)result.sce_error,
            (uint32_t)result.ssl_error, result.verify_error);
    freedom_push_http_close(&client);
    fclose(log);
    return rc == 0 ? 0 : 1;
}
