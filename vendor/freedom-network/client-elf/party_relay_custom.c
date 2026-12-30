/* One-shot sequenced local delivery of a fresh canonical type-2 response.
 * All graph addresses, IDs, and relay_custom_body.h must be refreshed together. */
#include <stdio.h>
#include "party_relay_installer_prototype.c"
#include "relay_trampoline_data.h"
#include "relay_custom_body.h"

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
        .reuse_code = true,
    };
    setvbuf(stdout, NULL, _IONBF, 0);
    FILE *log = fopen("/data/freedom/relay_custom.log", "w");
    if (!log) log = stdout;
    fprintf(log, "freedom party relay: one fresh sequenced customMessage response\n");
    int result = freedom_party_relay_install(&config, log);
    fprintf(log, "custom relay installer result=%d\n", result);
    if (log != stdout) fclose(log);
    return result == 0 ? 0 : 1;
}
