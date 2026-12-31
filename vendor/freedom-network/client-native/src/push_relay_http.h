#ifndef FREEDOM_PUSH_RELAY_HTTP_H
#define FREEDOM_PUSH_RELAY_HTTP_H

#include <stddef.h>
#include <stdint.h>

/* One owner thread per context. The request path is confined to this origin. */
#define FREEDOM_PUSH_HTTP_ORIGIN "https://server.example.invalid"
#define FREEDOM_PUSH_HTTP_MAX_BODY 65536u
#define FREEDOM_PUSH_HTTP_MAX_POST 512u

typedef struct {
    uint64_t account_id;
    char online_id[17];
    char token[16];
    char server_origin[96]; /* myPSN2: optional account.cfg field 4 */
    int net_pool;
    int ssl_ctx;
    int http_ctx;
    int template_id;
    uint32_t callback_verify_error;
} FreedomPushHttp;

typedef struct {
    int http_status;
    int sce_error;
    int ssl_error;
    uint32_t verify_error;
    size_t body_size;
} FreedomPushHttpResult;

/* Requires the three-field account.cfg. Missing or legacy tokens fail closed. */
int freedom_push_http_open(FreedomPushHttp *client, const char *account_cfg);

/* Unauthenticated HTTPS context for first-run device linking only. */
int freedom_setup_http_open(FreedomPushHttp *client);
int freedom_setup_http_post_json(FreedomPushHttp *client, const char *path,
                                 const char *post_body, size_t post_size,
                                 char *body, size_t capacity,
                                 FreedomPushHttpResult *result);

/* Diagnostic only: unauthenticated GET, no response body, no server state change. */
int freedom_push_http_probe_tls(FreedomPushHttp *client,
                                FreedomPushHttpResult *result);

/* Authenticated GET, no redirects, bounded NUL-terminated response body.
 * Returns zero only for HTTP 200. The caller must parse and validate JSON. */
int freedom_push_http_get_json(FreedomPushHttp *client, const char *path,
                               char *body, size_t capacity,
                               FreedomPushHttpResult *result);

/* Authenticated JSON POST for acknowledging up to eight relay event IDs.
 * Requires a bounded request body and returns the raw HTTP 200 JSON reply. */
int freedom_push_http_post_json(FreedomPushHttp *client, const char *path,
                                const char *post_body, size_t post_size,
                                char *body, size_t capacity,
                                FreedomPushHttpResult *result);

void freedom_push_http_close(FreedomPushHttp *client);

/* Runtime server origin (myPSN2): defaults to FREEDOM_PUSH_HTTP_ORIGIN.
 * The title replaces it with a discovered LAN origin before first login;
 * returns -1 without changing anything for malformed origins. */
int freedom_http_set_origin(const char *origin);
const char *freedom_http_origin(void);
/* Probe 192.168.0.2-254:9443 for a myPSN2 server; on success the origin is
 * set to the found host and copied to origin_out. Returns -1 if none. */
int freedom_http_discover(FreedomPushHttp *client, char *origin_out, size_t capacity);

#endif
