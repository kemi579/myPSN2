/* One-shot native HTTP + parser diagnostic for the currently joined party.
 * Does not inject, ACK, or retain an event. The IDs are per-boot fixtures. */
#include "push_relay_http.h"
#include "push_relay_parse.h"

#include <stdint.h>
#include <stdio.h>

static char response[FREEDOM_PUSH_HTTP_MAX_BODY + 1u];

int main(void) {
    FILE *log = fopen("/data/freedom/push_relay_parse_probe.log", "a");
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
    FreedomRelayBatch batch;
    int parse_rc = rc == 0 ? freedom_relay_parse_poll(
        response, result.body_size, 2000000000000000001ULL,
        "00000000-0000-4000-8000-000000000001",
        "00000000-0000-4000-8000-000000000002", 0, &batch) : -1;
    fprintf(log, "http=%d sce=0x%08x ssl=0x%08x verify=0x%08x bytes=%zu parse=%d events=%zu",
            result.http_status, (uint32_t)result.sce_error,
            (uint32_t)result.ssl_error, result.verify_error,
            result.body_size, parse_rc, parse_rc == 0 ? batch.count : 0u);
    if (parse_rc == 0 && batch.count) {
        const FreedomRelayEvent *event = &batch.events[0];
        fprintf(log, " topic=%d member_ready=%d sender=%llu body_bytes=%zu",
                event->topic, event->member_delivery_ready,
                (unsigned long long)event->from_account_id,
                event->body_data_size);
    }
    fputc('\n', log);
    freedom_push_http_close(&client);
    fclose(log);
    return parse_rc == 0 ? 0 : 1;
}
