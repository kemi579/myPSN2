#pragma clang diagnostic ignored "-Wunused-function"
#define FREEDOM_PARTY_AUDIO_DRIVER 1
#include "party_voice_full_duplex_probe.c"
#include "freedom_voice_party_audio.h"

int freedom_party_audio_start(FreedomPartyAudio *audio, FILE *log) {
    if (!audio || !log || audio->running) return -1;
    memset(audio, 0, sizeof(*audio));
    pid_t pid = -1;
    uint64_t map = 0;
    int result = install_worker(log, &pid, &map, 0);
    if (result != MIC_INSTALLED) {
        fprintf(log, "party audio install failed=%d\n", result);
        return result;
    }
    audio->daemon_pid = pid;
    audio->map = map;
    audio->running = 1;
    fprintf(log, "party audio started pid=%d map=0x%llx\n",
            pid, (unsigned long long)map);
    return 0;
}

int freedom_party_audio_capture(FreedomPartyAudio *audio, int16_t grain[256]) {
    if (!audio || !audio->running || !grain) return -1;
    if ((audio->grains % 200) == 0) {
        int32_t current_pid = find_pid_by_name("ScePartyDaemon");
        if (current_pid > 0 && current_pid != audio->daemon_pid) return -1;
        /* An unavailable process list is not evidence of a daemon restart.
         * The copyout below still checks whether the old mapping is live. */
    }
    uint32_t ready = 0;
    if (kernel_proc_copyout(audio->daemon_pid,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, capture_ready),
            &ready, sizeof(ready)) != 0) return -1;
    if (ready != 1) return ready == 0 ? 0 : -1;
    if (kernel_proc_copyout(audio->daemon_pid,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, capture_pcm),
            grain, sizeof(int16_t) * 256) != 0) return -1;
    const uint32_t clear = 0;
    if (kernel_proc_copyin(audio->daemon_pid, &clear,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, capture_ready),
            sizeof(clear)) != 0) return -1;
    audio->grains++;
    return 1;
}

int freedom_party_audio_playback(FreedomPartyAudio *audio,
                                 const int16_t stereo_grain[512]) {
    if (!audio || !audio->running || !stereo_grain) return -1;
    uint32_t ready = 0;
    if (kernel_proc_copyout(audio->daemon_pid,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, playback_ready),
            &ready, sizeof(ready)) != 0) return -1;
    if (ready != 0) return ready == 1 ? 1 : -1;
    if (kernel_proc_copyin(audio->daemon_pid, stereo_grain,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, playback_pcm),
            sizeof(int16_t) * 512) != 0) return -1;
    ready = 1;
    return kernel_proc_copyin(audio->daemon_pid, &ready,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, playback_ready),
            sizeof(ready)) == 0 ? 0 : -1;
}

int freedom_party_audio_daemon_pid(void) {
    return find_pid_by_name("ScePartyDaemon");
}

int freedom_party_audio_stop(FreedomPartyAudio *audio, FILE *log) {
    if (!audio || !log || !audio->running) return -1;
    int result = -1;
    int32_t current_pid = find_pid_by_name("ScePartyDaemon");
    if (current_pid < 0) {
        fprintf(log, "party audio daemon identity unavailable before stop\n");
        goto finish;
    }
    if (current_pid != audio->daemon_pid) {
        fprintf(log, "party audio daemon changed before stop\n");
        result = 1;
        goto finish;
    }
    const uint32_t done = 1;
    if (kernel_proc_copyin(audio->daemon_pid, &done,
            audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, done),
            sizeof(done)) != 0) goto finish;
    uint32_t state = 0;
    for (int i = 0; i < 3000 && state != 2; i++) {
        if (kernel_proc_copyout(audio->daemon_pid,
                audio->map + MIC_SHARED_OFFSET + offsetof(struct mic_shared, state),
                &state, sizeof(state)) != 0) goto finish;
        if (state != 2) usleep(1000);
    }
    if (state != 2) {
        fprintf(log, "party audio stop timed out state=%u\n", state);
        goto finish;
    }
    usleep(100000);
    struct mic_shared final;
    if (kernel_proc_copyout(audio->daemon_pid, audio->map + MIC_SHARED_OFFSET,
                            &final, sizeof(final)) != 0) goto finish;
    fprintf(log, "party audio final state=%u read=%d in_close=%d output=%d out_close=%d timeout=%u\n",
            final.state, final.in_read_error, final.in_close_error,
            final.out_output_error, final.out_close_error, final.capture_timeout);
    int worker_ok = final.state == 2 && final.in_read_error == 256 &&
                    final.in_close_error == 0 && final.out_close_error == 0 &&
                    (final.out_output_error == 0 || final.out_output_error == 256) &&
                    final.capture_timeout == 0;
    result = reclaim_worker(log, audio->daemon_pid, audio->map);
    if (!worker_ok) result = -1;
finish:
    fprintf(log, "party audio stopped result=%d grains=%u\n", result, audio->grains);
    memset(audio, 0, sizeof(*audio));
    return result;
}
