#include "freedom_ws_frame.h"
#include <assert.h>
#include <string.h>

int main(void) {
    const uint8_t mask[4] = {1, 2, 3, 4};
    const uint8_t message[] = "{\"type\":\"create\"}";
    uint8_t out[700];
    size_t n = freedom_ws_encode(1, message, sizeof(message) - 1, mask, out, sizeof(out));
    assert(n == 6 + sizeof(message) - 1 && out[0] == 0x81 && out[1] == 0x80 + sizeof(message) - 1);
    for (size_t i = 0; i < sizeof(message) - 1; i++)
        assert(out[6 + i] == (uint8_t)(message[i] ^ mask[i & 3]));
    uint8_t pcm[664] = {0};
    n = freedom_ws_encode(2, pcm, sizeof(pcm), mask, out, sizeof(out));
    assert(n == 8 + sizeof(pcm) && out[1] == 0xfe && out[2] == 2 && out[3] == 152);
    assert(freedom_ws_encode(9, pcm, sizeof(pcm), mask, out, sizeof(out)) == 0);
    const uint8_t reply[] = {0x81, 5, 'r', 'e', 'a', 'd', 'y'};
    FreedomWsFrame frame;
    assert(freedom_ws_decode(reply, 3, &frame) == 0);
    assert(freedom_ws_decode(reply, sizeof(reply), &frame) == 1);
    assert(frame.opcode == 1 && frame.length == 5 && frame.consumed == sizeof(reply));
    assert(memcmp(frame.payload, "ready", 5) == 0);
    const uint8_t masked_server[] = {0x81, 0x80};
    assert(freedom_ws_decode(masked_server, sizeof(masked_server), &frame) == -1);
    return 0;
}
