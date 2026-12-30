/* Controlled diagnostic only. Uses a temporary NP account and party fixture,
 * never the foreground user's private account.cfg or live party. */
#include "freedom_voice_wss.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int load_fixture(char token[16], char session[37]) {
    FILE *file = fopen("/data/freedom/probe_party_fixture.cfg", "r");
    if (!file) return -1;
    char line[80] = {0};
    int ok = fgets(line, sizeof(line), file) != NULL && fgetc(file) == EOF;
    fclose(file);
    if (!ok || strlen(line) != 53 || line[15] != ' ' || line[52] != '\n') return -1;
    memcpy(token, line, 15);
    token[15] = 0;
    memcpy(session, line + 16, 36);
    session[36] = 0;
    memset(line, 0, sizeof(line));
    return 0;
}

int main(void) {
    FILE *log = fopen("/data/freedom/probe_voice_party_fixture.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    char token[16] = {0}, session[37] = {0};
    if (load_fixture(token, session) != 0) {
        fprintf(log, "fixture_invalid=1\n");
        fclose(log);
        return 2;
    }
    FreedomVoiceWss ws = { .pool = -1, .socket = -1, .ssl = -1, .connection = -1 };
    int opened = freedom_voice_wss_open(&ws, token);
    memset(token, 0, sizeof(token));
    fprintf(log, "opened=%d verify_bits=0x%08x\n", opened, ws.verify_errors);
    if (opened != 0) { fclose(log); return 3; }
    int joined = freedom_voice_wss_join(&ws, session);
    fprintf(log, "joined=%d peer_id_valid=%d\n", joined, ws.peer_id_valid);
    if (joined != 0 || !ws.peer_id_valid || freedom_voice_wss_nonblocking(&ws) != 0) {
        freedom_voice_wss_close(&ws);
        fclose(log);
        return 4;
    }
    int16_t silent_pcm[320] = {0};
    int sent = freedom_voice_wss_send_pcm(&ws, silent_pcm);
    fprintf(log, "silent_fv01_accepted=%d\n", sent == 0);
    if (sent != 0) {
        freedom_voice_wss_close(&ws);
        fclose(log);
        return 5;
    }
    uint8_t buffer[8192];
    FreedomWsFrame frame;
    int pings = 0, errors = 0;
    for (int tick = 0; tick < 1750; tick++) {
        int result = freedom_voice_wss_poll(&ws, buffer, sizeof(buffer), &frame);
        if (result < 0) { errors++; break; }
        if (result == 1 && frame.opcode == 9) pings++;
        usleep(20000);
    }
    fprintf(log, "pings=%d errors=%d last_io=0x%08x\n",
            pings, errors, ws.last_io_error);
    freedom_voice_wss_close(&ws);
    fclose(log);
    return errors ? 6 : 0;
}
