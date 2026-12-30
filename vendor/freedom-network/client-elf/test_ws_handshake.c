#include "freedom_ws_handshake.h"
#include <assert.h>
#include <string.h>

int main(void) {
    uint8_t nonce[16];
    memcpy(nonce, "the sample nonce", sizeof(nonce));
    char key[25], accept[29];
    freedom_ws_handshake(nonce, key, accept);
    assert(strcmp(key, "dGhlIHNhbXBsZSBub25jZQ==") == 0);
    assert(strcmp(accept, "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=") == 0);
    const char good[] = "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\nConnection: keep-alive, Upgrade\r\n"
        "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
    assert(freedom_ws_upgrade_ok(good, sizeof(good) - 1, accept));
    const char bad[] = "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\nConnection: Upgrade\r\n"
        "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xO0=\r\n\r\n";
    assert(!freedom_ws_upgrade_ok(bad, sizeof(bad) - 1, accept));
    const char missing[] = "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
    assert(!freedom_ws_upgrade_ok(missing, sizeof(missing) - 1, accept));
    return 0;
}
