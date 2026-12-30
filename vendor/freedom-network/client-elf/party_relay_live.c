/* One-shot live member event, reusing the smoke-tested RX trampoline. */
#include <stdio.h>
#include "party_relay_installer_prototype.c"
#include "relay_trampoline_data.h"
#include "relay_live_body.h"

int main(void) {
    struct relay_install_config config = {
        .pid = 64,
        .eboot_base = 0x15E40000ULL,
        .code_address = 0x166E7100ULL,
        .listener = 0x882623AF0ULL,
        .parent = 0x88261FDD0ULL,
        .session_object = 0x88272E650ULL,
        .group = 0x882647C80ULL,
        .local_peer = 0x882646800ULL,
        .remote_peer = 0,
        .local_account_id = 2000000000000000001ULL,
        .remote_account_id = 2000000000000000001ULL,
        .context_id = "00000000-0000-4000-8000-000000000004",
        .session_id = "00000000-0000-4000-8000-000000000005",
        .code = relay_code,
        .code_length = sizeof(relay_code),
        .body_json = body,
        .body_length = sizeof(body) - 1,
        .smoke_only = false,
        .reuse_code = true,
    };
    setvbuf(stdout, NULL, _IONBF, 0);
    FILE *log = fopen("/data/freedom/relay_live.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    fprintf(log, "freedom party relay: one live voice-active member event\n");
    int result = freedom_party_relay_install(&config, log);
    fprintf(log, "relay installer result=%d\n", result);
    printf("relay installer result=%d\n", result);
    fclose(log);
    return result == RELAY_INSTALLED ? 0 : 1;
}
