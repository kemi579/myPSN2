#ifndef FREEDOM_NATIVE_AUTH_H
#define FREEDOM_NATIVE_AUTH_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
int freedom_native_auth_submit(uint32_t local_user_id, int register_account, const char *online_id,
                               const char *password, const char *invitation,
                               char *message, size_t message_capacity);
int freedom_native_saved_identity(uint32_t local_user_id, char *online_id, size_t capacity);

/* myPSN2: fetch the server origin saved as account.cfg field 4, if any.
 * Capacity must be at least 96. Returns -1 when no origin was saved. */
int freedom_native_saved_server(uint32_t local_user_id, char *origin, size_t capacity);
int freedom_native_storage_probe(uint32_t local_user_id);
#ifdef __cplusplus
}
#endif
#endif
