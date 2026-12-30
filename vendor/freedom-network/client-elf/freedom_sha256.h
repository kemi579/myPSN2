#ifndef FREEDOM_SHA256_H
#define FREEDOM_SHA256_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    uint32_t state[8];
    uint64_t length;
    uint8_t block[64];
    size_t used;
} FreedomSha256;

void freedom_sha256_init(FreedomSha256 *ctx);
void freedom_sha256_update(FreedomSha256 *ctx, const void *data, size_t length);
void freedom_sha256_final(FreedomSha256 *ctx, uint8_t digest[32]);
void freedom_sha256_hex(const uint8_t digest[32], char out[65]);

#endif
