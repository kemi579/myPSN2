#include "push_relay_worker.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LOCAL 2000000000000000001ULL
#define CONTEXT "00000000-0000-4000-8000-000000000001"
#define SESSION "00000000-0000-4000-8000-000000000002"

typedef struct {
    char id[37];
    FreedomRelayLedgerState state;
} Entry;

typedef struct {
    char poll_response[4096];
    uint64_t now;
    uint64_t last_sequence;
    Entry entries[16];
    size_t entry_count;
    unsigned poll_calls, ack_calls, refresh_calls, deliver_calls;
    unsigned begin_calls, confirm_calls, abort_calls, reconcile_calls;
    unsigned waits;
    int ack_fail_once;
    int graph_unavailable;
    int graph_wrong_session;
    FreedomRelayDeliveryResult delivery;
    FreedomRelayDeliveryResult reconciliation;
} Fake;

static Fake *active;

int freedom_push_http_get_json(FreedomPushHttp *client, const char *path,
                               char *body, size_t capacity,
                               FreedomPushHttpResult *result) {
    assert(client->account_id == LOCAL);
    assert(strcmp(path, "/np/pushRelay/poll") == 0);
    size_t n = strlen(active->poll_response);
    assert(n + 1 <= capacity);
    memcpy(body, active->poll_response, n + 1);
    memset(result, 0, sizeof(*result));
    result->http_status = 200;
    result->body_size = n;
    ++active->poll_calls;
    return 0;
}

int freedom_push_http_post_json(FreedomPushHttp *client, const char *path,
                                const char *post_body, size_t post_size,
                                char *body, size_t capacity,
                                FreedomPushHttpResult *result) {
    assert(client->account_id == LOCAL);
    assert(strcmp(path, "/np/pushRelay/ack") == 0);
    assert(post_size == strlen(post_body));
    assert(strstr(post_body, "\"ids\":[\"") != NULL);
    ++active->ack_calls;
    if (active->ack_fail_once) {
        active->ack_fail_once = 0;
        return -1;
    }
    const char *reply = "{\"acked\":1}";
    assert(strlen(reply) + 1 <= capacity);
    strcpy(body, reply);
    memset(result, 0, sizeof(*result));
    result->http_status = 200;
    result->body_size = strlen(reply);
    return 0;
}

static uint64_t clock_ms(void *user) { return ((Fake *)user)->now; }

static int refresh_native(void *user, FreedomRelayNativeSnapshot *out) {
    Fake *f = user;
    ++f->refresh_calls;
    if (f->graph_unavailable) return -1;
    out->account_id = LOCAL;
    strcpy(out->context_id, CONTEXT);
    strcpy(out->session_id, f->graph_wrong_session ?
           "00000000-0000-4000-8000-00000000000b" : SESSION);
    out->listener_verified = 1;
    out->rtc_group_verified = 1;
    out->checked_at_monotonic_ms = f->now;
    return 0;
}

static int last_sequence(void *user, const char *context_id, uint64_t *out) {
    Fake *f = user;
    assert(strcmp(context_id, CONTEXT) == 0);
    *out = f->last_sequence;
    return 0;
}

static Entry *entry(Fake *f, const char *id) {
    for (size_t i = 0; i < f->entry_count; ++i)
        if (strcmp(f->entries[i].id, id) == 0) return &f->entries[i];
    return NULL;
}

static int lookup(void *user, const char *id, FreedomRelayLedgerState *state) {
    Entry *e = entry(user, id);
    *state = e ? e->state : FREEDOM_RELAY_LEDGER_NEW;
    return 0;
}

static int begin(void *user, const FreedomRelayEvent *event) {
    Fake *f = user;
    assert(f->entry_count < sizeof(f->entries) / sizeof(f->entries[0]));
    Entry *e = entry(f, event->id);
    if (!e) e = &f->entries[f->entry_count++];
    strcpy(e->id, event->id);
    e->state = FREEDOM_RELAY_LEDGER_ATTEMPTED;
    ++f->begin_calls;
    return 0;
}

static int confirm(void *user, const FreedomRelayEvent *event) {
    Fake *f = user;
    Entry *e = entry(f, event->id);
    assert(e && e->state == FREEDOM_RELAY_LEDGER_ATTEMPTED);
    e->state = FREEDOM_RELAY_LEDGER_CONFIRMED;
    if (event->sequence_number > f->last_sequence)
        f->last_sequence = event->sequence_number;
    ++f->confirm_calls;
    return 0;
}

static int abort_attempt(void *user, const FreedomRelayEvent *event) {
    Fake *f = user;
    Entry *e = entry(f, event->id);
    assert(e && e->state == FREEDOM_RELAY_LEDGER_ATTEMPTED);
    e->state = FREEDOM_RELAY_LEDGER_NEW;
    ++f->abort_calls;
    return 0;
}

static FreedomRelayDeliveryResult deliver(void *user,
        const FreedomRelayEvent *event,
        const FreedomRelayNativeSnapshot *snapshot) {
    Fake *f = user;
    assert(snapshot->listener_verified && snapshot->rtc_group_verified);
    assert(strcmp(event->session_id, SESSION) == 0);
    ++f->deliver_calls;
    return f->delivery;
}

static FreedomRelayDeliveryResult reconcile(void *user,
        const FreedomRelayEvent *event,
        const FreedomRelayNativeSnapshot *snapshot) {
    Fake *f = user;
    assert(event->body_data && snapshot->listener_verified);
    ++f->reconcile_calls;
    return f->reconciliation;
}

static int should_stop(void *user) { (void)user; return 0; }
static void wait_ms(void *user, unsigned milliseconds) {
    Fake *f = user;
    assert(milliseconds == 2000);
    ++f->waits;
    f->now += milliseconds;
}

static size_t read_file(const char *path, char *target, size_t capacity) {
    FILE *file = fopen(path, "rb");
    assert(file);
    size_t n = fread(target, 1, capacity - 1, file);
    assert(!ferror(file) && feof(file));
    fclose(file);
    target[n] = 0;
    return n;
}

static void member_poll(Fake *f) {
    char event[2048];
    read_file("build/relay_server_event_fixture.json", event, sizeof(event));
    int n = snprintf(f->poll_response, sizeof(f->poll_response),
        "{\"events\":[{\"id\":\"00000000-0000-4000-8000-000000000003\","
        "\"payload\":%s}],\"leaseMs\":10000}", event);
    assert(n > 0 && (size_t)n < sizeof(f->poll_response));
}

static void fixture(Fake *f, const char *path) {
    memset(f, 0, sizeof(*f));
    f->now = 1000;
    f->delivery = FREEDOM_RELAY_DELIVERY_CONFIRMED;
    f->reconciliation = FREEDOM_RELAY_DELIVERY_AMBIGUOUS;
    if (path) read_file(path, f->poll_response, sizeof(f->poll_response));
    else member_poll(f);
    active = f;
}

static FreedomRelayWorkerOps operations(Fake *f) {
    return (FreedomRelayWorkerOps){
        .user = f, .monotonic_ms = clock_ms,
        .refresh_native = refresh_native,
        .ledger_last_sequence = last_sequence, .ledger_lookup = lookup,
        .ledger_begin = begin, .ledger_confirm = confirm,
        .ledger_abort = abort_attempt, .deliver = deliver,
        .reconcile = reconcile, .should_stop = should_stop, .wait_ms = wait_ms,
    };
}

int main(void) {
    FreedomPushHttp http = { .account_id = LOCAL };
    FreedomRelayWorker *worker = malloc(sizeof(*worker));
    assert(worker);
    Fake f;
    fixture(&f, NULL);
    FreedomRelayWorkerOps ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(f.poll_calls == 1 && f.refresh_calls == 2);
    assert(f.begin_calls == 1 && f.deliver_calls == 1 &&
           f.confirm_calls == 1 && f.ack_calls == 1);
    assert(f.last_sequence == 1);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(f.deliver_calls == 1 && f.ack_calls == 2); /* durable ID dedup */

    fixture(&f, NULL);
    f.ack_fail_once = 1;
    ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_ACK);
    assert(worker->pending_ack && f.deliver_calls == 1 &&
           f.confirm_calls == 1 && f.ack_calls == 1);
    strcpy(f.poll_response, "{\"events\":[],\"leaseMs\":10000}");
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(!worker->pending_ack && f.poll_calls == 2 &&
           f.deliver_calls == 1 && f.ack_calls == 2);

    fixture(&f, NULL);
    f.delivery = FREEDOM_RELAY_DELIVERY_AMBIGUOUS;
    ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_AMBIGUOUS);
    assert(f.deliver_calls == 1 && f.ack_calls == 0 &&
           f.entries[0].state == FREEDOM_RELAY_LEDGER_ATTEMPTED);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_AMBIGUOUS);
    assert(f.deliver_calls == 1 && f.reconcile_calls == 1);
    f.reconciliation = FREEDOM_RELAY_DELIVERY_CONFIRMED;
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(f.deliver_calls == 1 && f.confirm_calls == 1 && f.ack_calls == 1);

    fixture(&f, NULL);
    f.delivery = FREEDOM_RELAY_DELIVERY_NOT_STARTED;
    ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_DELIVERY_NOT_STARTED);
    assert(f.abort_calls == 1 && f.ack_calls == 0);
    f.delivery = FREEDOM_RELAY_DELIVERY_CONFIRMED;
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(f.deliver_calls == 2 && f.ack_calls == 1);

    fixture(&f, NULL);
    f.graph_wrong_session = 1;
    ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_INVALID_EVENT);
    assert(f.deliver_calls == 0 && f.ack_calls == 0);

    fixture(&f, "build/relay_parse_noseq_fixture.json");
    ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(f.deliver_calls == 1 && f.ack_calls == 1 && f.last_sequence == 0);
    assert(freedom_relay_worker_step(worker) == FREEDOM_RELAY_STEP_OK);
    assert(f.deliver_calls == 1 && f.ack_calls == 2); /* noSeq ID dedup */

    fixture(&f, "build/relay_parse_noseq_fixture.json");
    strcpy(f.poll_response, "{\"events\":[],\"leaseMs\":10000}");
    ops = operations(&f);
    assert(freedom_relay_worker_init(worker, &http, &ops) == 0);
    assert(freedom_relay_worker_run(worker, 3) == FREEDOM_RELAY_STEP_OK);
    assert(f.poll_calls == 3 && f.waits == 2);

    free(worker);
    puts("push relay worker: pass");
    return 0;
}
