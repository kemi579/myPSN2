/* Standalone authenticated HTTP probe. One GET, no event delivery or ACK. */
#include "push_relay_http.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>

static char response[FREEDOM_PUSH_HTTP_MAX_BODY + 1u];

int main(void) {
    FILE *log = fopen("/data/freedom/push_relay_poll_probe.log", "a");
    if (!log) return 1;
    FreedomPushHttp client;
    int rc = freedom_push_http_open(&client, "/data/freedom/account.cfg");
    if (rc != 0) {
        fprintf(log, "open failed sce=0x%08x\n", (uint32_t)rc);
        fclose(log);
        return 1;
    }
    FreedomPushHttpResult result;
    rc = freedom_push_http_get_json(&client, "/np/pushRelay/poll",
                                    response, sizeof(response), &result);
    const int empty = rc == 0 &&
        strcmp(response, "{\"events\":[],\"leaseMs\":10000}") == 0;
    fprintf(log, "poll result=%d http=%d sce=0x%08x ssl=0x%08x verify=0x%08x bytes=%zu empty=%d\n",
            rc, result.http_status, (uint32_t)result.sce_error,
            (uint32_t)result.ssl_error, result.verify_error,
            result.body_size, empty);
    freedom_push_http_close(&client);
    fclose(log);
    return rc == 0 ? 0 : 1;
}
