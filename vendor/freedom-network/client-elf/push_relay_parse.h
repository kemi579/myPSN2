#ifndef FREEDOM_PUSH_RELAY_PARSE_H
#define FREEDOM_PUSH_RELAY_PARSE_H

#include <stddef.h>
#include <stdint.h>

/* A poll response is produced by server/push2-diagnostic.mjs. The parser
 * never converts a JSON number through floating point. Its body_data spans
 * borrow the caller's input buffer; keep that buffer alive until consumed. */
#define FREEDOM_RELAY_MAX_RESPONSE 61440u
#define FREEDOM_RELAY_MAX_EVENTS 8u

typedef enum {
    FREEDOM_RELAY_MEMBERS_CREATED = 1,
    FREEDOM_RELAY_BRIDGES_CREATED = 2,
    FREEDOM_RELAY_CUSTOM_MESSAGE_CREATED = 3,
    FREEDOM_RELAY_CUSTOM_MESSAGE_NOSEQ_CREATED = 4
} FreedomRelayTopic;

typedef struct {
    char id[37];                    /* relay ACK id */
    char data_type[65];             /* NUL-terminated native topic */
    FreedomRelayTopic topic;
    uint64_t to_account_id;
    char context_id[37];            /* empty for no-sequence event */
    uint64_t sequence_number;       /* zero for no-sequence event */
    char session_id[37];
    uint64_t from_account_id;       /* authenticated event sender */
    int member_voice_active;        /* member event only */
    char channel[65];               /* customMessage only */
    size_t signaling_payload_size;  /* decoded bytes, customMessage only */
    const char *body_data;          /* raw JSON object, not whole envelope */
    size_t body_data_size;
    int member_delivery_ready;      /* only validated members:created */
    int signaling_validated;        /* parser only; native delivery unverified */
} FreedomRelayEvent;

typedef struct {
    size_t count;
    uint32_t lease_ms;
    uint64_t highest_sequence;
    FreedomRelayEvent events[FREEDOM_RELAY_MAX_EVENTS];
} FreedomRelayBatch;

/* Returns 0 on a structurally and identity-valid batch, -1 on any error.
 * `expected_context_id` and `expected_session_id` must be canonical UUIDs
 * freshly read from the joined native Party2 session. `previous_sequence`
 * is the last successfully delivered sequenced event for that context.
 * No event may be ACKed or injected after a parse error. Other known topics
 * are metadata-only until their native callback paths are verified. */
int freedom_relay_parse_poll(const char *json, size_t length,
                             uint64_t expected_account_id,
                             const char *expected_context_id,
                             const char *expected_session_id,
                             uint64_t previous_sequence,
                             FreedomRelayBatch *out);

/* Strictly parse the backend's small {"acked":0..8} response. Zero is a valid
 * idempotent result when a previously acknowledged ID is retried. */
int freedom_relay_parse_ack(const char *json, size_t length,
                            unsigned *acked);

/* Parse the bound account's native party list. Returns 1 with one joined
 * session, 0 with none, -2 when multiple sessions make the active party
 * ambiguous, or -1 on malformed/mismatched data. */
int freedom_party_list_single(const char *json, size_t length,
                              uint64_t account_id, char session_id[37]);

#endif
