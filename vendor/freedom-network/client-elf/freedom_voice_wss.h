#ifndef FREEDOM_VOICE_WSS_H
#define FREEDOM_VOICE_WSS_H

#include <stddef.h>
#include <stdint.h>
#include "freedom_ws_frame.h"

typedef struct {
    int pool, socket, ssl, connection;
    uint32_t verify_errors;
    uint32_t last_io_error;
    uint32_t open_stage;
    uint8_t peer_id[16];
    int peer_id_valid;
    int nonblocking;
    size_t tx_used, tx_sent;
    uint8_t tx_buffer[FREEDOM_WS_MAX_PAYLOAD + 8];
    int pong_pending;
    size_t pong_length;
    uint8_t pong_payload[125];
    size_t rx_used;
    uint8_t rx_buffer[FREEDOM_WS_MAX_PAYLOAD + 4];
} FreedomVoiceWss;

/* Open verified TLS/WSS to the native party relay and authenticate using the
 * current local user's 15-character bound NP token. No token is logged. */
int freedom_voice_wss_open(FreedomVoiceWss *ws, const char token[16]);

/* A valid, already joined native party session UUID is required. Returns 0
 * only after the relay sends that session's roster. */
int freedom_voice_wss_join(FreedomVoiceWss *ws, const char session_id[37]);

/* Send a masked RFC 6455 text or FV01 binary frame. With a nonblocking socket
 * 0 means accepted (possibly queued), 1 means busy and not accepted, and -1
 * means a fatal error. At most one outgoing frame is queued. */
int freedom_voice_wss_send(FreedomVoiceWss *ws, uint8_t opcode,
                           const uint8_t *payload, size_t length);

/* Build one authenticated FV01 20 ms frame from signed 16-bit little-endian
 * 16 kHz mono samples. Requires a validated peer ID from the party roster. */
int freedom_voice_wss_send_pcm(FreedomVoiceWss *ws, const int16_t pcm[320]);

/* Reads one complete server frame into caller storage. Ping is answered with
 * Pong and returned as opcode 9. A closed socket or invalid frame is -1. */
int freedom_voice_wss_read(FreedomVoiceWss *ws, uint8_t *buffer,
                           size_t capacity, FreedomWsFrame *frame);

int freedom_voice_wss_receive_timeout(FreedomVoiceWss *ws, unsigned milliseconds);
/* Switch the connected socket to nonblocking mode before audio scheduling. */
int freedom_voice_wss_nonblocking(FreedomVoiceWss *ws);

/* Returns 1 for a complete frame, 0 when TLS needs socket I/O, -1 on close
 * or malformed data. Handles partial TLS and WebSocket frames across calls. */
int freedom_voice_wss_poll(FreedomVoiceWss *ws, uint8_t *out,
                           size_t capacity, FreedomWsFrame *frame);
void freedom_voice_wss_close(FreedomVoiceWss *ws);

#endif
