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
int freedom_native_storage_probe(uint32_t local_user_id);
#ifdef __cplusplus
}
#endif
#endif
