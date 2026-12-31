/* Offline prototype for a future native Push2 relay poller. No worker thread,
 * console patch, or server endpoint is installed by this module. */
#include "push_relay_http.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* The installed ps5-payload-sdk exports these symbols but has no SceHttp
 * headers. Signatures follow the PS4 ABI and require an on-device probe. */
extern int sceNetInit(void);
extern int sceNetPoolCreate(const char *name, int size, int flags);
extern int sceNetPoolDestroy(int pool_id);
extern int sceSslInit(size_t pool_size);
extern int sceSslTerm(int ssl_ctx_id);
extern int sceHttpInit(int net_pool_id, int ssl_ctx_id, size_t pool_size);
extern int sceHttpTerm(int http_ctx_id);
extern int sceHttpCreateTemplate(int http_ctx_id, const char *user_agent,
                                 int http_version, int auto_proxy);
extern int sceHttpDeleteTemplate(int template_id);
extern int sceHttpSetResponseHeaderMaxSize(int id, size_t header_size);
extern int sceHttpSetAutoRedirect(int id, int enable);
extern int sceHttpSetResolveTimeOut(int id, unsigned int usec);
extern int sceHttpSetConnectTimeOut(int id, unsigned int usec);
extern int sceHttpSetSendTimeOut(int id, unsigned int usec);
extern int sceHttpSetRecvTimeOut(int id, unsigned int usec);
extern int sceHttpsEnableOption(int id, uint32_t flags);
extern int sceHttpsSetSslCallback(int id,
    int (*callback)(int, uint32_t, void *const[], int, void *), void *arg);
extern int sceHttpsGetSslError(int id, int *error, uint32_t *detail);
extern int sceHttpCreateConnectionWithURL(int template_id, const char *url,
                                          int keep_alive);
extern int sceHttpDeleteConnection(int connection_id);
extern int sceHttpCreateRequestWithURL(int connection_id, int method,
                                       const char *url, uint64_t content_length);
extern int sceHttpDeleteRequest(int request_id);
extern int sceHttpAddRequestHeader(int request_id, const char *name,
                                   const char *value, int mode);
extern int sceHttpSendRequest(int request_id, const void *data, size_t size);
extern int sceHttpGetStatusCode(int request_id, int *status);
extern int sceHttpReadData(int request_id, void *data, uint32_t size);

enum {
    HTTP_GET = 0,
    HTTP_POST = 1,
    HTTP_VERSION_1_1 = 2,
    HTTP_HEADER_OVERWRITE = 0,
    /* Server chain, host name, validity dates, and trusted CA checks.
     * The client-certificate flag (0x02) is deliberately excluded. */
    HTTPS_VERIFY_FLAGS = 0x01 | 0x04 | 0x08 | 0x10 | 0x20,
    CONNECT_TIMEOUT_US = 5000000,
    SEND_TIMEOUT_US = 5000000,
    RECV_TIMEOUT_US = 35000000,
    HEADER_MAX_BYTES = 8192
};

/* myPSN2: runtime origin + timeouts so the title can discover a LAN server
 * and talk plain HTTP to it; defaults preserve the baked-HTTPS behavior. */
static char g_origin[96] = FREEDOM_PUSH_HTTP_ORIGIN;
static uint32_t g_resolve_us = 5000000;
static uint32_t g_connect_us = 5000000;
static uint32_t g_send_us = 5000000;
static uint32_t g_recv_us = 35000000;

static int valid_origin_text(const char *value, size_t length) {
    if (length < 10 || length >= sizeof(g_origin)) return 0;
    if (strncmp(value, "http://", 7) != 0 && strncmp(value, "https://", 8) != 0) return 0;
    for (size_t i = 0; i < length; ++i) {
        const char c = value[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '.' || c == '-' || c == ':' ||
              c == '/' || c == '_')) return 0;
    }
    return 1;
}

int freedom_http_set_origin(const char *origin) {
    if (!origin || !valid_origin_text(origin, strlen(origin))) return -1;
    memcpy(g_origin, origin, strlen(origin) + 1);
    return 0;
}

const char *freedom_http_origin(void) {
    return g_origin;
}

static void clear_secret(void *data, size_t size) {
    volatile unsigned char *bytes = (volatile unsigned char *)data;
    while (size--) *bytes++ = 0;
}

static void skip_space(const char **cursor) {
    while (**cursor == ' ' || **cursor == '\t') ++*cursor;
}

static int parse_account_cfg(FreedomPushHttp *client, const char *path) {
    char line[192];
    FILE *cfg = fopen(path, "r");
    if (!cfg) return -1;
    if (!fgets(line, sizeof(line), cfg)) { fclose(cfg); return -1; }
    int trailing = fgetc(cfg);
    int too_long = !strchr(line, '\n') && strlen(line) == sizeof(line) - 1;
    int bad_io = ferror(cfg);
    fclose(cfg);
    if (trailing != EOF || too_long || bad_io) return -1;

    const char *p = line;
    skip_space(&p);
    if (*p < '0' || *p > '9') return -1;
    errno = 0;
    char *end = NULL;
    unsigned long long account = strtoull(p, &end, 10);
    if (errno == ERANGE || !end || end == p || !account) return -1;
    p = end;
    if (*p != ' ' && *p != '\t') return -1;
    skip_space(&p);
    const char *id_start = p;
    while (*p && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') ++p;
    size_t id_len = (size_t)(p - id_start);
    if (id_len == 0 || id_len > 16 || (*p != ' ' && *p != '\t')) return -1;
    skip_space(&p);
    const char *token_start = p;
    for (size_t i = 0; i < 15; ++i, ++p) {
        char c = *p;
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_')) return -1;
    }
    if (p == token_start || (*p != '\0' && *p != '\r' && *p != '\n' &&
                              *p != ' ' && *p != '\t')) return -1;
    while (*p == ' ' || *p == '\t') ++p;
    if (*p && *p != '\r' && *p != '\n') {
        /* Optional 4th field (myPSN2): full server origin, e.g.
         * http://192.168.0.50:9443, written by the title after discovery. */
        const char *origin_start = p;
        while (*p && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') ++p;
        if (!valid_origin_text(origin_start, (size_t)(p - origin_start))) return -1;
        memcpy(client->server_origin, origin_start, (size_t)(p - origin_start));
        client->server_origin[p - origin_start] = '\0';
        while (*p == ' ' || *p == '\t') ++p;
    }
    if (*p && *p != '\r' && *p != '\n') return -1;

    client->account_id = (uint64_t)account;
    memcpy(client->online_id, id_start, id_len);
    client->online_id[id_len] = '\0';
    memcpy(client->token, token_start, 15);
    client->token[15] = '\0';
    clear_secret(line, sizeof(line));
    return 0;
}

/* Sony's callback can override its built-in decision; accept only when every
 * certificate verification flag is clear. This never turns verification off. */
static int verify_callback(int ssl_context, uint32_t verify_error,
                           void *const certificates[], int count, void *arg) {
    (void)ssl_context;
    (void)certificates;
    (void)count;
    FreedomPushHttp *client = (FreedomPushHttp *)arg;
    client->callback_verify_error |= verify_error;
    return verify_error == 0 ? 0 : -1;
}

static int set_timeouts(int id) {
    int rc;
    if ((rc = sceHttpSetResolveTimeOut(id, g_resolve_us)) != 0) return rc;
    if ((rc = sceHttpSetConnectTimeOut(id, g_connect_us)) != 0) return rc;
    if ((rc = sceHttpSetSendTimeOut(id, g_send_us)) != 0) return rc;
    if ((rc = sceHttpSetRecvTimeOut(id, g_recv_us)) != 0) return rc;
    return 0;
}

void freedom_push_http_close(FreedomPushHttp *client) {
    if (!client) return;
    if (client->template_id >= 0) sceHttpDeleteTemplate(client->template_id);
    if (client->http_ctx >= 0) sceHttpTerm(client->http_ctx);
    if (client->ssl_ctx >= 0) sceSslTerm(client->ssl_ctx);
    if (client->net_pool >= 0) sceNetPoolDestroy(client->net_pool);
    clear_secret(client, sizeof(*client));
    client->net_pool = client->ssl_ctx = client->http_ctx = client->template_id = -1;
}

static int http_open(FreedomPushHttp *client, const char *account_cfg) {
    if (!client) return -1;
    int rc = -1;
    memset(client, 0, sizeof(*client));
    client->net_pool = client->ssl_ctx = client->http_ctx = client->template_id = -1;
    if (account_cfg && parse_account_cfg(client, account_cfg) != 0) goto fail;
    if ((rc = sceNetInit()) < 0) goto fail;
    client->net_pool = sceNetPoolCreate("freedom_push_http", 512 * 1024, 0);
    if (client->net_pool < 0) { rc = client->net_pool; goto fail; }
    client->ssl_ctx = sceSslInit(384 * 1024);
    if (client->ssl_ctx < 0) { rc = client->ssl_ctx; goto fail; }
    client->http_ctx = sceHttpInit(client->net_pool, client->ssl_ctx, 256 * 1024);
    if (client->http_ctx < 0) { rc = client->http_ctx; goto fail; }
    client->template_id = sceHttpCreateTemplate(client->http_ctx,
                                                "FreedomPushRelay/0.1",
                                                HTTP_VERSION_1_1, 0);
    if (client->template_id < 0) { rc = client->template_id; goto fail; }
    if ((rc = sceHttpSetResponseHeaderMaxSize(client->template_id,
                                              HEADER_MAX_BYTES)) != 0) goto fail;
    if ((rc = sceHttpSetAutoRedirect(client->template_id, 0)) != 0) goto fail;
    if ((rc = set_timeouts(client->template_id)) != 0) goto fail;
    if ((rc = sceHttpsEnableOption(client->template_id,
                                   HTTPS_VERIFY_FLAGS)) != 0) goto fail;
    if ((rc = sceHttpsSetSslCallback(client->template_id,
                                     verify_callback, client)) != 0) goto fail;
    return 0;
fail:
    freedom_push_http_close(client);
    return rc < 0 ? rc : -1;
}

int freedom_push_http_open(FreedomPushHttp *client, const char *account_cfg) {
    if (!account_cfg) return -1;
    return http_open(client, account_cfg);
}

int freedom_setup_http_open(FreedomPushHttp *client) {
    return http_open(client, NULL);
}

static int valid_path(const char *path) {
    if (!path || *path++ != '/') return 0;
    size_t n = 1;
    while (*path) {
        unsigned char c = (unsigned char)*path++;
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '/' || c == '-' ||
              c == '_' || c == '.' || c == '~' || c == '?' ||
              c == '&' || c == '=' || c == '%' || c == '+')) return 0;
        if (++n > 384) return 0;
    }
    return 1;
}

static void capture_ssl_error(FreedomPushHttp *client, int request_id,
                              FreedomPushHttpResult *result) {
    if (!result) return;
    int error = 0;
    uint32_t detail = 0;
    if (sceHttpsGetSslError(request_id, &error, &detail) >= 0)
        result->ssl_error = error;
    result->verify_error = detail | client->callback_verify_error;
}

static int request(FreedomPushHttp *client, const char *path,
                   char *body, size_t capacity, int authenticated,
                   const char *post_body, size_t post_size,
                   FreedomPushHttpResult *result) {
    if (result) memset(result, 0, sizeof(*result));
    if (!client || client->template_id < 0 || !valid_path(path) ||
        ((authenticated || post_body) &&
         (!body || capacity < 2 || capacity > FREEDOM_PUSH_HTTP_MAX_BODY + 1u)) ||
        (post_body && (post_size == 0 ||
                       post_size > FREEDOM_PUSH_HTTP_MAX_POST ||
                       memchr(post_body, '\0', post_size) != NULL)) ||
        (!post_body && post_size != 0)) return -1;
    if (body && capacity) body[0] = '\0';
    char url[512];
    if (snprintf(url, sizeof(url), "%s%s", g_origin,
                 path) >= (int)sizeof(url)) return -1;

    int conn = -1, req = -1, ok = -1;
    int rc = 0;
    char auth[sizeof("Bearer ") + 15] = {0};
    client->callback_verify_error = 0;
    conn = sceHttpCreateConnectionWithURL(client->template_id, url, 1);
    if (conn < 0) { if (result) result->sce_error = conn; goto done; }
    if ((rc = set_timeouts(conn)) != 0) {
        if (result) result->sce_error = rc;
        goto done;
    }
    req = sceHttpCreateRequestWithURL(conn, post_body ? HTTP_POST : HTTP_GET,
                                      url, (uint64_t)post_size);
    if (req < 0) { if (result) result->sce_error = req; goto done; }
    if ((rc = set_timeouts(req)) != 0) {
        if (result) result->sce_error = rc;
        goto done;
    }
    rc = sceHttpAddRequestHeader(req, "Accept", "application/json",
                                 HTTP_HEADER_OVERWRITE);
    if (rc != 0) { if (result) result->sce_error = rc; goto done; }
    rc = sceHttpAddRequestHeader(req, "Accept-Encoding", "identity",
                                 HTTP_HEADER_OVERWRITE);
    if (rc != 0) { if (result) result->sce_error = rc; goto done; }
    if (post_body) {
        rc = sceHttpAddRequestHeader(req, "Content-Type", "application/json",
                                     HTTP_HEADER_OVERWRITE);
        if (rc != 0) { if (result) result->sce_error = rc; goto done; }
    }
    if (authenticated) {
        snprintf(auth, sizeof(auth), "Bearer %s", client->token);
        rc = sceHttpAddRequestHeader(req, "Authorization", auth,
                                     HTTP_HEADER_OVERWRITE);
        if (rc != 0) { if (result) result->sce_error = rc; goto done; }
    }
    rc = sceHttpSendRequest(req, post_body, post_size);
    if (rc != 0) {
        if (result) result->sce_error = rc;
        capture_ssl_error(client, req, result);
        goto done;
    }
    if (client->callback_verify_error != 0) {
        capture_ssl_error(client, req, result);
        goto done;
    }
    int status = 0;
    rc = sceHttpGetStatusCode(req, &status);
    if (rc != 0) { if (result) result->sce_error = rc; goto done; }
    if (result) result->http_status = status;
    if (!authenticated && !post_body) { ok = 0; goto done; }
    if (status != 200 && (authenticated || (status != 201 && status != 202))) goto done;

    size_t used = 0;
    for (;;) {
        char extra;
        void *next = used < capacity - 1 ? (void *)(body + used) : (void *)&extra;
        uint32_t available = used < capacity - 1
            ? (uint32_t)((capacity - 1 - used) > 4096 ? 4096 : (capacity - 1 - used))
            : 1;
        int n = sceHttpReadData(req, next, available);
        if (n < 0) {
            if (result) result->sce_error = n;
            capture_ssl_error(client, req, result);
            goto done;
        }
        if (n == 0) break;
        if (next == &extra) goto done; /* Response exceeds caller's cap. */
        used += (size_t)n;
    }
    body[used] = '\0';
    if (memchr(body, '\0', used) != NULL) goto done;
    if (result) result->body_size = used;
    ok = 0;
done:
    if (ok != 0 && body && capacity) body[0] = '\0';
    clear_secret(auth, sizeof(auth));
    if (req >= 0) sceHttpDeleteRequest(req);
    if (conn >= 0) sceHttpDeleteConnection(conn);
    return ok;
}

int freedom_push_http_probe_tls(FreedomPushHttp *client,
                                FreedomPushHttpResult *result) {
    /* Any HTTP status, including 404, proves the TLS handshake completed.
     * The request has no Authorization header and never reads a body. */
    return request(client, "/__freedom_tls_probe", NULL, 0, 0,
                   NULL, 0, result);
}

int freedom_push_http_get_json(FreedomPushHttp *client, const char *path,
                               char *body, size_t capacity,
                               FreedomPushHttpResult *result) {
    return request(client, path, body, capacity, 1, NULL, 0, result);
}

int freedom_push_http_post_json(FreedomPushHttp *client, const char *path,
                                const char *post_body, size_t post_size,
                                char *body, size_t capacity,
                                FreedomPushHttpResult *result) {
    if (!post_body) return -1;
    return request(client, path, body, capacity, 1,
                   post_body, post_size, result);
}

int freedom_setup_http_post_json(FreedomPushHttp *client, const char *path,
                                 const char *post_body, size_t post_size,
                                 char *body, size_t capacity,
                                 FreedomPushHttpResult *result) {
    if (!post_body || client->token[0]) return -1;
    return request(client, path, body, capacity, 0,
                   post_body, post_size, result);
}

int freedom_http_discover(FreedomPushHttp *client, char *origin_out, size_t capacity) {
    /* myPSN2 LAN auto-discovery: probe 192.168.0.2-254 on the server's
     * default port with short timeouts; the first host answering the
     * /mypsn2/discover probe with our token becomes the origin. Uses only
     * the sceHttp calls this module already imports. */
    if (!client || client->template_id < 0 || !origin_out || !capacity) return -1;
    char saved_origin[sizeof(g_origin)];
    memcpy(saved_origin, g_origin, sizeof(g_origin));
    const uint32_t saved_resolve = g_resolve_us, saved_connect = g_connect_us;
    const uint32_t saved_send = g_send_us, saved_recv = g_recv_us;
    char body[256];
    int found = -1;
    g_resolve_us = 1000000;
    g_connect_us = 250000;
    g_send_us = 1000000;
    g_recv_us = 1000000;
    for (int host = 2; host <= 254; ++host) {
        char candidate[40];
        snprintf(candidate, sizeof(candidate), "http://192.168.0.%d:9443", host);
        if (freedom_http_set_origin(candidate) != 0) continue;
        body[0] = '\0';
        if (request(client, "/mypsn2/discover", body, sizeof(body), 0, "{}", 2, NULL) == 0 &&
            strstr(body, "\"mypsn2\"") != NULL) {
            snprintf(origin_out, capacity, "%s", candidate);
            found = 0;
            break;
        }
    }
    if (found != 0) memcpy(g_origin, saved_origin, sizeof(g_origin));
    g_resolve_us = saved_resolve;
    g_connect_us = saved_connect;
    g_send_us = saved_send;
    g_recv_us = saved_recv;
    return found;
}
