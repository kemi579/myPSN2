#include "freedom_voice_wss.h"
#include "freedom_ws_handshake.h"
#include "freedom_voice_packet.h"
#include "../build/isrg_root_x1.h"
#include "../build/isrg_root_x2.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#define SSL_WANT_POLLIN  0x8095F013U
#define SSL_WANT_POLLOUT 0x8095F014U

typedef struct { const unsigned char *ptr; size_t size; } SceSslData;
extern int sceNetInit(void);
extern int sceNetPoolCreate(const char *, int, int);
extern int sceNetPoolDestroy(int);
extern int sceNetSocket(const char *, int, int, int);
extern int sceNetConnect(int, const struct sockaddr *, unsigned int);
extern int sceNetSetsockopt(int, int, int, const void *, unsigned int);
extern int sceNetSocketClose(int);
extern int sceSslInit(size_t);
extern int sceSslTerm(int);
extern int sceSslCreateConnection(int, int, const char *);
extern int sceSslDeleteConnection(int);
extern int sceSslConnect(int);
extern int sceSslClose(int);
extern int sceSslWrite(int, const void *, size_t, int);
extern int sceSslRead(int, void *, size_t, int);
extern int sceSslEnableVerifyOption(int, uint32_t);
extern int sceSslLoadCert(int, int, SceSslData **, SceSslData *, SceSslData *);
extern int sceSslSetVerifyCallback(int,
    int (*)(int, uint32_t, void *const[], int, void *), void *);

extern char freedom_host_name[64]; /* myPSN2: runtime host set by resident main */
static const char endpoint[] = "192.0.2.100";

static int verify_callback(int context, uint32_t error, void *const certs[],
                           int count, void *arg) {
    (void)context; (void)certs; (void)count;
    *(uint32_t *)arg |= error;
    return error == 0 ? 0 : -1;
}

static int random_bytes(void *out, size_t size) {
    int file = open("/dev/urandom", O_RDONLY);
    if (file < 0) return -1;
    size_t used = 0;
    while (used < size) {
        ssize_t n = read(file, (uint8_t *)out + used, size - used);
        if (n <= 0) { close(file); return -1; }
        used += (size_t)n;
    }
    close(file);
    return 0;
}

static int write_all(FreedomVoiceWss *ws, const void *data, size_t size) {
    const uint8_t *bytes = data;
    size_t sent = 0;
    while (sent < size) {
        int n = sceSslWrite(ws->connection, bytes + sent, size - sent, 0);
        ws->last_io_error = (uint32_t)n;
        if (n <= 0) return -1;
        sent += (size_t)n;
    }
    return 0;
}

/* One complete masked frame, or its unsent suffix, is retained across TLS
 * WANT_POLLOUT/WANT_POLLIN. Never drop a partially transmitted frame. */
static int flush_pending(FreedomVoiceWss *ws) {
    while (ws->tx_sent < ws->tx_used) {
        int n = sceSslWrite(ws->connection, ws->tx_buffer + ws->tx_sent,
                            ws->tx_used - ws->tx_sent, 0);
        ws->last_io_error = (uint32_t)n;
        if (n > 0) { ws->tx_sent += (size_t)n; continue; }
        if ((uint32_t)n == SSL_WANT_POLLIN || (uint32_t)n == SSL_WANT_POLLOUT)
            return 0;
        return -1;
    }
    ws->tx_sent = ws->tx_used = 0;
    return 1;
}

static int read_all(FreedomVoiceWss *ws, void *data, size_t size) {
    uint8_t *bytes = data;
    size_t used = 0;
    while (used < size) {
        int n = sceSslRead(ws->connection, bytes + used, size - used, 1);
        if (n <= 0) return -1;
        used += (size_t)n;
    }
    return 0;
}

int freedom_voice_wss_receive_timeout(FreedomVoiceWss *ws, unsigned milliseconds) {
    if (!ws || ws->socket < 0 || milliseconds < 10 || milliseconds > 60000) return -1;
    struct timeval timeout = { milliseconds / 1000, (milliseconds % 1000) * 1000 };
    return sceNetSetsockopt(ws->socket, SOL_SOCKET, SO_RCVTIMEO,
                            &timeout, sizeof(timeout));
}

void freedom_voice_wss_close(FreedomVoiceWss *ws) {
    if (!ws) return;
    if (ws->connection >= 0) {
        (void)sceSslClose(ws->connection);
        (void)sceSslDeleteConnection(ws->connection);
    }
    if (ws->ssl >= 0) (void)sceSslTerm(ws->ssl);
    if (ws->socket >= 0) (void)sceNetSocketClose(ws->socket);
    if (ws->pool >= 0) (void)sceNetPoolDestroy(ws->pool);
    ws->connection = ws->ssl = ws->socket = ws->pool = -1;
    ws->verify_errors = 0;
    ws->last_io_error = 0;
    memset(ws->peer_id, 0, sizeof(ws->peer_id));
    ws->peer_id_valid = 0;
    ws->nonblocking = 0;
    ws->tx_used = ws->tx_sent = 0;
    memset(ws->tx_buffer, 0, sizeof(ws->tx_buffer));
    ws->pong_pending = 0;
    ws->pong_length = 0;
    memset(ws->pong_payload, 0, sizeof(ws->pong_payload));
    ws->rx_used = 0;
}

int freedom_voice_wss_send(FreedomVoiceWss *ws, uint8_t opcode,
                           const uint8_t *payload, size_t length) {
    if (!ws || ws->connection < 0) return -1;
    uint8_t mask[4], frame[FREEDOM_WS_MAX_PAYLOAD + 8];
    if (random_bytes(mask, sizeof(mask)) != 0) return -1;
    size_t encoded = freedom_ws_encode(opcode, payload, length,
                                       mask, frame, sizeof(frame));
    if (!encoded) return -1;
    int result;
    if (ws->nonblocking) {
        result = flush_pending(ws);
        if (result >= 0 && ws->tx_used) result = 1;
        else if (result >= 0) {
            memcpy(ws->tx_buffer, frame, encoded);
            ws->tx_used = encoded;
            ws->tx_sent = 0;
            result = flush_pending(ws) < 0 ? -1 : 0;
        }
    } else {
        result = write_all(ws, frame, encoded);
    }
    memset(frame, 0, encoded);
    return result;
}

int freedom_voice_wss_send_pcm(FreedomVoiceWss *ws, const int16_t pcm[320]) {
    if (!ws || !pcm || !ws->peer_id_valid) return -1;
    uint8_t packet[FREEDOM_VOICE_PACKET_BYTES];
    if (freedom_voice_packet_encode(ws->peer_id, pcm, packet) != 0) return -1;
    int result = freedom_voice_wss_send(ws, 2, packet, sizeof(packet));
    memset(packet, 0, sizeof(packet));
    return result;
}

int freedom_voice_wss_read(FreedomVoiceWss *ws, uint8_t *buffer,
                           size_t capacity, FreedomWsFrame *frame) {
    if (!ws || ws->connection < 0 || !buffer || !frame || capacity < 4) return -1;
    if (read_all(ws, buffer, 2) != 0) return -1;
    size_t header = (buffer[1] & 127) == 126 ? 4 : 2;
    if (header == 4 && read_all(ws, buffer + 2, 2) != 0) return -1;
    size_t length = header == 4 ? ((size_t)buffer[2] << 8) | buffer[3] : buffer[1] & 127;
    if (length > capacity - header || length > FREEDOM_WS_MAX_PAYLOAD ||
        read_all(ws, buffer + header, length) != 0 ||
        freedom_ws_decode(buffer, header + length, frame) != 1) return -1;
    if (frame->opcode == 9 && freedom_voice_wss_send(ws, 10, frame->payload, frame->length) != 0)
        return -1;
    return frame->opcode == 8 ? -1 : 0;
}

int freedom_voice_wss_nonblocking(FreedomVoiceWss *ws) {
    if (!ws || ws->socket < 0) return -1;
    int flags = fcntl(ws->socket, F_GETFL, 0);
    if (flags < 0 || fcntl(ws->socket, F_SETFL, flags | O_NONBLOCK) != 0) return -1;
    ws->nonblocking = 1;
    return 0;
}

int freedom_voice_wss_poll(FreedomVoiceWss *ws, uint8_t *out,
                           size_t capacity, FreedomWsFrame *frame) {
    if (!ws || ws->connection < 0 || !out || !frame || capacity < 4) return -1;
    if (ws->tx_used && flush_pending(ws) < 0) return -1;
    if (ws->pong_pending && !ws->tx_used) {
        int sent = freedom_voice_wss_send(ws, 10, ws->pong_payload,
                                          ws->pong_length);
        if (sent < 0) return -1;
        if (sent == 0) ws->pong_pending = 0;
    }
    for (int attempt = 0; attempt < 4; attempt++) {
        FreedomWsFrame pending;
        int parsed = freedom_ws_decode(ws->rx_buffer, ws->rx_used, &pending);
        if (parsed < 0) return -1;
        if (parsed == 1) {
            if (pending.consumed > capacity) return -1;
            memcpy(out, ws->rx_buffer, pending.consumed);
            if (freedom_ws_decode(out, pending.consumed, frame) != 1) return -1;
            ws->rx_used -= pending.consumed;
            memmove(ws->rx_buffer, ws->rx_buffer + pending.consumed, ws->rx_used);
            if (frame->opcode == 8) return -1;
            if (frame->opcode == 9) {
                int sent = freedom_voice_wss_send(ws, 10, frame->payload,
                                                  frame->length);
                if (sent < 0) return -1;
                if (sent == 1) {
                    memcpy(ws->pong_payload, frame->payload, frame->length);
                    ws->pong_length = frame->length;
                    ws->pong_pending = 1;
                }
            }
            return 1;
        }
        if (ws->rx_used == sizeof(ws->rx_buffer)) return -1;
        int n = sceSslRead(ws->connection, ws->rx_buffer + ws->rx_used,
                           sizeof(ws->rx_buffer) - ws->rx_used, 1);
        ws->last_io_error = (uint32_t)n;
        if (n > 0) { ws->rx_used += (size_t)n; continue; }
        if ((uint32_t)n == SSL_WANT_POLLIN || (uint32_t)n == SSL_WANT_POLLOUT) return 0;
        return -1;
    }
    return 0;
}

static int contains(const uint8_t *haystack, size_t length, const char *needle) {
    size_t n = strlen(needle);
    if (n > length) return 0;
    for (size_t i = 0; i <= length - n; i++)
        if (memcmp(haystack + i, needle, n) == 0) return 1;
    return 0;
}

static int hex_value(uint8_t c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

/* The party roster is authenticated by WSS. Parse only the assigned identity,
 * with a strict fixed-size field, before allowing FV01 media transmission. */
static int parse_self_peer(const uint8_t *json, size_t size, uint8_t out[16]) {
    static const char marker[] = "\"selfPeerId\":\"";
    const size_t prefix = sizeof(marker) - 1;
    size_t found = 0;
    for (size_t i = 0; i + prefix + 33 <= size; i++) {
        if (memcmp(json + i, marker, prefix) != 0) continue;
        if (found++) return -1;
        if (json[i + prefix + 32] != '"') return -1;
        for (size_t j = 0; j < 16; j++) {
            int hi = hex_value(json[i + prefix + j * 2]);
            int lo = hex_value(json[i + prefix + j * 2 + 1]);
            if (hi < 0 || lo < 0) return -1;
            out[j] = (uint8_t)((hi << 4) | lo);
        }
    }
    return found == 1 ? 0 : -1;
}

static int valid_token(const char *token) {
    if (!token || strlen(token) != 15) return 0;
    for (const char *p = token; *p; p++)
        if (!( (*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
               (*p >= '0' && *p <= '9') || *p == '-' || *p == '_' )) return 0;
    return 1;
}

int freedom_voice_wss_open(FreedomVoiceWss *ws, const char token[16]) {
    if (!ws || !valid_token(token)) return -1;
    ws->open_stage = 0;
    ws->pool = ws->socket = ws->ssl = ws->connection = -1;
    ws->verify_errors = 0;
    ws->last_io_error = 0;
    memset(ws->peer_id, 0, sizeof(ws->peer_id));
    ws->peer_id_valid = 0;
    ws->nonblocking = 0;
    ws->tx_used = ws->tx_sent = 0;
    ws->pong_pending = 0;
    ws->pong_length = 0;
    ws->rx_used = 0;
    int result = -1;
    ws->open_stage = 1;
    if (sceNetInit() != 0) goto fail;
    ws->open_stage = 2;
    ws->pool = sceNetPoolCreate("freedom_native_voice", 512 * 1024, 0);
    if (ws->pool < 0) goto fail;
    ws->open_stage = 3;
    ws->socket = sceNetSocket("freedom_native_voice", AF_INET, SOCK_STREAM, 0);
    if (ws->socket < 0 || freedom_voice_wss_receive_timeout(ws, 10000) != 0) goto fail;
    ws->open_stage = 4;
    struct timeval send_timeout = {10, 0};
    if (sceNetSetsockopt(ws->socket, SOL_SOCKET, SO_SNDTIMEO,
                         &send_timeout, sizeof(send_timeout)) != 0) goto fail;
    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_port = htons(443);
    address.sin_addr.s_addr = inet_addr(endpoint);
    ws->open_stage = 5;
    if (sceNetConnect(ws->socket, (const struct sockaddr *)&address, sizeof(address)) != 0) goto fail;
    ws->open_stage = 6;
    ws->ssl = sceSslInit(384 * 1024);
    if (ws->ssl < 0) goto fail;
    ws->open_stage = 7;
    SceSslData x1 = { isrg_root_x1, sizeof(isrg_root_x1) };
    SceSslData x2 = { isrg_root_x2, sizeof(isrg_root_x2) };
    SceSslData *roots[] = { &x1, &x2 };
    if (sceSslLoadCert(ws->ssl, 2, roots, NULL, NULL) != 0) goto fail;
    ws->open_stage = 8;
    ws->connection = sceSslCreateConnection(ws->ssl, ws->socket, freedom_host_name);
    if (ws->connection < 0 ||
        sceSslEnableVerifyOption(ws->connection, 0x01 | 0x04 | 0x08 | 0x10 | 0x20) != 0 ||
        sceSslSetVerifyCallback(ws->connection, verify_callback, &ws->verify_errors) != 0 ||
        sceSslConnect(ws->connection) != 0 || ws->verify_errors != 0) goto fail;
    uint8_t nonce[16];
    ws->open_stage = 9;
    if (random_bytes(nonce, sizeof(nonce)) != 0) goto fail;
    char key[25], accept[29];
    freedom_ws_handshake(nonce, key, accept);
    memset(nonce, 0, sizeof(nonce));
    char request[256];
    int n = snprintf(request, sizeof(request),
        "GET /freedom/voice/party HTTP/1.1\r\n"
        "Host: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
        "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n", freedom_host_name, key);
    ws->open_stage = 10;
    if (n <= 0 || n >= (int)sizeof(request) || write_all(ws, request, (size_t)n) != 0) goto fail;
    char response[2048] = {0};
    size_t used = 0;
    ws->open_stage = 11;
    while (used < sizeof(response) - 1 && !strstr(response, "\r\n\r\n")) {
        if (read_all(ws, response + used, 1) != 0) goto fail;
        response[++used] = 0;
    }
    ws->open_stage = 12;
    if (!freedom_ws_upgrade_ok(response, used, accept)) goto fail;
    char auth[80];
    n = snprintf(auth, sizeof(auth), "{\"type\":\"auth\",\"token\":\"%s\"}", token);
    if (n <= 0 || n >= (int)sizeof(auth)) goto fail;
    ws->open_stage = 13;
    result = freedom_voice_wss_send(ws, 1, (const uint8_t *)auth, (size_t)n);
    memset(auth, 0, sizeof(auth));
    if (result != 0) goto fail;
    uint8_t frame_buffer[512];
    FreedomWsFrame frame;
    ws->open_stage = 14;
    if (freedom_voice_wss_read(ws, frame_buffer, sizeof(frame_buffer), &frame) != 0 ||
        frame.opcode != 1 || !contains(frame.payload, frame.length, "\"type\":\"ready\"")) goto fail;
    ws->open_stage = 15;
    return 0;
fail:
    {
    uint32_t stage = ws->open_stage, verify = ws->verify_errors, io_error = ws->last_io_error;
    freedom_voice_wss_close(ws);
    ws->open_stage = stage;
    ws->verify_errors = verify;
    ws->last_io_error = io_error;
    return -1;
    }
}

int freedom_voice_wss_join(FreedomVoiceWss *ws, const char session_id[37]) {
    if (!ws || !session_id || strlen(session_id) != 36) return -1;
    for (size_t i = 0; i < 36; i++) {
        char c = session_id[i];
        if (i == 8 || i == 13 || i == 18 || i == 23) { if (c != '-') return -1; }
        else if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return -1;
    }
    char join[96];
    int n = snprintf(join, sizeof(join),
        "{\"type\":\"joinParty\",\"sessionId\":\"%s\"}", session_id);
    if (n <= 0 || n >= (int)sizeof(join) ||
        freedom_voice_wss_send(ws, 1, (const uint8_t *)join, (size_t)n) != 0) return -1;
    uint8_t buffer[8192];
    FreedomWsFrame frame;
    if (freedom_voice_wss_read(ws, buffer, sizeof(buffer), &frame) != 0 ||
        frame.opcode != 1 || !contains(frame.payload, frame.length, "\"type\":\"party\"") ||
        !contains(frame.payload, frame.length, session_id) ||
        parse_self_peer(frame.payload, frame.length, ws->peer_id) != 0) return -1;
    ws->peer_id_valid = 1;
    return 0;
}
