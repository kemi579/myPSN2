#ifndef FREEDOM_WS_FRAME_H
#define FREEDOM_WS_FRAME_H
#include <stddef.h>
#include <stdint.h>

#define FREEDOM_WS_MAX_PAYLOAD 8192U

typedef struct {
    uint8_t opcode;
    const uint8_t *payload;
    size_t length;
    size_t consumed;
} FreedomWsFrame;

/* Returns encoded length, or zero for invalid arguments/capacity. Client
 * frames are always masked with a new random key supplied by the caller. */
size_t freedom_ws_encode(uint8_t opcode, const uint8_t *payload, size_t length,
                         const uint8_t mask[4], uint8_t *out, size_t capacity);

/* Parse one complete, unmasked server frame. Returns 1 on success, 0 when
 * more bytes are needed, -1 for malformed or oversized frames. */
int freedom_ws_decode(const uint8_t *buffer, size_t available, FreedomWsFrame *frame);
#endif
