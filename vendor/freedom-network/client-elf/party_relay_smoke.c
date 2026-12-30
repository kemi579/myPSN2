/* One-shot, pre-delivered smoke image. Does not invoke the Party2 decoder. */
#include <stdio.h>
#include "party_relay_installer_prototype.c"
#include "relay_trampoline_data.h"

int main(void) {
    static const char body[] = "{\"sessionId\":\"00000000-0000-4000-8000-000000000006\",\"members\":[{\"accountId\":\"2000000000000000001\",\"platform\":\"PROSPERO\",\"onlineId\":\"FProbe_Smoke\",\"voiceChatActivated\":true}]}";
    struct relay_install_config config = {
        .pid = 64,
        .eboot_base = 0x1F58C000ULL,
        .code_address = 0x1FE33100ULL,
        .listener = 0x882B19D70ULL,
        .parent = 0x882B16C70ULL,
        .session_object = 0x882B17F10ULL,
        .group = 0x882B23B20ULL,
        .local_peer = 0x882B25F00ULL,
        .local_account_id = 2000000000000000001ULL,
        .remote_account_id = 2000000000000000001ULL,
        .context_id = "00000000-0000-4000-8000-000000000007",
        .session_id = "00000000-0000-4000-8000-000000000006",
        .code = relay_code,
        .code_length = sizeof(relay_code),
        .body_json = body,
        .body_length = sizeof(body) - 1,
        .smoke_only = true,
    };
    setvbuf(stdout, NULL, _IONBF, 0);
    FILE *log = fopen("/data/freedom/relay_smoke.log", "w");
    if (!log) {
        puts("cannot open relay smoke log");
        return 1;
    }
    setvbuf(log, NULL, _IONBF, 0);
    puts("freedom party relay smoke: guarded pre-delivered frame only");
    fprintf(log, "freedom party relay smoke: guarded pre-delivered frame only\n");
    int result = freedom_party_relay_install(&config, log);
    printf("relay installer result=%d\n", result);
    fprintf(log, "relay installer result=%d\n", result);
    fclose(log);
    return result == RELAY_INSTALLED ? 0 : 1;
}
