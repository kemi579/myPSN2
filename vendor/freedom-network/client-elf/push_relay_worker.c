#include "push_relay_worker.h"

#include <stdio.h>
#include <string.h>

#define POLL_PATH "/np/pushRelay/poll"
#define ACK_PATH "/np/pushRelay/ack"
#define MAX_SNAPSHOT_AGE_MS 1000u
#define POLL_INTERVAL_MS 2000u

static int ready(const FreedomRelayWorker *worker) {
    const FreedomRelayWorkerOps *ops = &worker->ops;
    return worker->http && worker->http->account_id &&
           ops->monotonic_ms && ops->refresh_native &&
           ops->ledger_last_sequence && ops->ledger_lookup &&
           ops->ledger_begin && ops->ledger_confirm &&
           ops->ledger_abort && ops->deliver;
}

static int refresh(FreedomRelayWorker *worker,
                   FreedomRelayNativeSnapshot *snapshot) {
    memset(snapshot, 0, sizeof(*snapshot));
    if (worker->ops.refresh_native(worker->ops.user, snapshot) != 0) return -1;
    uint64_t now = worker->ops.monotonic_ms(worker->ops.user);
    if (snapshot->checked_at_monotonic_ms > now ||
        now - snapshot->checked_at_monotonic_ms > MAX_SNAPSHOT_AGE_MS ||
        !snapshot->listener_verified || !snapshot->rtc_group_verified ||
        snapshot->account_id != worker->http->account_id ||
        !memchr(snapshot->context_id, 0, sizeof(snapshot->context_id)) ||
        !memchr(snapshot->session_id, 0, sizeof(snapshot->session_id))) return -1;
    return 0;
}

static int ack(FreedomRelayWorker *worker, const char id[37]) {
    char request[64];
    int n = snprintf(request, sizeof(request), "{\"ids\":[\"%s\"]}", id);
    if (n <= 0 || (size_t)n >= sizeof(request)) return -1;
    FreedomPushHttpResult result;
    if (freedom_push_http_post_json(worker->http, ACK_PATH,
            request, (size_t)n, worker->ack_response,
            sizeof(worker->ack_response), &result) != 0 ||
        result.body_size == 0 ||
        result.body_size >= sizeof(worker->ack_response)) return -1;
    unsigned acknowledged;
    if (freedom_relay_parse_ack(worker->ack_response, result.body_size,
                                &acknowledged) != 0 || acknowledged > 1) return -1;
    /* acked:0 is an idempotent success after a lost response or expiry. */
    return 0;
}

static FreedomRelayStepResult acknowledge(FreedomRelayWorker *worker,
                                          const char id[37]) {
    memcpy(worker->pending_ack_id, id, 37);
    worker->pending_ack = 1;
    if (ack(worker, id) != 0) return FREEDOM_RELAY_STEP_ACK;
    worker->pending_ack = 0;
    memset(worker->pending_ack_id, 0, sizeof(worker->pending_ack_id));
    return FREEDOM_RELAY_STEP_OK;
}

int freedom_relay_worker_init(FreedomRelayWorker *worker, FreedomPushHttp *http,
                              const FreedomRelayWorkerOps *ops) {
    if (!worker || !http || !ops) return -1;
    memset(worker, 0, sizeof(*worker));
    worker->http = http;
    worker->ops = *ops;
    return ready(worker) ? 0 : -1;
}

FreedomRelayStepResult freedom_relay_worker_step(FreedomRelayWorker *worker) {
    if (!worker || !ready(worker)) return FREEDOM_RELAY_STEP_BAD_CONFIG;

    FreedomPushHttpResult result;
    /* Poll first, including when a previous ACK is pending. A successful
     * empty poll still renews the server's five-minute subscription. */
    if (freedom_push_http_get_json(worker->http, POLL_PATH, worker->response,
            sizeof(worker->response), &result) != 0 ||
        result.body_size == 0 ||
        result.body_size > FREEDOM_RELAY_MAX_RESPONSE)
        return FREEDOM_RELAY_STEP_HTTP;

    if (worker->pending_ack) {
        if (ack(worker, worker->pending_ack_id) != 0)
            return FREEDOM_RELAY_STEP_ACK;
        worker->pending_ack = 0;
        memset(worker->pending_ack_id, 0, sizeof(worker->pending_ack_id));
    }

    FreedomRelayNativeSnapshot initial;
    if (refresh(worker, &initial) != 0)
        return FREEDOM_RELAY_STEP_NATIVE_UNAVAILABLE;
    uint64_t last_sequence;
    if (worker->ops.ledger_last_sequence(worker->ops.user,
            initial.context_id, &last_sequence) != 0)
        return FREEDOM_RELAY_STEP_LEDGER;

    FreedomRelayBatch batch;
    /* Parse with a zero baseline so already-confirmed sequence numbers can
     * be recognized and ACKed below instead of poisoning the whole batch. */
    if (freedom_relay_parse_poll(worker->response, result.body_size,
            worker->http->account_id, initial.context_id,
            initial.session_id, 0, &batch) != 0)
        return FREEDOM_RELAY_STEP_INVALID_EVENT;

    for (size_t i = 0; i < batch.count; ++i) {
        const FreedomRelayEvent *event = &batch.events[i];
        FreedomRelayLedgerState state;
        if (worker->ops.ledger_lookup(worker->ops.user, event->id, &state) != 0 ||
            state < FREEDOM_RELAY_LEDGER_NEW ||
            state > FREEDOM_RELAY_LEDGER_CONFIRMED)
            return FREEDOM_RELAY_STEP_LEDGER;

        if (state == FREEDOM_RELAY_LEDGER_CONFIRMED) {
            /* A durable confirmation includes its sequence number. */
            if (event->sequence_number > last_sequence)
                return FREEDOM_RELAY_STEP_LEDGER;
            FreedomRelayStepResult a = acknowledge(worker, event->id);
            if (a != FREEDOM_RELAY_STEP_OK) return a;
            continue;
        }
        if (state == FREEDOM_RELAY_LEDGER_NEW && event->sequence_number &&
            event->sequence_number <= last_sequence) {
            /* This context sequence was durably delivered under an older ID. */
            FreedomRelayStepResult a = acknowledge(worker, event->id);
            if (a != FREEDOM_RELAY_STEP_OK) return a;
            continue;
        }

        FreedomRelayNativeSnapshot current;
        if (refresh(worker, &current) != 0 ||
            strcmp(current.context_id, initial.context_id) != 0 ||
            strcmp(current.session_id, event->session_id) != 0)
            return FREEDOM_RELAY_STEP_NATIVE_UNAVAILABLE;

        if (state == FREEDOM_RELAY_LEDGER_ATTEMPTED) {
            if (!worker->ops.reconcile ||
                worker->ops.reconcile(worker->ops.user, event, &current) !=
                    FREEDOM_RELAY_DELIVERY_CONFIRMED)
                return FREEDOM_RELAY_STEP_AMBIGUOUS;
        } else {
            if (worker->ops.ledger_begin(worker->ops.user, event) != 0)
                return FREEDOM_RELAY_STEP_LEDGER;
            FreedomRelayDeliveryResult delivered =
                worker->ops.deliver(worker->ops.user, event, &current);
            if (delivered == FREEDOM_RELAY_DELIVERY_NOT_STARTED) {
                if (worker->ops.ledger_abort(worker->ops.user, event) != 0)
                    return FREEDOM_RELAY_STEP_LEDGER;
                return FREEDOM_RELAY_STEP_DELIVERY_NOT_STARTED;
            }
            if (delivered != FREEDOM_RELAY_DELIVERY_CONFIRMED)
                return FREEDOM_RELAY_STEP_AMBIGUOUS;
        }

        if (worker->ops.ledger_confirm(worker->ops.user, event) != 0)
            return FREEDOM_RELAY_STEP_AMBIGUOUS;
        if (event->sequence_number > last_sequence)
            last_sequence = event->sequence_number;
        FreedomRelayStepResult a = acknowledge(worker, event->id);
        if (a != FREEDOM_RELAY_STEP_OK) return a;
    }
    return FREEDOM_RELAY_STEP_OK;
}

FreedomRelayStepResult freedom_relay_worker_run(FreedomRelayWorker *worker,
                                                unsigned max_steps) {
    if (!worker || !ready(worker) || !worker->ops.should_stop ||
        !worker->ops.wait_ms) return FREEDOM_RELAY_STEP_BAD_CONFIG;
    for (unsigned step = 0; !worker->ops.should_stop(worker->ops.user); ++step) {
        FreedomRelayStepResult rc = freedom_relay_worker_step(worker);
        if (rc == FREEDOM_RELAY_STEP_BAD_CONFIG ||
            rc == FREEDOM_RELAY_STEP_INVALID_EVENT ||
            rc == FREEDOM_RELAY_STEP_LEDGER ||
            rc == FREEDOM_RELAY_STEP_AMBIGUOUS) return rc;
        if (max_steps && step + 1 >= max_steps) return rc;
        worker->ops.wait_ms(worker->ops.user, POLL_INTERVAL_MS);
    }
    return FREEDOM_RELAY_STEP_OK;
}
