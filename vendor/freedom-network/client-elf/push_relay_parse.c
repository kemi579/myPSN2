#include "push_relay_parse.h"

#include <limits.h>
#include <string.h>

typedef enum { J_OBJECT, J_ARRAY, J_STRING, J_NUMBER, J_TRUE, J_FALSE, J_NULL } Kind;
typedef struct { size_t start, end; Kind kind; int present; } Span;
typedef struct { const char *src; size_t len, pos; unsigned nodes; } Cursor;
typedef struct { const char *key; Span span; } Field;

#define MAX_JSON_DEPTH 20u
#define MAX_JSON_NODES 4096u
#define ARRAY_ITEMS_MAX FREEDOM_RELAY_MAX_EVENTS

static void space(Cursor *c) {
    while (c->pos < c->len && (c->src[c->pos] == ' ' ||
           c->src[c->pos] == '\n' || c->src[c->pos] == '\r' ||
           c->src[c->pos] == '\t')) ++c->pos;
}

static int hex(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
           (c >= 'A' && c <= 'F');
}

static unsigned hex_value(char c) {
    if (c >= '0' && c <= '9') return (unsigned)(c - '0');
    if (c >= 'a' && c <= 'f') return (unsigned)(c - 'a' + 10);
    return (unsigned)(c - 'A' + 10);
}

static unsigned hex4(const char *text) {
    return (hex_value(text[0]) << 12) | (hex_value(text[1]) << 8) |
           (hex_value(text[2]) << 4) | hex_value(text[3]);
}

static int utf8(Cursor *c, unsigned char lead) {
    unsigned need;
    if (lead >= 0xc2 && lead <= 0xdf) need = 1;
    else if (lead >= 0xe0 && lead <= 0xef) need = 2;
    else if (lead >= 0xf0 && lead <= 0xf4) need = 3;
    else return -1;
    if (c->len - c->pos < need) return -1;
    unsigned char first = (unsigned char)c->src[c->pos];
    if ((first & 0xc0) != 0x80 ||
        (lead == 0xe0 && first < 0xa0) ||
        (lead == 0xed && first >= 0xa0) ||
        (lead == 0xf0 && first < 0x90) ||
        (lead == 0xf4 && first >= 0x90)) return -1;
    for (unsigned i = 1; i < need; ++i) {
        if (((unsigned char)c->src[c->pos + i] & 0xc0) != 0x80) return -1;
    }
    c->pos += need;
    return 0;
}

static int quoted(Cursor *c, Span *span) {
    if (c->pos >= c->len || c->src[c->pos] != '"') return -1;
    size_t start = c->pos++;
    while (c->pos < c->len) {
        unsigned char ch = (unsigned char)c->src[c->pos++];
        if (ch == '"') {
            *span = (Span){ start, c->pos, J_STRING, 1 };
            return 0;
        }
        if (ch < 0x20) return -1;
        if (ch == '\\') {
            if (c->pos >= c->len) return -1;
            char esc = c->src[c->pos++];
            if (esc == 'u') {
                if (c->len - c->pos < 4) return -1;
                for (unsigned i = 0; i < 4; ++i)
                    if (!hex(c->src[c->pos + i])) return -1;
                unsigned codepoint = hex4(c->src + c->pos);
                c->pos += 4;
                if (codepoint >= 0xd800 && codepoint <= 0xdbff) {
                    if (c->len - c->pos < 6 || c->src[c->pos] != '\\' ||
                        c->src[c->pos + 1] != 'u') return -1;
                    for (unsigned i = 0; i < 4; ++i)
                        if (!hex(c->src[c->pos + 2 + i])) return -1;
                    unsigned second = hex4(c->src + c->pos + 2);
                    if (second < 0xdc00 || second > 0xdfff) return -1;
                    c->pos += 6;
                } else if (codepoint >= 0xdc00 && codepoint <= 0xdfff)
                    return -1;
            } else if (!esc || !strchr("\"\\/bfnrt", esc)) return -1;
        } else if (ch >= 0x80 && utf8(c, ch) != 0) return -1;
    }
    return -1;
}

static int value(Cursor *c, Span *out, unsigned depth);

static int sequence(Cursor *c, char close, unsigned depth) {
    ++c->pos;
    space(c);
    if (c->pos < c->len && c->src[c->pos] == close) { ++c->pos; return 0; }
    for (;;) {
        Span ignored;
        if (close == '}' && quoted(c, &ignored) != 0) return -1;
        if (close == '}') {
            space(c);
            if (c->pos >= c->len || c->src[c->pos++] != ':') return -1;
        }
        if (value(c, &ignored, depth + 1) != 0) return -1;
        space(c);
        if (c->pos >= c->len) return -1;
        char next = c->src[c->pos++];
        if (next == close) return 0;
        if (next != ',') return -1;
        space(c);
    }
}

static int number(Cursor *c) {
    if (c->src[c->pos] == '-') ++c->pos;
    if (c->pos >= c->len) return -1;
    if (c->src[c->pos] == '0') ++c->pos;
    else {
        if (c->src[c->pos] < '1' || c->src[c->pos] > '9') return -1;
        do { ++c->pos; }
        while (c->pos < c->len && c->src[c->pos] >= '0' && c->src[c->pos] <= '9');
    }
    if (c->pos < c->len && c->src[c->pos] == '.') {
        ++c->pos;
        if (c->pos >= c->len || c->src[c->pos] < '0' || c->src[c->pos] > '9') return -1;
        do { ++c->pos; }
        while (c->pos < c->len && c->src[c->pos] >= '0' && c->src[c->pos] <= '9');
    }
    if (c->pos < c->len && (c->src[c->pos] == 'e' || c->src[c->pos] == 'E')) {
        ++c->pos;
        if (c->pos < c->len && (c->src[c->pos] == '+' || c->src[c->pos] == '-')) ++c->pos;
        if (c->pos >= c->len || c->src[c->pos] < '0' || c->src[c->pos] > '9') return -1;
        do { ++c->pos; }
        while (c->pos < c->len && c->src[c->pos] >= '0' && c->src[c->pos] <= '9');
    }
    return 0;
}

static int literal(Cursor *c, const char *text) {
    size_t n = strlen(text);
    if (c->len - c->pos < n || memcmp(c->src + c->pos, text, n) != 0) return -1;
    c->pos += n;
    return 0;
}

static int value(Cursor *c, Span *out, unsigned depth) {
    if (depth > MAX_JSON_DEPTH || ++c->nodes > MAX_JSON_NODES) return -1;
    space(c);
    if (c->pos >= c->len) return -1;
    size_t start = c->pos;
    char lead = c->src[c->pos];
    Kind kind;
    if (lead == '{') { kind = J_OBJECT; if (sequence(c, '}', depth) != 0) return -1; }
    else if (lead == '[') { kind = J_ARRAY; if (sequence(c, ']', depth) != 0) return -1; }
    else if (lead == '"') return quoted(c, out);
    else if (lead == 't') { kind = J_TRUE; if (literal(c, "true") != 0) return -1; }
    else if (lead == 'f') { kind = J_FALSE; if (literal(c, "false") != 0) return -1; }
    else if (lead == 'n') { kind = J_NULL; if (literal(c, "null") != 0) return -1; }
    else { kind = J_NUMBER; if (number(c) != 0) return -1; }
    *out = (Span){ start, c->pos, kind, 1 };
    return 0;
}

/* All contract keys are unescaped ASCII. Reject escaped aliases and duplicate
 * recognized keys rather than leaving their interpretation to another parser. */
static int fields(const char *src, Span object, Field *list, size_t count,
                  int allow_unknown) {
    if (!object.present || object.kind != J_OBJECT) return -1;
    Cursor c = { src, object.end, object.start, 0 };
    ++c.pos;
    space(&c);
    if (c.pos < c.len && c.src[c.pos] == '}') return 0;
    for (;;) {
        Span key, item;
        if (quoted(&c, &key) != 0) return -1;
        const char *begin = src + key.start + 1;
        size_t n = key.end - key.start - 2;
        if (memchr(begin, '\\', n)) return -1;
        size_t i;
        for (i = 0; i < count; ++i) {
            if (strlen(list[i].key) == n && memcmp(begin, list[i].key, n) == 0) break;
        }
        if (i == count && !allow_unknown) return -1;
        space(&c);
        if (c.pos >= c.len || c.src[c.pos++] != ':') return -1;
        if (value(&c, &item, 1) != 0) return -1;
        if (i < count) {
            if (list[i].span.present) return -1;
            list[i].span = item;
        }
        space(&c);
        if (c.pos >= c.len) return -1;
        char next = c.src[c.pos++];
        if (next == '}') return c.pos == object.end ? 0 : -1;
        if (next != ',') return -1;
        space(&c);
    }
}

static int items(const char *src, Span array, Span *out, size_t limit, size_t *count) {
    if (!array.present || array.kind != J_ARRAY) return -1;
    Cursor c = { src, array.end, array.start + 1, 0 };
    *count = 0;
    space(&c);
    if (c.pos < c.len && c.src[c.pos] == ']') return 0;
    for (;;) {
        if (*count >= limit || value(&c, &out[*count], 1) != 0) return -1;
        ++*count;
        space(&c);
        if (c.pos >= c.len) return -1;
        char next = c.src[c.pos++];
        if (next == ']') return c.pos == array.end ? 0 : -1;
        if (next != ',') return -1;
        space(&c);
    }
}

static int ascii(const char *src, Span span, char *dst, size_t capacity) {
    if (!span.present || span.kind != J_STRING || span.end - span.start < 2) return -1;
    size_t n = span.end - span.start - 2;
    if (n == 0 || n >= capacity) return -1;
    for (size_t i = 0; i < n; ++i) {
        unsigned char c = (unsigned char)src[span.start + 1 + i];
        if (c < 0x21 || c > 0x7e || c == '"' || c == '\\') return -1;
    }
    memcpy(dst, src + span.start + 1, n);
    dst[n] = 0;
    return 0;
}

static int decoded_string_size(const char *src, Span span, size_t limit,
                               size_t *out) {
    if (!span.present || span.kind != J_STRING) return -1;
    size_t used = 0;
    size_t pos = span.start + 1;
    const size_t end = span.end - 1;
    while (pos < end) {
        size_t add = 1;
        if (src[pos++] == '\\') {
            char esc = src[pos++]; /* quoted() already validated the escape. */
            if (esc == 'u') {
                unsigned codepoint = hex4(src + pos);
                pos += 4;
                if (codepoint >= 0xd800 && codepoint <= 0xdbff) {
                    unsigned low = hex4(src + pos + 2);
                    codepoint = 0x10000 + ((codepoint - 0xd800) << 10) +
                                (low - 0xdc00);
                    pos += 6;
                }
                add = codepoint < 0x80 ? 1 : codepoint < 0x800 ? 2 :
                      codepoint < 0x10000 ? 3 : 4;
            }
        }
        if (add > limit - used) return -1;
        used += add;
    }
    *out = used;
    return 0;
}

static int equal_string(const char *src, Span span, const char *wanted) {
    size_t n = strlen(wanted);
    return span.present && span.kind == J_STRING &&
           span.end - span.start == n + 2 &&
           memcmp(src + span.start + 1, wanted, n) == 0 ? 0 : -1;
}

static int unsigned_integer(const char *src, Span span, uint64_t *out,
                            int quoted) {
    if (!span.present || span.kind != (quoted ? J_STRING : J_NUMBER)) return -1;
    size_t start = span.start + (quoted ? 1 : 0);
    size_t end = span.end - (quoted ? 1 : 0);
    if (start == end || end - start > 20 ||
        (end - start > 1 && src[start] == '0')) return -1;
    uint64_t number_value = 0;
    for (size_t i = start; i < end; ++i) {
        char d = src[i];
        if (d < '0' || d > '9' || number_value > (UINT64_MAX - (unsigned)(d - '0')) / 10)
            return -1;
        number_value = number_value * 10 + (unsigned)(d - '0');
    }
    *out = number_value;
    return 0;
}

static int uuid(const char *src, Span span, char out[37]) {
    if (!span.present || span.kind != J_STRING || span.end - span.start != 38) return -1;
    const char *id = src + span.start + 1;
    for (size_t i = 0; i < 36; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (id[i] != '-') return -1;
        } else if (!((id[i] >= '0' && id[i] <= '9') ||
                     (id[i] >= 'a' && id[i] <= 'f'))) return -1;
    }
    memcpy(out, id, 36);
    out[36] = 0;
    return 0;
}

static int canonical_uuid(const char *id) {
    if (!id || strlen(id) != 36) return -1;
    for (size_t i = 0; i < 36; ++i) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (id[i] != '-') return -1;
        } else if (!((id[i] >= '0' && id[i] <= '9') ||
                     (id[i] >= 'a' && id[i] <= 'f'))) return -1;
    }
    return 0;
}

static int platform(const char *src, Span span) {
    Span entry[1]; size_t count;
    return items(src, span, entry, 1, &count) == 0 && count == 1 &&
           equal_string(src, entry[0], "PROSPERO") == 0 ? 0 : -1;
}

static int check_sender(const char *src, Span object, uint64_t member_id,
                        const char *member_name) {
    Field sender[] = { {"accountId", {0}}, {"onlineId", {0}}, {"platform", {0}} };
    uint64_t id; char name[17];
    if (fields(src, object, sender, 3, 0) != 0 ||
        unsigned_integer(src, sender[0].span, &id, 1) != 0 || id != member_id ||
        ascii(src, sender[1].span, name, sizeof(name)) != 0 ||
        strcmp(name, member_name) != 0 ||
        equal_string(src, sender[2].span, "PROSPERO") != 0) return -1;
    return 0;
}

static int member(const char *src, Span data, uint64_t local,
                  FreedomRelayEvent *event) {
    Field details[] = { {"members", {0}}, {"sessionId", {0}},
                        {"customProperties", {0}} };
    if (fields(src, data, details, 3, 0) != 0) return -1;
    Span one[1]; size_t count;
    if (items(src, details[0].span, one, 1, &count) != 0 || count != 1) return -1;
    Field m[] = { {"accountId", {0}}, {"platform", {0}}, {"onlineId", {0}},
                  {"joinTimestamp", {0}}, {"deviceUniqueId", {0}},
                  {"joinOrder", {0}}, {"voiceChatActivated", {0}},
                  {"isOnShareScreen", {0}}, {"customFlag1", {0}},
                  {"customData1", {0}}, {"customData2", {0}},
                  {"customData3", {0}}, {"customData4", {0}} };
    char name[17]; uint64_t id, numeric;
    if (fields(src, one[0], m, sizeof(m) / sizeof(m[0]), 0) != 0 ||
        unsigned_integer(src, m[0].span, &id, 1) != 0 || id == local ||
        equal_string(src, m[1].span, "PROSPERO") != 0 ||
        ascii(src, m[2].span, name, sizeof(name)) != 0) return -1;
    if (m[3].span.present && (unsigned_integer(src, m[3].span, &numeric, 0) != 0 ||
        numeric > 9007199254740991ULL)) return -1;
    if (m[5].span.present && (unsigned_integer(src, m[5].span, &numeric, 0) != 0 ||
        numeric > UINT32_MAX)) return -1;
    if (m[4].span.present && (m[4].span.kind != J_STRING ||
        m[4].span.end - m[4].span.start > 130)) return -1;
    for (size_t i = 6; i <= 8; ++i)
        if (m[i].span.present && m[i].span.kind != J_TRUE &&
            m[i].span.kind != J_FALSE) return -1;
    for (size_t i = 9; i <= 12; ++i)
        if (m[i].span.present && (m[i].span.kind != J_STRING ||
            m[i].span.end - m[i].span.start > 1026)) return -1;
    Field properties[] = { {"from", {0}} };
    if (fields(src, details[2].span, properties, 1, 0) != 0 ||
        check_sender(src, properties[0].span, id, name) != 0) return -1;
    event->from_account_id = id;
    event->member_voice_active = m[6].span.kind == J_TRUE && m[6].span.present;
    event->member_delivery_ready = 1;
    return 0;
}

static int custom_message(const char *src, Span message, Span owner,
                          Span properties, uint64_t local,
                          FreedomRelayEvent *event) {
    Field content[] = { {"channel", {0}}, {"payload", {0}} };
    Field sender[] = { {"accountId", {0}}, {"platform", {0}},
                       {"onlineId", {0}} };
    Field props[] = { {"from", {0}} };
    uint64_t id;
    char name[17];
    if (fields(src, message, content, 2, 0) != 0 ||
        ascii(src, content[0].span, event->channel,
              sizeof(event->channel)) != 0 ||
        decoded_string_size(src, content[1].span, 0x4000,
                            &event->signaling_payload_size) != 0 ||
        fields(src, owner, sender, 3, 0) != 0 ||
        unsigned_integer(src, sender[0].span, &id, 1) != 0 || id == local ||
        equal_string(src, sender[1].span, "PROSPERO") != 0 ||
        ascii(src, sender[2].span, name, sizeof(name)) != 0 ||
        fields(src, properties, props, 1, 0) != 0 ||
        check_sender(src, props[0].span, id, name) != 0) return -1;
    event->from_account_id = id;
    event->signaling_validated = 1;
    return 0;
}

static int parse_event(const char *src, Span wrapper, uint64_t expected_account,
                       const char *expected_context, const char *expected_session,
                       uint64_t *sequence, FreedomRelayEvent *out) {
    Field wrapped[] = { {"id", {0}}, {"payload", {0}} };
    if (fields(src, wrapper, wrapped, 2, 0) != 0 ||
        uuid(src, wrapped[0].span, out->id) != 0) return -1;
    Field p[] = { {"version", {0}}, {"method", {0}}, {"dataType", {0}},
                  {"to", {0}}, {"body", {0}}, {"contexts", {0}} };
    uint64_t method;
    if (fields(src, wrapped[1].span, p, 6, 0) != 0 ||
        equal_string(src, p[0].span, "2.1") != 0 ||
        unsigned_integer(src, p[1].span, &method, 0) != 0 || method != 3001 ||
        ascii(src, p[2].span, out->data_type, sizeof(out->data_type)) != 0) return -1;
    if (strcmp(out->data_type, "psn:sessionManager:sys:v2:ps:members:created") == 0)
        out->topic = FREEDOM_RELAY_MEMBERS_CREATED;
    else if (strcmp(out->data_type, "psn:sessionManager:sys:v2:ps:bridges:created") == 0)
        out->topic = FREEDOM_RELAY_BRIDGES_CREATED;
    else if (strcmp(out->data_type, "psn:sessionManager:sys:v2:ps:customMessage:created") == 0)
        out->topic = FREEDOM_RELAY_CUSTOM_MESSAGE_CREATED;
    else if (strcmp(out->data_type, "psn:sessionManager:sys:v2:ps:customMessage:noSeq:created") == 0)
        out->topic = FREEDOM_RELAY_CUSTOM_MESSAGE_NOSEQ_CREATED;
    else return -1;

    Field to[] = { {"accountId", {0}}, {"onlineId", {0}}, {"platform", {0}},
                   {"isSystemOnly", {0}}, {"toSystem", {0}} };
    char recipient_name[17];
    if (fields(src, p[3].span, to, 5, 0) != 0 ||
        unsigned_integer(src, to[0].span, &out->to_account_id, 0) != 0 ||
        out->to_account_id != expected_account || platform(src, to[2].span) != 0)
        return -1;
    if (to[1].span.present &&
        ascii(src, to[1].span, recipient_name, sizeof(recipient_name)) != 0)
        return -1;
    for (size_t i = 3; i <= 4; ++i)
        if (to[i].span.present && to[i].span.kind != J_TRUE &&
            to[i].span.kind != J_FALSE) return -1;

    if (out->topic != FREEDOM_RELAY_CUSTOM_MESSAGE_NOSEQ_CREATED) {
        Span one[1]; size_t count;
        if (items(src, p[5].span, one, 1, &count) != 0 || count != 1) return -1;
        Field context[] = { {"contextId", {0}}, {"sequenceNumber", {0}} };
        uint64_t incoming;
        if (fields(src, one[0], context, 2, 0) != 0 ||
            uuid(src, context[0].span, out->context_id) != 0 ||
            strcmp(out->context_id, expected_context) != 0 ||
            unsigned_integer(src, context[1].span, &incoming, 0) != 0 ||
            incoming == 0 || incoming >= (1ULL << 63) || incoming <= *sequence)
            return -1;
        *sequence = incoming;
        out->sequence_number = incoming;
    } else if (p[5].span.present) return -1;

    Field body[] = { {"data", {0}} };
    if (fields(src, p[4].span, body, 1, 0) != 0 ||
        !body[0].span.present || body[0].span.kind != J_OBJECT) return -1;
    out->body_data = src + body[0].span.start;
    out->body_data_size = body[0].span.end - body[0].span.start;
    if (out->body_data_size > (out->topic == FREEDOM_RELAY_MEMBERS_CREATED ?
                               0x4000u : 0x8000u)) return -1;
    Field data[] = { {"sessionId", {0}}, {"members", {0}},
                     {"customProperties", {0}}, {"bridges", {0}},
                     {"customMessage", {0}}, {"owner", {0}} };
    if (fields(src, body[0].span, data, 6, 0) != 0 ||
        uuid(src, data[0].span, out->session_id) != 0 ||
        strcmp(out->session_id, expected_session) != 0) return -1;
    if (out->topic == FREEDOM_RELAY_MEMBERS_CREATED) {
        if (data[3].span.present || data[4].span.present || data[5].span.present ||
            member(src, body[0].span, expected_account, out) != 0) return -1;
    } else if (out->topic == FREEDOM_RELAY_BRIDGES_CREATED) {
        if (!data[3].span.present || data[3].span.kind != J_ARRAY ||
            data[1].span.present || data[4].span.present || data[5].span.present)
            return -1;
    } else if (data[1].span.present || data[3].span.present ||
               custom_message(src, data[4].span, data[5].span,
                              data[2].span, expected_account, out) != 0)
        return -1;
    return 0;
}

int freedom_relay_parse_poll(const char *json, size_t length,
                             uint64_t expected_account_id,
                             const char *expected_context_id,
                             const char *expected_session_id,
                             uint64_t previous_sequence,
                             FreedomRelayBatch *out) {
    if (!json || !out || !expected_account_id || !length ||
        length > FREEDOM_RELAY_MAX_RESPONSE ||
        canonical_uuid(expected_context_id) != 0 ||
        canonical_uuid(expected_session_id) != 0) return -1;
    memset(out, 0, sizeof(*out));
    Cursor c = { json, length, 0, 0 };
    Span root;
    if (value(&c, &root, 0) != 0) return -1;
    space(&c);
    if (c.pos != length) return -1;
    Field top[] = { {"events", {0}}, {"leaseMs", {0}} };
    uint64_t lease;
    if (fields(json, root, top, 2, 0) != 0 ||
        unsigned_integer(json, top[1].span, &lease, 0) != 0 ||
        lease == 0 || lease > 60000) return -1;
    Span frames[FREEDOM_RELAY_MAX_EVENTS]; size_t count;
    if (items(json, top[0].span, frames, FREEDOM_RELAY_MAX_EVENTS, &count) != 0) return -1;
    uint64_t last = previous_sequence;
    for (size_t i = 0; i < count; ++i) {
        if (parse_event(json, frames[i], expected_account_id,
                        expected_context_id, expected_session_id,
                        &last, &out->events[i]) != 0) {
            memset(out, 0, sizeof(*out));
            return -1;
        }
        for (size_t j = 0; j < i; ++j)
            if (strcmp(out->events[i].id, out->events[j].id) == 0) {
                memset(out, 0, sizeof(*out));
                return -1;
            }
    }
    out->count = count;
    out->lease_ms = (uint32_t)lease;
    out->highest_sequence = last;
    return 0;
}

int freedom_relay_parse_ack(const char *json, size_t length,
                            unsigned *acked) {
    if (!json || !acked || !length || length > 512) return -1;
    Cursor c = { json, length, 0, 0 };
    Span root;
    if (value(&c, &root, 0) != 0) return -1;
    space(&c);
    if (c.pos != length) return -1;
    Field reply[] = { {"acked", {0}} };
    uint64_t count;
    if (fields(json, root, reply, 1, 0) != 0 ||
        unsigned_integer(json, reply[0].span, &count, 0) != 0 ||
        count > FREEDOM_RELAY_MAX_EVENTS) return -1;
    *acked = (unsigned)count;
    return 0;
}

int freedom_party_list_single(const char *json, size_t length,
                              uint64_t account_id, char session_id[37]) {
    if (!json || !session_id || !account_id || !length || length > 8192) return -1;
    session_id[0] = 0;
    Cursor c = { json, length, 0, 0 };
    Span root;
    if (value(&c, &root, 0) != 0) return -1;
    space(&c);
    if (c.pos != length) return -1;
    Field top[] = { {"v2UserPartySessions", {0}}, {"totalItemCount", {0}} };
    if (fields(json, root, top, 2, 1) != 0 ||
        !top[0].span.present || top[0].span.kind != J_ARRAY) return -1;
    uint64_t declared = 0;
    if (unsigned_integer(json, top[1].span, &declared, 0) != 0) return -1;
    Cursor array = { json, top[0].span.end, top[0].span.start + 1, 0 };
    space(&array);
    size_t count = 0;
    while (array.pos < array.len && array.src[array.pos] != ']') {
        Span entry;
        if (value(&array, &entry, 1) != 0) return -1;
        ++count;
        if (count == 1) {
            Field party[] = { {"sessionId", {0}}, {"members", {0}} };
            if (fields(json, entry, party, 2, 1) != 0 ||
                uuid(json, party[0].span, session_id) != 0 ||
                !party[1].span.present || party[1].span.kind != J_ARRAY) return -1;
            Cursor members = { json, party[1].span.end, party[1].span.start + 1, 0 };
            unsigned own = 0;
            space(&members);
            while (members.pos < members.len && members.src[members.pos] != ']') {
                Span member;
                Field id[] = { {"accountId", {0}} };
                uint64_t parsed;
                if (value(&members, &member, 1) != 0 ||
                    fields(json, member, id, 1, 1) != 0 ||
                    unsigned_integer(json, id[0].span, &parsed, 1) != 0) return -1;
                if (parsed == account_id) own++;
                space(&members);
                if (members.pos < members.len && members.src[members.pos] == ',') {
                    members.pos++;
                    space(&members);
                } else if (members.pos < members.len && members.src[members.pos] != ']') return -1;
            }
            if (own != 1) return -1;
        }
        space(&array);
        if (array.pos < array.len && array.src[array.pos] == ',') {
            array.pos++;
            space(&array);
        } else if (array.pos < array.len && array.src[array.pos] != ']') return -1;
    }
    if (array.pos + 1 != array.len || declared != count) return -1;
    if (count > 1) { session_id[0] = 0; return -2; }
    if (count == 0) { session_id[0] = 0; return 0; }
    return 1;
}
