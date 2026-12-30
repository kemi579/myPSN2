/* One authenticated party-list GET. No console memory writes or party changes. */
#include "freedom_local_user.h"
#include "push_relay_http.h"
#include "push_relay_parse.h"

#include <stdint.h>

static char response[8192];

int main(void) {
    FILE *log = fopen("/data/freedom/probe_party_https.log", "w");
    if (!log) return 1;
    const int32_t user = freedom_current_local_user();
    char directory[80], account_path[112];
    if (freedom_user_dir(user, directory, sizeof(directory)) != 0 ||
        snprintf(account_path, sizeof(account_path), "%s/account.cfg", directory) >=
            (int)sizeof(account_path)) {
        fprintf(log, "invalid foreground user\n");
        fclose(log);
        return 1;
    }
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) {
        fprintf(log, "user file access failed\n");
        fclose(log);
        return 1;
    }
    FreedomPushHttp client;
    const int open_result = freedom_push_http_open(&client, account_path);
    const int restore_result = freedom_user_file_end(original_euid);
    if (open_result != 0 || restore_result != 0) {
        fprintf(log, "open=%d restore=%d\n", open_result, restore_result);
        if (open_result == 0) freedom_push_http_close(&client);
        fclose(log);
        return 1;
    }
    FreedomPushHttpResult result;
    const int get_result = freedom_push_http_get_json(&client,
        "/np/sessionManager/v2/users/me/partySessions", response,
        sizeof(response), &result);
    fprintf(log, "get=%d http=%d sce=0x%08x ssl=0x%08x verify=0x%08x bytes=%zu\n",
        get_result, result.http_status, (uint32_t)result.sce_error,
        (uint32_t)result.ssl_error, result.verify_error, result.body_size);
    if (get_result == 0) {
        char session_id[37];
        const int parsed = freedom_party_list_single(response, result.body_size,
            client.account_id, session_id);
        fprintf(log, "party_parse=%d%s%s\n", parsed,
            parsed == 1 ? " session=" : "", parsed == 1 ? session_id : "");
    }
    freedom_push_http_close(&client);
    fclose(log);
    return get_result == 0 ? 0 : 1;
}
