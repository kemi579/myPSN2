/* One-shot guarded native 0 -> 1 activation for the existing inactive probe. */
#include <stdio.h>
#include "party_relay_installer_prototype.c"
#include "relay_voice_activation_data.h"
#include "relay_live_body.h"

int main(void) {
    struct relay_install_config config = {
        .pid = 64,
        .eboot_base = 0x1F58C000ULL,
        .code_address = 0x1FE33700ULL,
        .listener = 0x882B19D70ULL,
        .parent = 0x882B16C70ULL,
        .session_object = 0x882B17F10ULL,
        .group = 0x882B25120ULL,
        .local_peer = 0x882B08320ULL,
        .remote_peer = 0x882B15760ULL,
        .remote_connection = 0x882B15B60ULL,
        .local_account_id = 2000000000000000001ULL,
        .remote_account_id = 2000000000000000001ULL,
        .context_id = "00000000-0000-4000-8000-000000000008",
        .session_id = "00000000-0000-4000-8000-000000000009",
        .code = relay_code,
        .code_length = sizeof(relay_code),
        .body_json = body,
        .body_length = sizeof(body) - 1,
        .smoke_only = false,
        .activate_remote = false,
        .direct_connect = true,
        .reuse_code = false,
    };
    setvbuf(stdout, NULL, _IONBF, 0);
    FILE *log = fopen("/data/freedom/voice_activate.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    fprintf(log, "freedom party: one guarded native remote voice activation\n");
    int result = freedom_party_relay_install(&config, log);
    fprintf(log, "voice activation installer result=%d\n", result);
    printf("voice activation installer result=%d\n", result);
    fclose(log);
    return result == RELAY_INSTALLED ? 0 : 1;
}
