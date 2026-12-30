#include "freedom_ws_frame.h"
#include <string.h>

static int valid_opcode(uint8_t opcode) {
    return opcode == 1 || opcode == 2 || opcode == 8 || opcode == 9 || opcode == 10;
}

size_t freedom_ws_encode(uint8_t opcode, const uint8_t *payload, size_t length,
                         const uint8_t mask[4], uint8_t *out, size_t capacity) {
    if (!valid_opcode(opcode) || !mask || !out || (length && !payload) ||
        length > FREEDOM_WS_MAX_PAYLOAD || (opcode >= 8 && length > 125)) return 0;
    size_t header = length <= 125 ? 6 : 8;
    if (capacity < header + length) return 0;
    out[0] = (uint8_t)(0x80 | opcode);
    out[1] = (uint8_t)(0x80 | (length <= 125 ? length : 126));
    if (header == 8) { out[2] = (uint8_t)(length >> 8); out[3] = (uint8_t)length; }
    memcpy(out + header - 4, mask, 4);
    for (size_t i = 0; i < length; i++) out[header + i] = payload[i] ^ mask[i & 3];
    return header + length;
}

int freedom_ws_decode(const uint8_t *buffer, size_t available, FreedomWsFrame *frame) {
    if (!buffer || !frame) return -1;
    if (available < 2) return 0;
    uint8_t opcode = buffer[0] & 15;
    if ((buffer[0] & 0xf0) != 0x80 || !valid_opcode(opcode) || (buffer[1] & 0x80)) return -1;
    size_t length = buffer[1] & 127;
    size_t header = 2;
    if (length == 127) return -1;
    if (length == 126) {
        if (available < 4) return 0;
        length = ((size_t)buffer[2] << 8) | buffer[3];
        if (length <= 125) return -1;
        header = 4;
    }
    if (length > FREEDOM_WS_MAX_PAYLOAD || (opcode >= 8 && length > 125)) return -1;
    if (available < header + length) return 0;
    frame->opcode = opcode;
    frame->payload = buffer + header;
    frame->length = length;
    frame->consumed = header + length;
    return 1;
}
