#ifndef FREEDOM_VOICE_PACKET_H
#define FREEDOM_VOICE_PACKET_H

#include <stddef.h>
#include <stdint.h>

#define FREEDOM_VOICE_PACKET_BYTES 664U
#define FREEDOM_VOICE_PCM_SAMPLES 320U

int freedom_voice_packet_encode(const uint8_t peer_id[16],
                                const int16_t pcm[FREEDOM_VOICE_PCM_SAMPLES],
                                uint8_t out[FREEDOM_VOICE_PACKET_BYTES]);

/* Return 0 for a valid frame from another peer, -1 for malformed or
 * self-originating input. Caller checks the WebSocket binary opcode first. */
int freedom_voice_packet_decode(const uint8_t *packet, size_t size,
                                const uint8_t self_peer_id[16],
                                uint8_t sender_id[16],
                                int16_t pcm[FREEDOM_VOICE_PCM_SAMPLES]);

#endif
