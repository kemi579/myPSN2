/* Auth-only validation of the reusable native voice transport. */
#include "freedom_local_user.h"
#include "freedom_voice_wss.h"
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include <unistd.h>

static int native_token(char out[16]) {
    char directory[80], path[112], line[128] = {0};
    if (freedom_user_dir(freedom_current_local_user(), directory, sizeof(directory)) != 0 ||
        snprintf(path, sizeof(path), "%s/account.cfg", directory) >= (int)sizeof(path)) return -1;
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) return -1;
    int file = open(path, O_RDONLY | O_NOFOLLOW);
    int n = file >= 0 ? (int)read(file, line, sizeof(line) - 1) : -1;
    if (file >= 0) close(file);
    if (freedom_user_file_end(original_euid) != 0 || n <= 0) return -1;
    line[n] = 0;
    char *first = strchr(line, ' '), *second = first ? strchr(first + 1, ' ') : NULL;
    char *end = second ? strchr(second + 1, '\n') : NULL;
    if (!first || !second || !end || end[1] || end - second - 1 != 15) return -1;
    memcpy(out, second + 1, 15);
    out[15] = 0;
    memset(line, 0, sizeof(line));
    return 0;
}

int main(void) {
    FILE *log = fopen("/data/freedom/probe_voice_transport.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    char token[16];
    int read_result = native_token(token);
    fprintf(log, "credential_available=%d\n", read_result == 0);
    if (read_result != 0) { fclose(log); return 1; }
    FreedomVoiceWss ws;
    int opened = freedom_voice_wss_open(&ws, token);
    memset(token, 0, sizeof(token));
    fprintf(log, "transport_open=%d verify_bits=0x%08x\n", opened, ws.verify_errors);
    if (opened != 0) { fclose(log); return 1; }
    int timeout = freedom_voice_wss_receive_timeout(&ws, 1200);
    fprintf(log, "receive_timeout=%d\n", timeout);
    int nonblocking = freedom_voice_wss_nonblocking(&ws);
    fprintf(log, "nonblocking=%d\n", nonblocking);
    struct timeval before, after;
    gettimeofday(&before, NULL);
    uint8_t buffer[8192];
    FreedomWsFrame frame;
    int received = freedom_voice_wss_poll(&ws, buffer, sizeof(buffer), &frame);
    gettimeofday(&after, NULL);
    long elapsed = (after.tv_sec - before.tv_sec) * 1000L +
        (after.tv_usec - before.tv_usec) / 1000L;
    fprintf(log, "idle_poll=%d io=0x%08x elapsed_ms=%ld\n", received,
            ws.last_io_error, elapsed);
    unsigned pings = 0;
    for (int i = 0; i < 1600 && received >= 0; i++) {
        usleep(20000);
        received = freedom_voice_wss_poll(&ws, buffer, sizeof(buffer), &frame);
        if (received == 1 && frame.opcode == 9) pings++;
    }
    fprintf(log, "persistent_poll=%d pings=%u io=0x%08x\n",
            received, pings, ws.last_io_error);
    freedom_voice_wss_close(&ws);
    fclose(log);
    return 0;
}
