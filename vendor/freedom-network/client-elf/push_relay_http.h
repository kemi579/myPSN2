#ifndef FREEDOM_PUSH_RELAY_HTTP_H
#define FREEDOM_PUSH_RELAY_HTTP_H

#include <stddef.h>
#include <stdint.h>

/* One owner thread per context. The request path is confined to this origin.
 * myPSN2: runtime buffer set by resident main() from account.cfg field 4;
 * baked default is the brand host. */
extern char freedom_host_origin[96];
#define FREEDOM_PUSH_HTTP_ORIGIN freedom_host_origin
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

/* Requires the three-field account.cfg (optional 4th origin field tolerated).
 * Missing or legacy tokens fail closed. */
int freedom_push_http_open(FreedomPushHttp *client, const char *account_cfg);

/* Resident thread variant: the main entry point has already validated its
 * private account.cfg. No file access or effective-UID change occurs here. */
int freedom_push_http_open_bound(FreedomPushHttp *client, uint64_t account_id,
                                 const char *online_id, const char *token);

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

#endif
