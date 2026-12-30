/* One-shot direct E2E channel-handshake diagnostic. The native return value is
 * retained in frame.state; this is not an application-delivery success test. */
#include <stdio.h>
#include "party_relay_installer_prototype.c"
#include "relay_e2e_data.h"
#include "relay_custom_body.h"

int main(void) {
    struct relay_install_config config = {
        .pid = 64,
        .eboot_base = 0x15E40000ULL,
        .code_address = 0x166E7200ULL,
        .listener = 0x882623AF0ULL,
        .parent = 0x88261FDD0ULL,
        .session_object = 0x88272E650ULL,
        .group = 0x882647C80ULL,
        .local_peer = 0x882646800ULL,
        .remote_peer = 0x88262D600ULL,
        .local_account_id = 2000000000000000001ULL,
        .remote_account_id = 2000000000000000001ULL,
        .context_id = "00000000-0000-4000-8000-000000000004",
        .session_id = "00000000-0000-4000-8000-000000000005",
        .code = relay_code,
        .code_length = sizeof(relay_code),
        .body_json = body,
        .body_length = sizeof(body) - 1,
        .custom_message = true,
        .direct_e2e = true,
        .e2e_type = 0,
        .e2e_sequence = 0,
        .reuse_code = false,
    };
    setvbuf(stdout, NULL, _IONBF, 0);
    FILE *log = fopen("/data/freedom/e2e_handshake.log", "w");
    if (!log) log = stdout;
    setvbuf(log, NULL, _IONBF, 0);
    fprintf(log, "freedom party relay: one direct E2E type-0/channel-seq-0 diagnostic\n");
    int result = freedom_party_relay_install(&config, log);
    fprintf(log, "E2E installer result=%d; inspect frame.state for native status\n", result);
    if (log != stdout) fclose(log);
    return result == 0 ? 0 : 1;
}
