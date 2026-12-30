/* Read-only direct TLS socket probe for a future FV01 WebSocket client. */
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>
#include "freedom_local_user.h"
#include "freedom_ws_handshake.h"
#include "freedom_ws_frame.h"
#include "push_relay_http.h"
#include "push_relay_parse.h"
#include "../build/isrg_root_x1.h"
#include "../build/isrg_root_x2.h"

#ifndef FREEDOM_NATIVE_PARTY_PROBE
#define FREEDOM_NATIVE_PARTY_PROBE 0
#endif
#ifndef FREEDOM_NATIVE_JOIN_PROBE
#define FREEDOM_NATIVE_JOIN_PROBE 0
#endif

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

static uint32_t verify_bits;
static int verify_callback(int context, uint32_t error, void *const certs[],
                           int count, void *arg) {
    (void)context; (void)certs; (void)count; (void)arg;
    verify_bits |= error;
    return error == 0 ? 0 : -1;
}

static int tls_write_all(int connection, const void *data, size_t length) {
    const unsigned char *bytes = data;
    size_t sent = 0;
    while (sent < length) {
        int n = sceSslWrite(connection, bytes + sent, length - sent, 0);
        if (n <= 0) return n;
        sent += (size_t)n;
    }
    return (int)sent;
}

static int tls_read_all(int connection, void *data, size_t length) {
    unsigned char *bytes = data;
    size_t received = 0;
    while (received < length) {
        int n = sceSslRead(connection, bytes + received, length - received, 1);
        if (n <= 0) return n;
        received += (size_t)n;
    }
    return (int)received;
}

static int send_text(int connection, const char *message) {
    unsigned char mask[4], frame[256];
    int random_file = open("/dev/urandom", O_RDONLY);
    int mask_read = random_file >= 0 ? (int)read(random_file, mask, sizeof(mask)) : -1;
    if (random_file >= 0) close(random_file);
    if (mask_read != (int)sizeof(mask)) return -1;
    size_t length = freedom_ws_encode(1, (const uint8_t *)message, strlen(message),
                                      mask, frame, sizeof(frame));
    if (!length) return -1;
    int written = tls_write_all(connection, frame, length);
    memset(frame, 0, sizeof(frame));
    return written == (int)length ? 0 : -1;
}

static int read_frame(int connection, uint8_t *buffer, size_t capacity, FreedomWsFrame *frame) {
    if (capacity < 4 || tls_read_all(connection, buffer, 2) != 2) return -1;
    size_t header = (buffer[1] & 127) == 126 ? 4 : 2;
    if (header == 4 && tls_read_all(connection, buffer + 2, 2) != 2) return -1;
    size_t length = header == 4 ? ((size_t)buffer[2] << 8) | buffer[3] : buffer[1] & 127;
    if (length > capacity - header || tls_read_all(connection, buffer + header, length) != (int)length)
        return -1;
    return freedom_ws_decode(buffer, header + length, frame) == 1 ? 0 : -1;
}

static int contains_bytes(const uint8_t *data, size_t length, const char *needle) {
    size_t n = strlen(needle);
    if (n > length) return 0;
    for (size_t i = 0; i <= length - n; i++)
        if (memcmp(data + i, needle, n) == 0) return 1;
    return 0;
}

static int load_session(char out[44]) {
    const int32_t user = freedom_current_local_user();
    char directory[80], path[112];
    if (freedom_user_dir(user, directory, sizeof(directory)) != 0 ||
        snprintf(path, sizeof(path), "%s/session.cfg", directory) >= (int)sizeof(path)) return -1;
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) return -1;
    int file = open(path, O_RDONLY | O_NOFOLLOW);
    int n = file >= 0 ? (int)read(file, out, 44) : -1;
    if (file >= 0) close(file);
    if (freedom_user_file_end(original_euid) != 0) return -1;
    if (n != 43) return -1;
    for (int i = 0; i < 43; ++i) {
        char c = out[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_')) return -1;
    }
    out[43] = 0;
    return 0;
}

static int load_native_token(char out[44]) {
    const int32_t user = freedom_current_local_user();
    char directory[80], path[112];
    if (freedom_user_dir(user, directory, sizeof(directory)) != 0 ||
        snprintf(path, sizeof(path), "%s/account.cfg", directory) >= (int)sizeof(path)) return -1;
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) return -1;
    int file = open(path, O_RDONLY | O_NOFOLLOW);
    char contents[128] = {0};
    int n = file >= 0 ? (int)read(file, contents, sizeof(contents) - 1) : -1;
    if (file >= 0) close(file);
    if (freedom_user_file_end(original_euid) != 0 || n <= 0) return -1;
    contents[n] = 0;
    char *first = strchr(contents, ' ');
    char *second = first ? strchr(first + 1, ' ') : NULL;
    char *end = second ? strchr(second + 1, '\n') : NULL;
    if (!first || !second || !end || end[1] != 0 ||
        first == contents || second <= first + 1 ||
        (size_t)(end - second - 1) != 15) return -1;
    for (const char *p = second + 1; p < end; p++) {
        if (!( (*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
               (*p >= '0' && *p <= '9') || *p == '-' || *p == '_' )) return -1;
    }
    memcpy(out, second + 1, 15);
    out[15] = 0;
    memset(contents, 0, sizeof(contents));
    return 0;
}

static int find_native_party(char session_id[37]) {
    const int32_t user = freedom_current_local_user();
    char directory[80], path[112];
    if (freedom_user_dir(user, directory, sizeof(directory)) != 0 ||
        snprintf(path, sizeof(path), "%s/account.cfg", directory) >= (int)sizeof(path)) return -1;
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) return -1;
    FreedomPushHttp http;
    int opened = freedom_push_http_open(&http, path);
    int restored = freedom_user_file_end(original_euid);
    if (opened != 0 || restored != 0) {
        if (opened == 0) freedom_push_http_close(&http);
        return -1;
    }
    static char response[8192];
    FreedomPushHttpResult result;
    int fetched = freedom_push_http_get_json(&http,
        "/np/sessionManager/v2/users/me/partySessions", response,
        sizeof(response), &result);
    int parsed = fetched == 0 ? freedom_party_list_single(response, result.body_size,
        http.account_id, session_id) : -1;
    freedom_push_http_close(&http);
    return parsed;
}

int main(void) {
    FILE *log = fopen(FREEDOM_NATIVE_PARTY_PROBE ?
        "/data/freedom/probe_voice_native_auth.log" :
        "/data/freedom/probe_voice_tls_socket.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    char active_session[37] = {0};
    int party_lookup = FREEDOM_NATIVE_PARTY_PROBE ? find_native_party(active_session) : 0;
    if (FREEDOM_NATIVE_PARTY_PROBE) fprintf(log, "party_lookup=%d\n", party_lookup);
    int pool = -1, sock = -1, ssl = -1, connection = -1, rc;
    rc = sceNetInit();
    fprintf(log, "net_init=%d\n", rc);
    if (rc != 0) goto done;
    pool = sceNetPoolCreate("freedom_voice_tls_probe", 512 * 1024, 0);
    fprintf(log, "pool=%d\n", pool);
    if (pool < 0) goto done;
    sock = sceNetSocket("freedom_voice_tls_probe", AF_INET, SOCK_STREAM, 0);
    fprintf(log, "socket=%d\n", sock);
    if (sock < 0) goto done;
    struct timeval timeout = { 45, 0 };
    rc = sceNetSetsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    fprintf(log, "recv_timeout=%d\n", rc);
    if (rc != 0) goto done;
    rc = sceNetSetsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof(timeout));
    fprintf(log, "send_timeout=%d\n", rc);
    if (rc != 0) goto done;
    struct sockaddr_in endpoint;
    memset(&endpoint, 0, sizeof(endpoint));
    endpoint.sin_family = AF_INET;
    endpoint.sin_port = htons(443);
    endpoint.sin_addr.s_addr = inet_addr("192.0.2.100");
    rc = sceNetConnect(sock, (const struct sockaddr *)&endpoint, sizeof(endpoint));
    fprintf(log, "tcp_connect=%d\n", rc);
    if (rc != 0) goto done;
    ssl = sceSslInit(384 * 1024);
    fprintf(log, "ssl_init=%d\n", ssl);
    if (ssl < 0) goto done;
    SceSslData anchor_x1 = { isrg_root_x1, sizeof(isrg_root_x1) };
    SceSslData anchor_x2 = { isrg_root_x2, sizeof(isrg_root_x2) };
    SceSslData *anchors[] = { &anchor_x1, &anchor_x2 };
    rc = sceSslLoadCert(ssl, 2, anchors, NULL, NULL);
    fprintf(log, "load_root=%d\n", rc);
    if (rc != 0) goto done;
    connection = sceSslCreateConnection(ssl, sock, "server.example.invalid");
    fprintf(log, "ssl_connection=%d\n", connection);
    if (connection < 0) goto done;
    rc = sceSslEnableVerifyOption(connection, 0x01 | 0x04 | 0x08 | 0x10 | 0x20);
    fprintf(log, "verify_option=%d\n", rc);
    if (rc != 0) goto done;
    rc = sceSslSetVerifyCallback(connection, verify_callback, NULL);
    fprintf(log, "verify_callback=%d\n", rc);
    if (rc != 0) goto done;
    rc = sceSslConnect(connection);
    fprintf(log, "tls_connect=%d verify_bits=0x%08x\n", rc, verify_bits);
    if (rc != 0 || verify_bits != 0) goto done;
    uint8_t nonce[16];
    int random_file = open("/dev/urandom", O_RDONLY);
    int nonce_read = random_file >= 0 ? (int)read(random_file, nonce, sizeof(nonce)) : -1;
    if (random_file >= 0) close(random_file);
    if (nonce_read != (int)sizeof(nonce)) goto done;
    char key[25], accept[29];
    freedom_ws_handshake(nonce, key, accept);
    memset(nonce, 0, sizeof(nonce));
    char request[256];
    int request_length = snprintf(request, sizeof(request),
        "GET %s HTTP/1.1\r\n"
        "Host: server.example.invalid\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: %s\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n",
        FREEDOM_NATIVE_PARTY_PROBE ? "/freedom/voice/party" : "/freedom/voice", key);
    if (request_length <= 0 || request_length >= (int)sizeof(request)) goto done;
    rc = tls_write_all(connection, request, (size_t)request_length);
    fprintf(log, "tls_write=%d\n", rc);
    if (rc <= 0) goto done;
    char response[2048] = {0};
    size_t used = 0;
    while (used < sizeof(response) - 1 && !strstr(response, "\r\n\r\n")) {
        rc = sceSslRead(connection, response + used, sizeof(response) - 1 - used, 1);
        if (rc <= 0) break;
        used += (size_t)rc;
        response[used] = 0;
    }
    fprintf(log, "header_read=%zu final_read=%d\n", used, rc);
    char *end = strchr(response, '\r');
    if (end) *end = 0;
    fprintf(log, "status_line=%s\n", response);
    if (end) *end = '\r';
    int accept_valid = freedom_ws_upgrade_ok(response, used, accept);
    fprintf(log, "accept_valid=%d\n", accept_valid);
    if (!accept_valid) goto done;
    char session[44] = {0};
    rc = FREEDOM_NATIVE_PARTY_PROBE ? load_native_token(session) : load_session(session);
    fprintf(log, "credential_available=%d\n", rc == 0);
    if (rc != 0) goto done;
    char auth[96];
    int auth_length = snprintf(auth, sizeof(auth), "{\"type\":\"auth\",\"token\":\"%s\"}", session);
    memset(session, 0, sizeof(session));
    if (auth_length <= 0 || auth_length > 125) goto done;
    rc = send_text(connection, auth);
    memset(auth, 0, sizeof(auth));
    fprintf(log, "auth_frame_write=%d\n", rc == 0);
    if (rc != 0) goto done;
    unsigned char frame[2048] = {0};
    FreedomWsFrame decoded;
    rc = read_frame(connection, frame, sizeof(frame) - 1, &decoded);
    if (rc != 0) { fprintf(log, "frame_read=%d\n", rc); goto done; }
    fprintf(log, "frame_opcode=%u payload_length=%zu\n", decoded.opcode, decoded.length);
    int ready = decoded.opcode == 1 &&
        contains_bytes(decoded.payload, decoded.length, "\"type\":\"ready\"");
    fprintf(log, "ready=%d\n", ready);
    if (!ready) goto done;
    if (FREEDOM_NATIVE_PARTY_PROBE) {
        if (!FREEDOM_NATIVE_JOIN_PROBE || party_lookup != 1) goto done;
        char join[96];
        int join_length = snprintf(join, sizeof(join),
            "{\"type\":\"joinParty\",\"sessionId\":\"%s\"}", active_session);
        if (join_length <= 0 || join_length >= (int)sizeof(join) ||
            send_text(connection, join) != 0) goto done;
        rc = read_frame(connection, frame, sizeof(frame) - 1, &decoded);
        int joined = rc == 0 && decoded.opcode == 1 &&
            contains_bytes(decoded.payload, decoded.length, "\"type\":\"party\"") &&
            contains_bytes(decoded.payload, decoded.length, active_session);
        fprintf(log, "native_party_joined=%d\n", joined);
        goto done;
    }
    rc = send_text(connection, "{\"type\":\"create\"}");
    fprintf(log, "create_frame_write=%d\n", rc == 0);
    if (rc != 0) goto done;
    rc = read_frame(connection, frame, sizeof(frame) - 1, &decoded);
    if (rc != 0) { fprintf(log, "party_frame_read=%d\n", rc); goto done; }
    int party = decoded.opcode == 1 &&
        contains_bytes(decoded.payload, decoded.length, "\"type\":\"party\"");
    fprintf(log, "party_roster=%d payload_length=%zu\n", party, decoded.length);
done:
    if (connection >= 0) {
        (void)sceSslClose(connection);
        (void)sceSslDeleteConnection(connection);
    }
    if (ssl >= 0) (void)sceSslTerm(ssl);
    if (sock >= 0) (void)sceNetSocketClose(sock);
    if (pool >= 0) (void)sceNetPoolDestroy(pool);
    fclose(log);
    return 0;
}
