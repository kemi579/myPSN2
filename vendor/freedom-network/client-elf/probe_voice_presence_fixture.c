/* Controlled automatic-discovery probe; temporary NP fixture account only. */
#include "freedom_voice_presence.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern int sceUserServiceInitialize(const void *param);
extern int sceUserServiceGetForegroundUser(int32_t *user_id);

#ifndef PROBE_SECONDS
#define PROBE_SECONDS 38
#endif

int main(void) {
    FILE *log = fopen("/data/freedom/probe_voice_presence_fixture.log", "w");
    if (!log) return 1;
    FILE *old = fopen("/data/freedom/voice_presence.log", "w");
    if (old) fclose(old);
    FILE *file = fopen("/data/freedom/probe_party_presence.cfg", "r");
    if (!file) { fprintf(log, "fixture_missing=1\n"); fclose(log); return 2; }
    char line[80] = {0};
    int valid = fgets(line, sizeof(line), file) && fgetc(file) == EOF;
    fclose(file);
    char *save = NULL;
    char *account_text = strtok_r(line, " \r\n", &save);
    char *online_id = strtok_r(NULL, " \r\n", &save);
    char *token = strtok_r(NULL, " \r\n", &save);
    if (!valid || !account_text || !online_id || !token ||
        strtok_r(NULL, " \r\n", &save) || strlen(token) != 15) {
        fprintf(log, "fixture_invalid=1\n"); fclose(log); return 3;
    }
    char *end;
    unsigned long long account_id = strtoull(account_text, &end, 10);
    if (*end || !account_id || sceUserServiceInitialize(NULL) != 0) {
        fprintf(log, "identity_invalid=1\n"); fclose(log); return 4;
    }
    int32_t local_user = -1;
    if (sceUserServiceGetForegroundUser(&local_user) != 0 || local_user < 0) {
        fprintf(log, "local_user_invalid=1\n"); fclose(log); return 5;
    }
    FreedomVoicePresence presence;
    int started = freedom_voice_presence_start(&presence, local_user,
                                               (uint64_t)account_id, online_id, token);
    memset(line, 0, sizeof(line));
    fprintf(log, "worker_started=%d\n", started == 0);
    if (started != 0) { fclose(log); return 6; }
    sleep(PROBE_SECONDS);
    freedom_voice_presence_stop(&presence);
    fprintf(log, "worker_stopped=1\n");
    fclose(log);
    return 0;
}
