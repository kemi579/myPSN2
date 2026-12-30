#include "freedom_ws_handshake.h"
#include <string.h>

static uint32_t rol(uint32_t x, unsigned n) { return (x << n) | (x >> (32 - n)); }

static void sha1_block(uint32_t h[5], const uint8_t block[64]) {
    uint32_t w[80];
    for (unsigned i = 0; i < 16; i++) {
        unsigned o = i * 4;
        w[i] = ((uint32_t)block[o] << 24) | ((uint32_t)block[o + 1] << 16) |
               ((uint32_t)block[o + 2] << 8) | block[o + 3];
    }
    for (unsigned i = 16; i < 80; i++)
        w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (unsigned i = 0; i < 80; i++) {
        uint32_t f, k;
        if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
        else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
        else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
        else { f = b ^ c ^ d; k = 0xca62c1d6; }
        uint32_t t = rol(a, 5) + f + e + k + w[i];
        e = d; d = c; c = rol(b, 30); b = a; a = t;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
}

/* The handshake input is always 60 bytes: 24-byte key and 36-byte GUID. */
static void sha1_handshake(const char key[25], uint8_t digest[20]) {
    static const char guid[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    uint8_t blocks[128] = {0};
    memcpy(blocks, key, 24);
    memcpy(blocks + 24, guid, 36);
    blocks[60] = 0x80;
    blocks[126] = 1;
    blocks[127] = 0xe0; /* 60 * 8 = 480 bits */
    uint32_t h[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
    sha1_block(h, blocks);
    sha1_block(h, blocks + 64);
    for (unsigned i = 0; i < 5; i++) {
        digest[i * 4] = (uint8_t)(h[i] >> 24);
        digest[i * 4 + 1] = (uint8_t)(h[i] >> 16);
        digest[i * 4 + 2] = (uint8_t)(h[i] >> 8);
        digest[i * 4 + 3] = (uint8_t)h[i];
    }
}

static void b64(const uint8_t *src, size_t size, char *dst) {
    static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t out = 0;
    for (size_t i = 0; i < size; i += 3) {
        uint32_t v = (uint32_t)src[i] << 16;
        if (i + 1 < size) v |= (uint32_t)src[i + 1] << 8;
        if (i + 2 < size) v |= src[i + 2];
        dst[out++] = alphabet[(v >> 18) & 63];
        dst[out++] = alphabet[(v >> 12) & 63];
        dst[out++] = i + 1 < size ? alphabet[(v >> 6) & 63] : '=';
        dst[out++] = i + 2 < size ? alphabet[v & 63] : '=';
    }
    dst[out] = 0;
}

void freedom_ws_handshake(const uint8_t nonce[16], char key[25], char accept[29]) {
    uint8_t digest[20];
    b64(nonce, 16, key);
    sha1_handshake(key, digest);
    b64(digest, 20, accept);
    memset(digest, 0, sizeof(digest));
}

static int ci_equal(const char *a, size_t n, const char *b) {
    if (strlen(b) != n) return 0;
    for (size_t i = 0; i < n; i++) {
        unsigned char x = (unsigned char)a[i], y = (unsigned char)b[i];
        if (x >= 'A' && x <= 'Z') x = (unsigned char)(x + ('a' - 'A'));
        if (y >= 'A' && y <= 'Z') y = (unsigned char)(y + ('a' - 'A'));
        if (x != y) return 0;
    }
    return 1;
}

static int token_present(const char *value, size_t length, const char *token) {
    size_t pos = 0;
    while (pos < length) {
        while (pos < length && (value[pos] == ',' || value[pos] == ' ' || value[pos] == '\t')) pos++;
        size_t start = pos;
        while (pos < length && value[pos] != ',') pos++;
        size_t end = pos;
        while (end > start && (value[end - 1] == ' ' || value[end - 1] == '\t')) end--;
        if (ci_equal(value + start, end - start, token)) return 1;
    }
    return 0;
}

int freedom_ws_upgrade_ok(const char *header, size_t length, const char accept[29]) {
    if (!header || !accept || length < 16 || length > 8192) return 0;
    const char *end = header + length;
    const char *line = header;
    const char *next = NULL;
    for (const char *p = line; p + 1 < end; p++)
        if (p[0] == '\r' && p[1] == '\n') { next = p; break; }
    if (!next || (size_t)(next - line) != 32 ||
        memcmp(line, "HTTP/1.1 101 Switching Protocols", 32) != 0) return 0;
    line = next + 2;
    unsigned upgrade = 0, connection = 0, accepted = 0;
    while (line + 1 < end) {
        next = NULL;
        for (const char *p = line; p + 1 < end; p++)
            if (p[0] == '\r' && p[1] == '\n') { next = p; break; }
        if (!next) return 0;
        if (next == line) return upgrade == 1 && connection == 1 && accepted == 1;
        const char *colon = memchr(line, ':', (size_t)(next - line));
        if (!colon) return 0;
        const char *value = colon + 1;
        while (value < next && (*value == ' ' || *value == '\t')) value++;
        size_t value_len = (size_t)(next - value);
        if (ci_equal(line, (size_t)(colon - line), "Upgrade")) {
            upgrade++;
            if (!token_present(value, value_len, "websocket")) return 0;
        } else if (ci_equal(line, (size_t)(colon - line), "Connection")) {
            connection++;
            if (!token_present(value, value_len, "Upgrade")) return 0;
        } else if (ci_equal(line, (size_t)(colon - line), "Sec-WebSocket-Accept")) {
            accepted++;
            if (value_len != 28 || memcmp(value, accept, 28) != 0) return 0;
        }
        line = next + 2;
    }
    return 0;
}
