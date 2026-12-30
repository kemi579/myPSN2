/* Read-only check of the current PartyDaemon identity and resolved symbols. */
#define main party_voice_invasive_probe_main
#include "party_voice_full_duplex_probe.c"
#undef main

int main(void) {
    FILE *log = fopen("/data/freedom/party_voice_preflight.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    uint64_t thread = 0, gadget = 0;
    uint32_t kernel_handle = 0;
    pid_t pid = find_pid_by_name("ScePartyDaemon");
    int result = pid > 0 ? preflight(pid, &thread, &gadget,
                                     &kernel_handle, log) : -1;
    fprintf(log, "preflight=%d pid=%d thread=0x%llx gadget=0x%llx\n",
            result, pid, (unsigned long long)thread,
            (unsigned long long)gadget);
    fclose(log);
    return result == 0 ? 0 : 1;
}
