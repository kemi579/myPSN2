#ifndef FREEDOM_WS_HANDSHAKE_H
#define FREEDOM_WS_HANDSHAKE_H

#include <stddef.h>
#include <stdint.h>

/* RFC 6455 client handshake. The caller supplies 16 cryptographically random
 * bytes; a new nonce is required for every connection. */
void freedom_ws_handshake(const uint8_t nonce[16], char key[25], char accept[29]);

/* Validate the complete HTTP response header, including the exact Accept
 * value derived from this connection's nonce. */
int freedom_ws_upgrade_ok(const char *header, size_t length, const char accept[29]);

#endif
