#ifndef FREEDOM_SAVE_NATIVE_H
#define FREEDOM_SAVE_NATIVE_H

#include <stdint.h>

typedef struct {
    int status;
    int native_error;
    uint32_t verify_error;
    uint64_t bytes;
    char sha256[65];
} FreedomSaveResult;

/* Streams a regular file to the bound native save API. An existing cloud file
 * is protected by If-None-Match; this function never replaces it. */
int freedom_save_upload_new(const char token[16], const char *title_id,
                            const char *file_name, const char *local_path,
                            FreedomSaveResult *result);

/* Downloads into a new staging path. The caller must later verify the local
 * PS5 user and preserve the existing save before any restore. */
int freedom_save_download_stage(const char token[16], const char *title_id,
                                const char *file_name, const char *stage_path,
                                FreedomSaveResult *result);
int freedom_save_delete(const char token[16], const char *title_id,
                        const char *file_name, FreedomSaveResult *result);

#endif
