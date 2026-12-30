/* Controlled FW13.60 diagnostic: PartyDaemon AudioIn/Out <-> native WSS.
 * Uses a temporary bound NP party fixture and an optional test-only peer. */
#define main party_voice_pc_bridge_probe_main
#include "party_voice_full_duplex_probe.c"
#undef main
#include "freedom_voice_wss.h"
#include "freedom_voice_pcm.h"
#include "freedom_voice_packet.h"

typedef struct {
    uint8_t bytes[16384];
    size_t head, tail, used;
    unsigned packets, grains, dropped;
} PlaybackQueue;

static void enqueue_playback(PlaybackQueue *queue, const int16_t pcm[320]) {
    int16_t stereo[1920];
    freedom_voice_upsample_frame(pcm, stereo);
    if (sizeof(stereo) > sizeof(queue->bytes) - queue->used) {
        queue->dropped++;
        return;
    }
    const uint8_t *src = (const uint8_t *)stereo;
    for (size_t i = 0; i < sizeof(stereo); i++) {
        queue->bytes[queue->tail] = src[i];
        queue->tail = (queue->tail + 1) % sizeof(queue->bytes);
    }
    queue->used += sizeof(stereo);
    queue->packets++;
}

static int submit_playback(pid_t pid, uint64_t map, PlaybackQueue *queue) {
    if (queue->used < 1024) return 0;
    uint32_t ready = 0;
    if (kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET + 148,
                            &ready, sizeof(ready)) != 0) return -1;
    if (ready) return 0;
    uint8_t grain[1024];
    for (size_t i = 0; i < sizeof(grain); i++)
        grain[i] = queue->bytes[(queue->head + i) % sizeof(queue->bytes)];
    if (kernel_proc_copyin(pid, grain, map + MIC_SHARED_OFFSET + 768,
                           sizeof(grain)) != 0) return -1;
    ready = 1;
    if (kernel_proc_copyin(pid, &ready, map + MIC_SHARED_OFFSET + 148,
                           sizeof(ready)) != 0) return -1;
    queue->head = (queue->head + sizeof(grain)) % sizeof(queue->bytes);
    queue->used -= sizeof(grain);
    queue->grains++;
    return 0;
}

static int load_native_fixture(char token[16], char session[37]) {
    FILE *file = fopen("/data/freedom/probe_party_fixture.cfg", "r");
    if (!file) return -1;
    char line[80] = {0};
    int ok = fgets(line, sizeof(line), file) != NULL && fgetc(file) == EOF;
    fclose(file);
    if (!ok || strlen(line) != 53 || line[15] != ' ' || line[52] != '\n') return -1;
    memcpy(token, line, 15); token[15] = 0;
    memcpy(session, line + 16, 36); session[36] = 0;
    memset(line, 0, sizeof(line));
    return 0;
}

int main(void) {
    FILE *log = fopen("/data/freedom/party_voice_wss_capture.log", "w");
    if (!log) return 1;
    setvbuf(log, NULL, _IONBF, 0);
    char token[16] = {0}, session[37] = {0};
    if (load_native_fixture(token, session) != 0) {
        fprintf(log, "fixture_invalid=1\n"); fclose(log); return 2;
    }
    FreedomVoiceWss ws = { .pool = -1, .socket = -1, .ssl = -1, .connection = -1 };
    pid_t pid = -1;
    uint64_t map = 0;
    int installed = install_worker(log, &pid, &map, MIC_READ_GRAINS);
    fprintf(log, "install=%d\n", installed);
    if (installed != MIC_INSTALLED) { fclose(log); return 3; }
    int connected = freedom_voice_wss_open(&ws, token);
    memset(token, 0, sizeof(token));
    if (connected == 0) connected = freedom_voice_wss_join(&ws, session);
    if (connected == 0) connected = freedom_voice_wss_nonblocking(&ws);
    fprintf(log, "wss=%d verify_bits=0x%08x peer_id_valid=%d\n",
            connected, ws.verify_errors, ws.peer_id_valid);
    FreedomVoiceDownsampler down = {0};
    uint8_t frame_buffer[8192];
    int16_t grain[256], pcm[320];
    PlaybackQueue playback = {0};
    unsigned grains = 0, sent = 0, dropped = 0, pings = 0;
    int failed = connected != 0;
    while (!failed && grains < MIC_READ_GRAINS) {
        uint32_t ready = 0;
        for (int wait = 0; wait < 12000 && !ready; wait++) {
            FreedomWsFrame frame;
            int polled = freedom_voice_wss_poll(&ws, frame_buffer,
                                                sizeof(frame_buffer), &frame);
            if (polled < 0) { failed = 1; break; }
            if (polled == 1 && frame.opcode == 9) pings++;
            if (polled == 1 && frame.opcode == 2) {
                uint8_t sender[16];
                int16_t incoming[320];
                if (freedom_voice_packet_decode(frame.payload, frame.length,
                                                ws.peer_id, sender, incoming) != 0) {
                    failed = 1; break;
                }
                enqueue_playback(&playback, incoming);
            }
            if (submit_playback(pid, map, &playback) != 0) { failed = 1; break; }
            if (kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET + 144,
                                    &ready, sizeof(ready)) != 0) {
                failed = 1; break;
            }
            if (!ready) usleep(1000);
        }
        if (failed || !ready ||
            kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET + 256,
                                grain, sizeof(grain)) != 0) { failed = 1; break; }
        uint32_t clear = 0;
        if (kernel_proc_copyin(pid, &clear,
                               map + MIC_SHARED_OFFSET + 144, sizeof(clear)) != 0) {
            failed = 1; break;
        }
        grains++;
        int complete = freedom_voice_downsample_grain(&down, grain, pcm);
        if (complete < 0) { failed = 1; break; }
        if (complete == 1) {
            int result = freedom_voice_wss_send_pcm(&ws, pcm);
            if (result == 0) sent++;
            else if (result == 1) dropped++;
            else { failed = 1; break; }
        }
    }
    uint32_t done = 1;
    if (kernel_proc_copyin(pid, &done, map + MIC_SHARED_OFFSET + 152,
                           sizeof(done)) != 0) failed = 1;
    freedom_voice_wss_close(&ws);
    usleep(1000000);
    struct mic_shared result;
    memset(&result, 0, sizeof(result));
    int copied = kernel_proc_copyout(pid, map + MIC_SHARED_OFFSET,
                                     &result, sizeof(result));
    uint64_t thread_handle = 0;
    int thread_copy = kernel_proc_copyout(pid, map + MIC_THREAD_SLOT_OFFSET,
                                         &thread_handle, sizeof(thread_handle));
    fprintf(log, "thread_slot_copy=%d handle=0x%llx handle_protection=%d\n",
            thread_copy, (unsigned long long)thread_handle,
            thread_copy == 0 ? kernel_get_vmem_protection(pid, (intptr_t)thread_handle, 8) : -1);
    fprintf(log, "grains=%u fv01_sent=%u dropped=%u received=%u playback_grains=%u playback_dropped=%u pings=%u failed=%d copied=%d stage=%u state=%u read=%d close=%d output=%d capture_timeout=%u\n",
            grains, sent, dropped, playback.packets, playback.grains,
            playback.dropped, pings, failed, copied,
            result.stage, result.state, result.in_read_error,
            result.in_close_error, result.out_output_error, result.capture_timeout);
    int reclaimed = reclaim_worker(log, pid, map);
    fclose(log);
    return !failed && reclaimed == 0 && copied == 0 && result.state == 2 &&
           result.in_close_error == 0 && result.capture_timeout == 0 &&
           grains == MIC_READ_GRAINS ? 0 : 4;
}
