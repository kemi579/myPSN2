#include "freedom_save_native.h"
#include "freedom_sha256.h"
#include "../build/isrg_root_x1.h"
#include "../build/isrg_root_x2.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <unistd.h>

#define SAVE_MAX_BYTES (256ULL * 1024ULL * 1024ULL)
#define SSL_WANT_POLLIN 0x8095f013U
#define SSL_WANT_POLLOUT 0x8095f014U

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
static const char address[] = "192.0.2.100";
typedef struct {
    int pool, socket, ssl, conn;
    uint32_t verify;
    int error;
} SaveTls;

static int verify_callback(int context, uint32_t error, void *const certs[],
                           int count, void *arg) {
    (void)context; (void)certs; (void)count;
    *(uint32_t *)arg |= error;
    return error == 0 ? 0 : -1;
}

static void tls_close(SaveTls *tls) {
    if (tls->conn >= 0) {
        (void)sceSslClose(tls->conn);
        (void)sceSslDeleteConnection(tls->conn);
    }
    if (tls->ssl >= 0) (void)sceSslTerm(tls->ssl);
    if (tls->socket >= 0) (void)sceNetSocketClose(tls->socket);
    if (tls->pool >= 0) (void)sceNetPoolDestroy(tls->pool);
    tls->conn = tls->ssl = tls->socket = tls->pool = -1;
}

static int tls_open(SaveTls *tls) {
    memset(tls, 0, sizeof(*tls));
    tls->pool = tls->socket = tls->ssl = tls->conn = -1;
    if (sceNetInit() < 0) return -1;
    tls->pool = sceNetPoolCreate("freedom_native_saves", 512 * 1024, 0);
    if (tls->pool < 0) { tls->error = tls->pool; goto fail; }
    tls->socket = sceNetSocket("freedom_native_saves", AF_INET, SOCK_STREAM, 0);
    if (tls->socket < 0) { tls->error = tls->socket; goto fail; }
    struct timeval timeout = { 30, 0 };
    if ((tls->error = sceNetSetsockopt(tls->socket, SOL_SOCKET, SO_RCVTIMEO,
                                      &timeout, sizeof(timeout))) != 0 ||
        (tls->error = sceNetSetsockopt(tls->socket, SOL_SOCKET, SO_SNDTIMEO,
                                      &timeout, sizeof(timeout))) != 0) goto fail;
    struct sockaddr_in peer = {0};
    peer.sin_family = AF_INET;
    peer.sin_port = htons(443);
    peer.sin_addr.s_addr = inet_addr(address);
    if ((tls->error = sceNetConnect(tls->socket,
            (const struct sockaddr *)&peer, sizeof(peer))) != 0) goto fail;
    tls->ssl = sceSslInit(384 * 1024);
    if (tls->ssl < 0) { tls->error = tls->ssl; goto fail; }
    SceSslData x1 = {isrg_root_x1, sizeof(isrg_root_x1)};
    SceSslData x2 = {isrg_root_x2, sizeof(isrg_root_x2)};
    SceSslData *roots[] = {&x1, &x2};
    if ((tls->error = sceSslLoadCert(tls->ssl, 2, roots, NULL, NULL)) != 0) goto fail;
    tls->conn = sceSslCreateConnection(tls->ssl, tls->socket, freedom_host_name);
    if (tls->conn < 0) { tls->error = tls->conn; goto fail; }
    if ((tls->error = sceSslEnableVerifyOption(tls->conn,
            0x01 | 0x04 | 0x08 | 0x10 | 0x20)) != 0 ||
        (tls->error = sceSslSetVerifyCallback(tls->conn,
            verify_callback, &tls->verify)) != 0 ||
        (tls->error = sceSslConnect(tls->conn)) != 0 || tls->verify != 0)
        goto fail;
    return 0;
fail:
    tls_close(tls);
    return -1;
}

static int tls_write(SaveTls *tls, const void *data, size_t size) {
    const uint8_t *p = data;
    unsigned stalled = 0;
    for (size_t sent = 0; sent < size;) {
        int n = sceSslWrite(tls->conn, p + sent, size - sent, 0);
        if (n > 0) { sent += (size_t)n; stalled = 0; continue; }
        tls->error = n;
        if (((uint32_t)n == SSL_WANT_POLLIN || (uint32_t)n == SSL_WANT_POLLOUT) &&
            ++stalled < 30000) {
            usleep(1000);
            continue;
        }
        return -1;
    }
    return 0;
}

static int tls_read(SaveTls *tls, void *data, size_t size) {
    for (unsigned stalled = 0; stalled < 30000; stalled++) {
        int n = sceSslRead(tls->conn, data, size, 1);
        if (n >= 0) return n;
        tls->error = n;
        if ((uint32_t)n != SSL_WANT_POLLIN && (uint32_t)n != SSL_WANT_POLLOUT)
            return -1;
        usleep(1000);
    }
    return -1;
}

static int token_valid(const char *token) {
    if (!token || strlen(token) != 15) return 0;
    for (const char *p = token; *p; p++)
        if (!( (*p >= 'A' && *p <= 'Z') || (*p >= 'a' && *p <= 'z') ||
               (*p >= '0' && *p <= '9') || *p == '-' || *p == '_' )) return 0;
    return 1;
}
static int key_valid(const char *title, const char *name) {
    size_t n = title ? strlen(title) : 0, m = name ? strlen(name) : 0;
    if (!n || n > 32 || !m || m > 80) return 0;
    for (size_t i = 0; i < n; i++)
        if (!((title[i] >= 'A' && title[i] <= 'Z') ||
              (title[i] >= '0' && title[i] <= '9') || title[i] == '_' || title[i] == '-'))
            return 0;
    for (size_t i = 0; i < m; i++)
        if (!((name[i] >= 'A' && name[i] <= 'Z') ||
              (name[i] >= 'a' && name[i] <= 'z') ||
              (name[i] >= '0' && name[i] <= '9') ||
              name[i] == '.' || name[i] == '_' || name[i] == '-')) return 0;
    return name[0] != '.';
}

static int send_headers(SaveTls *tls, const char *method, const char token[16],
                        const char *title, const char *name, uint64_t length) {
    char request[512];
    int n = snprintf(request, sizeof(request),
        "%s /np/freedom/saves/%s/%s HTTP/1.1\r\n"
        "Host: %s\r\nAuthorization: Bearer %s\r\n"
        "Accept: application/json\r\nAccept-Encoding: identity\r\n"
        "Connection: close\r\n%s%s",
        method, title, name, freedom_host_name, token,
        strcmp(method, "PUT") == 0 ?
        "Content-Type: application/octet-stream\r\nIf-None-Match: *\r\n" : "",
        strcmp(method, "PUT") == 0 ? "" : "\r\n");
    if (n <= 0 || n >= (int)sizeof(request)) return -1;
    if (strcmp(method, "PUT") == 0) {
        int tail = snprintf(request + n, sizeof(request) - (size_t)n,
                            "Content-Length: %llu\r\n\r\n",
                            (unsigned long long)length);
        if (tail <= 0 || tail >= (int)(sizeof(request) - (size_t)n)) return -1;
        n += tail;
    }
    int result = tls_write(tls, request, (size_t)n);
    memset(request, 0, sizeof(request));
    return result;
}

typedef struct { int status; uint64_t length; char etag[65]; } SaveResponse;
static int read_response(SaveTls *tls, SaveResponse *response) {
    char header[4096] = {0};
    size_t used = 0;
    while (used < sizeof(header) - 1 && !strstr(header, "\r\n\r\n")) {
        int n = tls_read(tls, header + used, 1);
        if (n != 1) return -1;
        header[++used] = 0;
    }
    char *first_end = strstr(header, "\r\n");
    if (!first_end || !strstr(header, "\r\n\r\n") ||
        sscanf(header, "HTTP/1.1 %d", &response->status) != 1) return -1;
    response->length = UINT64_MAX;
    for (char *line = first_end + 2; line && *line;) {
        char *end = strstr(line, "\r\n");
        if (!end) return -1;
        if (end == line) break;
        *end = 0;
        if (strncasecmp(line, "Content-Length: ", 16) == 0) {
            char *last = NULL;
            unsigned long long length = strtoull(line + 16, &last, 10);
            if (!last || *last || last == line + 16) return -1;
            response->length = length;
        } else if (strncasecmp(line, "ETag: \"", 7) == 0) {
            if (strlen(line + 7) == 65 && line[71] == '"') {
                memcpy(response->etag, line + 7, 64);
                response->etag[64] = 0;
            }
        }
        line = end + 2;
    }
    return 0;
}

static void finish_result(FreedomSaveResult *result, SaveTls *tls) {
    result->native_error = tls->error;
    result->verify_error = tls->verify;
    tls_close(tls);
}

int freedom_save_upload_new(const char token[16], const char *title_id,
                            const char *file_name, const char *local_path,
                            FreedomSaveResult *result) {
    if (!result) return -1;
    memset(result, 0, sizeof(*result));
    if (!token_valid(token) || !key_valid(title_id, file_name) || !local_path)
        return -1;
    int fd = open(local_path, O_RDONLY | O_NOFOLLOW);
    if (fd < 0) return -1;
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size <= 0 ||
        (uint64_t)st.st_size > SAVE_MAX_BYTES) { close(fd); return -1; }
    SaveTls tls;
    if (tls_open(&tls) != 0) { finish_result(result, &tls); close(fd); return -1; }
    if (send_headers(&tls, "PUT", token, title_id, file_name, st.st_size) != 0) {
        finish_result(result, &tls); close(fd); return -1;
    }
    FreedomSha256 sha;
    freedom_sha256_init(&sha);
    uint8_t chunk[16384];
    uint64_t sent = 0;
    while (sent < (uint64_t)st.st_size) {
        size_t want = (uint64_t)st.st_size - sent > sizeof(chunk)
            ? sizeof(chunk) : (size_t)((uint64_t)st.st_size - sent);
        ssize_t n = read(fd, chunk, want);
        if (n <= 0 || tls_write(&tls, chunk, (size_t)n) != 0) {
            finish_result(result, &tls); close(fd); return -1;
        }
        freedom_sha256_update(&sha, chunk, (size_t)n);
        sent += (size_t)n;
    }
    close(fd);
    uint8_t digest[32];
    freedom_sha256_final(&sha, digest);
    freedom_sha256_hex(digest, result->sha256);
    result->bytes = sent;
    SaveResponse response = {0};
    if (read_response(&tls, &response) != 0) {
        finish_result(result, &tls); return -1;
    }
    result->status = response.status;
    if (response.status == 201 && response.length > 0 && response.length < 8192) {
        char body[8192];
        size_t used = 0;
        while (used < response.length) {
            int n = tls_read(&tls, body + used, (size_t)(response.length - used));
            if (n <= 0) { finish_result(result, &tls); return -1; }
            used += (size_t)n;
        }
        body[used] = 0;
        char *digest_field = strstr(body, "\"sha256\":\"");
        if (!digest_field || strlen(digest_field) < 75 ||
            strncmp(digest_field + 10, result->sha256, 64) != 0 ||
            digest_field[74] != '"') {
            finish_result(result, &tls);
            return -1;
        }
    } else if (response.status == 201) {
        finish_result(result, &tls);
        return -1;
    }
    finish_result(result, &tls);
    return response.status == 201 ? 0 : -1;
}

int freedom_save_download_stage(const char token[16], const char *title_id,
                                const char *file_name, const char *stage_path,
                                FreedomSaveResult *result) {
    if (!result) return -1;
    memset(result, 0, sizeof(*result));
    if (!token_valid(token) || !key_valid(title_id, file_name) || !stage_path)
        return -1;
    SaveTls tls;
    if (tls_open(&tls) != 0) { finish_result(result, &tls); return -1; }
    if (send_headers(&tls, "GET", token, title_id, file_name, 0) != 0) {
        finish_result(result, &tls); return -1;
    }
    SaveResponse response = {0};
    if (read_response(&tls, &response) != 0) {
        finish_result(result, &tls); return -1;
    }
    result->status = response.status;
    if (response.status != 200 || response.length == 0 ||
        response.length > SAVE_MAX_BYTES || !response.etag[0]) {
        finish_result(result, &tls); return -1;
    }
    int fd = open(stage_path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
    if (fd < 0) { finish_result(result, &tls); return -1; }
    FreedomSha256 sha;
    freedom_sha256_init(&sha);
    uint8_t chunk[16384];
    uint64_t received = 0;
    int okay = 0;
    while (received < response.length) {
        size_t want = response.length - received > sizeof(chunk)
            ? sizeof(chunk) : (size_t)(response.length - received);
        int n = tls_read(&tls, chunk, want);
        if (n <= 0) goto done;
        size_t written = 0;
        while (written < (size_t)n) {
            ssize_t w = write(fd, chunk + written, (size_t)n - written);
            if (w <= 0) goto done;
            written += (size_t)w;
        }
        freedom_sha256_update(&sha, chunk, (size_t)n);
        received += (size_t)n;
    }
    uint8_t digest[32];
    freedom_sha256_final(&sha, digest);
    freedom_sha256_hex(digest, result->sha256);
    result->bytes = received;
    if (strcmp(result->sha256, response.etag) != 0 || fsync(fd) != 0) goto done;
    okay = 1;
done:
    close(fd);
    if (!okay) unlink(stage_path);
    finish_result(result, &tls);
    return okay ? 0 : -1;
}

int freedom_save_delete(const char token[16], const char *title_id,
                        const char *file_name, FreedomSaveResult *result) {
    if (!result) return -1;
    memset(result, 0, sizeof(*result));
    if (!token_valid(token) || !key_valid(title_id, file_name)) return -1;
    SaveTls tls;
    if (tls_open(&tls) != 0) { finish_result(result, &tls); return -1; }
    if (send_headers(&tls, "DELETE", token, title_id, file_name, 0) != 0) {
        finish_result(result, &tls); return -1;
    }
    SaveResponse response = {0};
    int got = read_response(&tls, &response);
    result->status = response.status;
    finish_result(result, &tls);
    return got == 0 && response.status == 200 ? 0 : -1;
}
