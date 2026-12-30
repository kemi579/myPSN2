#ifndef FREEDOM_PUSH_RELAY_WORKER_H
#define FREEDOM_PUSH_RELAY_WORKER_H

#include "push_relay_http.h"
#include "push_relay_parse.h"

#include <stddef.h>
#include <stdint.h>

/* The native graph reader must set these only after readback of the listener,
 * session, local account, PushContextId, and current RTC group. */
typedef struct {
    uint64_t account_id;
    char context_id[37];
    char session_id[37];
    uint64_t checked_at_monotonic_ms;
    int listener_verified;
    int rtc_group_verified;
} FreedomRelayNativeSnapshot;

typedef enum {
    FREEDOM_RELAY_LEDGER_NEW = 0,
    FREEDOM_RELAY_LEDGER_ATTEMPTED = 1,
    FREEDOM_RELAY_LEDGER_CONFIRMED = 2
} FreedomRelayLedgerState;

typedef enum {
    FREEDOM_RELAY_DELIVERY_CONFIRMED = 0,
    FREEDOM_RELAY_DELIVERY_NOT_STARTED = 1,
    FREEDOM_RELAY_DELIVERY_AMBIGUOUS = 2
} FreedomRelayDeliveryResult;

/* Journal operations must be durable before returning zero. `begin` is a
 * write-ahead attempt record; `confirm` must atomically persist the event ID
 * and (for sequenced events) its context sequence. An attempted record that
 * lacks confirmation is never blindly delivered again after a restart. */
typedef struct {
    void *user;
    uint64_t (*monotonic_ms)(void *user);
    int (*refresh_native)(void *user, FreedomRelayNativeSnapshot *snapshot);
    int (*ledger_last_sequence)(void *user, const char *context_id,
                                uint64_t *sequence);
    int (*ledger_lookup)(void *user, const char *event_id,
                         FreedomRelayLedgerState *state);
    int (*ledger_begin)(void *user, const FreedomRelayEvent *event);
    int (*ledger_confirm)(void *user, const FreedomRelayEvent *event);
    int (*ledger_abort)(void *user, const FreedomRelayEvent *event);
    FreedomRelayDeliveryResult (*deliver)(void *user,
        const FreedomRelayEvent *event,
        const FreedomRelayNativeSnapshot *snapshot);
    /* Optional read-only postcondition for an attempted event after restart.
     * Only CONFIRMED can be converted to a durable confirmation and ACK. */
    FreedomRelayDeliveryResult (*reconcile)(void *user,
        const FreedomRelayEvent *event,
        const FreedomRelayNativeSnapshot *snapshot);
    int (*should_stop)(void *user);
    void (*wait_ms)(void *user, unsigned milliseconds);
} FreedomRelayWorkerOps;

typedef enum {
    FREEDOM_RELAY_STEP_OK = 0,
    FREEDOM_RELAY_STEP_BAD_CONFIG = -1,
    FREEDOM_RELAY_STEP_HTTP = -2,
    FREEDOM_RELAY_STEP_NATIVE_UNAVAILABLE = -3,
    FREEDOM_RELAY_STEP_INVALID_EVENT = -4,
    FREEDOM_RELAY_STEP_LEDGER = -5,
    FREEDOM_RELAY_STEP_DELIVERY_NOT_STARTED = -6,
    FREEDOM_RELAY_STEP_AMBIGUOUS = -7,
    FREEDOM_RELAY_STEP_ACK = -8
} FreedomRelayStepResult;

/* Allocate the worker on the heap, not a small PS5 thread stack. The response
 * buffer is retained while its borrowed body.data spans are delivered. */
typedef struct {
    FreedomPushHttp *http;
    FreedomRelayWorkerOps ops;
    char response[FREEDOM_PUSH_HTTP_MAX_BODY + 1];
    char ack_response[256];
    char pending_ack_id[37];
    int pending_ack;
} FreedomRelayWorker;

int freedom_relay_worker_init(FreedomRelayWorker *worker, FreedomPushHttp *http,
                              const FreedomRelayWorkerOps *ops);

/* One bounded poll and delivery pass. Polling on every pass renews the server's
 * five-minute opt-in subscription even if a native delivery is unavailable. */
FreedomRelayStepResult freedom_relay_worker_step(FreedomRelayWorker *worker);

/* Dedicated-thread loop: normally poll every two seconds, with no native
 * delivery retry after an ambiguous result. `max_steps==0` means unlimited. */
FreedomRelayStepResult freedom_relay_worker_run(FreedomRelayWorker *worker,
                                                unsigned max_steps);

#endif
