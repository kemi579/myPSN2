#include "push_relay_parse.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LOCAL 2000000000000000001ULL
#define CONTEXT "00000000-0000-4000-8000-000000000001"
#define SESSION "00000000-0000-4000-8000-000000000002"

static char fixture[4096];
static char response[100000];

static void load_fixture(void) {
    FILE *f = fopen("build/relay_server_event_fixture.json", "rb");
    assert(f);
    size_t size = fread(fixture, 1, sizeof(fixture) - 1, f);
    assert(!ferror(f) && feof(f));
    fclose(f);
    fixture[size] = 0;
    assert(size > 300);
}

static size_t load_response(const char *path) {
    FILE *f = fopen(path, "rb");
    assert(f);
    size_t size = fread(response, 1, sizeof(response) - 1, f);
    assert(!ferror(f) && feof(f));
    fclose(f);
    response[size] = 0;
    return size;
}

static size_t wrap(const char *payload) {
    int n = snprintf(response, sizeof(response),
        "{\"events\":[{\"id\":\"00000000-0000-4000-8000-000000000003\","
        "\"payload\":%s}],\"leaseMs\":10000}", payload);
    assert(n > 0 && (size_t)n < sizeof(response));
    return (size_t)n;
}

static int parse(size_t size, uint64_t last, FreedomRelayBatch *batch) {
    return freedom_relay_parse_poll(response, size, LOCAL, CONTEXT, SESSION,
                                    last, batch);
}

static void alter(char *text, const char *needle, size_t offset, char value) {
    char *match = strstr(text, needle);
    assert(match && offset < strlen(needle));
    match[offset] = value;
}

static size_t replace_once(char *text, size_t capacity,
                           const char *old, const char *replacement) {
    char *at = strstr(text, old);
    assert(at);
    size_t before = (size_t)(at - text);
    size_t old_size = strlen(old);
    size_t new_size = strlen(replacement);
    size_t tail_size = strlen(at + old_size);
    assert(before + new_size + tail_size + 1 <= capacity);
    memmove(at + new_size, at + old_size, tail_size + 1);
    memcpy(at, replacement, new_size);
    return before + new_size + tail_size;
}

static int contains_span(const char *span, size_t length, const char *needle) {
    size_t n = strlen(needle);
    for (size_t i = 0; i + n <= length; ++i)
        if (memcmp(span + i, needle, n) == 0) return 1;
    return 0;
}

static size_t batch_of(unsigned count) {
    size_t used = (size_t)snprintf(response, sizeof(response), "{\"events\":[");
    for (unsigned i = 1; i <= count; ++i) {
        char event[sizeof(fixture)];
        memcpy(event, fixture, strlen(fixture) + 1);
        alter(event, "\"sequenceNumber\":1", strlen("\"sequenceNumber\":"),
              (char)('0' + i));
        int n = snprintf(response + used, sizeof(response) - used,
            "%s{\"id\":\"00000000-0000-4000-8000-%012u\",\"payload\":%s}",
            i == 1 ? "" : ",", i, event);
        assert(n > 0 && (size_t)n < sizeof(response) - used);
        used += (size_t)n;
    }
    int n = snprintf(response + used, sizeof(response) - used,
                     "],\"leaseMs\":10000}");
    assert(n > 0 && (size_t)n < sizeof(response) - used);
    return used + (size_t)n;
}

static size_t custom_frame(int no_sequence, const char *payload) {
    char event[40000];
    const char *topic = no_sequence ?
        "psn:sessionManager:sys:v2:ps:customMessage:noSeq:created" :
        "psn:sessionManager:sys:v2:ps:customMessage:created";
    const char *context = no_sequence ? "" :
        ",\"contexts\":[{\"contextId\":\"" CONTEXT
        "\",\"sequenceNumber\":1}]";
    int n = snprintf(event, sizeof(event),
        "{\"version\":\"2.1\",\"method\":3001,\"dataType\":\"%s\","
        "\"to\":{\"accountId\":1000000000000000001,\"platform\":[\"PROSPERO\"]},"
        "\"body\":{\"data\":{\"sessionId\":\"" SESSION "\","
        "\"customMessage\":{\"channel\":\"rtc\",\"payload\":\"%s\"},"
        "\"owner\":{\"accountId\":\"1000000000000000002\","
        "\"platform\":\"PROSPERO\",\"onlineId\":\"Remote\"},"
        "\"customProperties\":{\"from\":{\"accountId\":\"1000000000000000002\","
        "\"onlineId\":\"Remote\",\"platform\":\"PROSPERO\"}}}}%s}",
        topic, payload, context);
    assert(n > 0 && (size_t)n < sizeof(event));
    return wrap(event);
}

int main(int argc, char **argv) {
    if (argc == 2) {
        FreedomRelayBatch live;
        size_t live_size = load_response(argv[1]);
        if (parse(live_size, 0, &live) != 0) {
            fprintf(stderr, "captured relay response rejected\n");
            return 1;
        }
        printf("captured relay response: %zu validated event(s)\n", live.count);
        return 0;
    }
    if (argc != 1) return 2;
    load_fixture();
    FreedomRelayBatch batch;
    size_t size = wrap(fixture);
    assert(parse(size, 0, &batch) == 0);
    assert(batch.count == 1 && batch.lease_ms == 10000);
    assert(batch.events[0].to_account_id == LOCAL);
    assert(batch.events[0].from_account_id == 2000000000000000001ULL);
    assert(batch.events[0].sequence_number == 1 && batch.highest_sequence == 1);
    assert(batch.events[0].topic == FREEDOM_RELAY_MEMBERS_CREATED);
    assert(batch.events[0].member_voice_active &&
           batch.events[0].member_delivery_ready);
    assert(strcmp(batch.events[0].context_id, CONTEXT) == 0);
    assert(strcmp(batch.events[0].session_id, SESSION) == 0);
    assert(batch.events[0].body_data[0] == '{' &&
           batch.events[0].body_data[batch.events[0].body_data_size - 1] == '}');
    assert(contains_span(batch.events[0].body_data, batch.events[0].body_data_size,
                         "\"voiceChatActivated\":true"));
    assert(!contains_span(batch.events[0].body_data, batch.events[0].body_data_size,
                          "\"method\":3001"));
    assert(parse(size, 1, &batch) != 0); /* replayed context sequence */

    size = batch_of(8);
    assert(parse(size, 0, &batch) == 0);
    assert(batch.count == 8 && batch.highest_sequence == 8);
    size = batch_of(9);
    assert(parse(size, 0, &batch) != 0);

    size = wrap(fixture);
    alter(response, "\"accountId\":1000000000000000001", 30, '2');
    assert(parse(size, 0, &batch) != 0); /* foreign recipient */

    size = wrap(fixture);
    size = replace_once(response, sizeof(response),
        "\"onlineId\":\"ExampleOwner\"", "\"onlineId\":123");
    assert(parse(size, 0, &batch) != 0); /* wrong optional to.onlineId type */

    size = wrap(fixture);
    size = replace_once(response, sizeof(response),
        "\"onlineId\":\"ExampleOwner\"",
        "\"onlineId\":\"2000000000000000002\"");
    assert(parse(size, 0, &batch) != 0); /* overlong recipient name */

    size = wrap(fixture);
    alter(response, CONTEXT, 0, '3');
    assert(parse(size, 0, &batch) != 0);

    size = wrap(fixture);
    alter(response, SESSION, 0, 'd');
    assert(parse(size, 0, &batch) != 0);

    size = wrap(fixture);
    alter(response, "members:created", 0, 'M');
    assert(parse(size, 0, &batch) != 0);

    size = wrap(fixture);
    alter(response, "\"accountId\":1000000000000000001", 14, '.');
    assert(parse(size, 0, &batch) != 0); /* no floating-point account ID */

    size = wrap(fixture);
    assert(parse(size - 1, 0, &batch) != 0); /* truncated JSON */

    strcpy(response, "{\"events\":[],\"events\":[],\"leaseMs\":10000}");
    assert(parse(strlen(response), 0, &batch) != 0);

    size = wrap(fixture);
    size = replace_once(response, sizeof(response),
        "\"events\"", "\"ev\\u0065nts\"");
    assert(parse(size, 0, &batch) != 0); /* escaped Unicode key alias */

    memset(response, ' ', FREEDOM_RELAY_MAX_RESPONSE + 1);
    assert(parse(FREEDOM_RELAY_MAX_RESPONSE + 1, 0, &batch) != 0);

    size = custom_frame(1, "test\\nline");
    assert(parse(size, 0, &batch) == 0);
    assert(batch.events[0].topic == FREEDOM_RELAY_CUSTOM_MESSAGE_NOSEQ_CREATED);
    assert(batch.events[0].signaling_validated &&
           !batch.events[0].member_delivery_ready &&
           batch.events[0].context_id[0] == 0 &&
           batch.events[0].sequence_number == 0);
    assert(batch.events[0].from_account_id == 2000000000000000001ULL);
    assert(strcmp(batch.events[0].channel, "rtc") == 0);
    assert(batch.events[0].signaling_payload_size == 9);

    size = load_response("build/relay_parse_noseq_fixture.json");
    assert(parse(size, 0, &batch) == 0);
    assert(batch.events[0].topic == FREEDOM_RELAY_CUSTOM_MESSAGE_NOSEQ_CREATED);
    assert(batch.events[0].signaling_validated &&
           batch.events[0].from_account_id == 2000000000000000001ULL);

    size = custom_frame(0, "offer");
    assert(parse(size, 0, &batch) == 0);
    assert(batch.events[0].topic == FREEDOM_RELAY_CUSTOM_MESSAGE_CREATED);
    assert(batch.events[0].signaling_validated &&
           batch.events[0].sequence_number == 1);
    size = load_response("build/relay_parse_sequenced_fixture.json");
    assert(parse(size, 0, &batch) == 0);
    assert(batch.events[0].topic == FREEDOM_RELAY_CUSTOM_MESSAGE_CREATED);
    assert(batch.events[0].signaling_validated &&
           batch.events[0].sequence_number == 1);
    size = custom_frame(0, "offer");
    alter(response, "\"onlineId\":\"Remote\"", 13, 'X');
    assert(parse(size, 0, &batch) != 0); /* sender records disagree */

    char large_payload[0x4000 + 2];
    memset(large_payload, 'a', sizeof(large_payload) - 1);
    large_payload[sizeof(large_payload) - 1] = 0;
    size = custom_frame(1, large_payload);
    assert(parse(size, 0, &batch) != 0); /* signaling payload over 16 KiB */

    unsigned acked = 99;
    assert(freedom_relay_parse_ack("{\"acked\":1}", 11, &acked) == 0 && acked == 1);
    assert(freedom_relay_parse_ack("{\"acked\":0}", 11, &acked) == 0 && acked == 0);
    assert(freedom_relay_parse_ack("{\"acked\":9}", 11, &acked) != 0);
    assert(freedom_relay_parse_ack("{\"acked\":1,\"acked\":1}", 21, &acked) != 0);

    puts("push relay parser: pass");
    return 0;
}
