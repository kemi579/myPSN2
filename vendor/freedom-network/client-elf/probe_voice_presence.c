/* Short, no-party worker startup test. Never modifies PS5 process memory. */
#include "freedom_local_user.h"
#include "freedom_voice_presence.h"
#include "push_relay_http.h"
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(void) {
    FILE *log = fopen("/data/freedom/probe_voice_presence.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    int32_t user = freedom_current_local_user();
    char directory[80], path[112];
    if (freedom_user_dir(user, directory, sizeof(directory)) != 0 ||
        snprintf(path, sizeof(path), "%s/account.cfg", directory) >= (int)sizeof(path)) {
        fclose(log); return 1;
    }
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) { fclose(log); return 1; }
    FreedomPushHttp http;
    int opened = freedom_push_http_open(&http, path);
    int restored = freedom_user_file_end(original_euid);
    if (opened != 0 || restored != 0) {
        if (opened == 0) freedom_push_http_close(&http);
        fprintf(log, "account_open=%d restore=%d\n", opened, restored);
        fclose(log); return 1;
    }
    FreedomVoicePresence presence;
    int started = freedom_voice_presence_start(&presence, user, http.account_id,
                                               http.online_id, http.token);
    freedom_push_http_close(&http);
    fprintf(log, "worker_started=%d\n", started == 0);
    if (started == 0) {
        sleep(10);
        freedom_voice_presence_stop(&presence);
        fprintf(log, "worker_stopped=1\n");
    }
    fclose(log);
    return started == 0 ? 0 : 1;
}
