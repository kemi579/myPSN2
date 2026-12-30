#include "freedom_sha256.h"
#include <assert.h>
#include <string.h>

static void check(const char *data, size_t size, const char *expected) {
    FreedomSha256 ctx;
    uint8_t digest[32];
    char hex[65];
    freedom_sha256_init(&ctx);
    for (size_t i = 0; i < size; i++) freedom_sha256_update(&ctx, data + i, 1);
    freedom_sha256_final(&ctx, digest);
    freedom_sha256_hex(digest, hex);
    assert(strcmp(hex, expected) == 0);
}

int main(void) {
    check("", 0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    check("abc", 3, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    char many[1000000];
    memset(many, 'a', sizeof(many));
    check(many, sizeof(many), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    return 0;
}
