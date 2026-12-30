/* Controlled cleanup of one completed diagnostic map from this boot only. */
#pragma clang diagnostic ignored "-Wunused-function"
#define FREEDOM_PARTY_AUDIO_DRIVER 1
#include "party_voice_full_duplex_probe.c"

#define RECLAIM_MAP 0x20096c000ULL

int main(void) {
    FILE *log = fopen("/data/freedom/party_voice_map_reclaim.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    int result = reclaim_worker(log, find_pid_by_name("ScePartyDaemon"), RECLAIM_MAP);
    fclose(log);
    return result == 0 ? 0 : 1;
}
