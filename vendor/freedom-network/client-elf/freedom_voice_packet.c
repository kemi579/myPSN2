#include "freedom_voice_packet.h"

#include <string.h>

int freedom_voice_packet_encode(const uint8_t peer_id[16],
                                const int16_t pcm[FREEDOM_VOICE_PCM_SAMPLES],
                                uint8_t out[FREEDOM_VOICE_PACKET_BYTES]) {
    if (!peer_id || !pcm || !out) return -1;
    memcpy(out, "FV01", 4);
    out[4] = 1;
    out[5] = 0;
    out[6] = 0;
    out[7] = 24;
    memcpy(out + 8, peer_id, 16);
    /* The PS5 is x86-64 little-endian; wire PCM is little-endian too. */
    memcpy(out + 24, pcm, FREEDOM_VOICE_PCM_SAMPLES * sizeof(int16_t));
    return 0;
}

int freedom_voice_packet_decode(const uint8_t *packet, size_t size,
                                const uint8_t self_peer_id[16],
                                uint8_t sender_id[16],
                                int16_t pcm[FREEDOM_VOICE_PCM_SAMPLES]) {
    if (!packet || !self_peer_id || !sender_id || !pcm ||
        size != FREEDOM_VOICE_PACKET_BYTES ||
        memcmp(packet, "FV01", 4) != 0 || packet[4] != 1 ||
        packet[5] != 0 || packet[6] != 0 || packet[7] != 24 ||
        memcmp(packet + 8, self_peer_id, 16) == 0) return -1;
    memcpy(sender_id, packet + 8, 16);
    memcpy(pcm, packet + 24, FREEDOM_VOICE_PCM_SAMPLES * sizeof(int16_t));
    return 0;
}
