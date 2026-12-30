#include "freedom_voice_packet.h"
#include <assert.h>
#include <stdint.h>
#include <string.h>

int main(void) {
    uint8_t self[16] = {1}, other[16] = {2}, sender[16], packet[FREEDOM_VOICE_PACKET_BYTES];
    int16_t input[FREEDOM_VOICE_PCM_SAMPLES], output[FREEDOM_VOICE_PCM_SAMPLES];
    for (unsigned i = 0; i < FREEDOM_VOICE_PCM_SAMPLES; i++) input[i] = (int16_t)(i * 101);
    assert(freedom_voice_packet_encode(other, input, packet) == 0);
    assert(freedom_voice_packet_decode(packet, sizeof(packet), self, sender, output) == 0);
    assert(memcmp(sender, other, 16) == 0);
    assert(memcmp(input, output, sizeof(input)) == 0);
    assert(freedom_voice_packet_decode(packet, sizeof(packet), other, sender, output) == -1);
    assert(freedom_voice_packet_decode(packet, sizeof(packet) - 1, self, sender, output) == -1);
    packet[5] = 1;
    assert(freedom_voice_packet_decode(packet, sizeof(packet), self, sender, output) == -1);
    return 0;
}
