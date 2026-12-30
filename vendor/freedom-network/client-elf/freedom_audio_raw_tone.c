// Minimal direct AudioOut diagnostic. No resampling, network, or microphone.
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>
extern int32_t sceAudioOutInit(void);
extern int32_t sceAudioOutOpen(int32_t, int32_t, int32_t, uint32_t, uint32_t, uint32_t);
extern int32_t sceAudioOutOutput(int32_t, const void *);
extern int32_t sceAudioOutSetVolume(int32_t, int32_t, int32_t *);
extern int32_t sceAudioOutClose(int32_t);
extern int sceUserServiceInitialize(const void *);
extern int sceUserServiceTerminate(void);
int main(void) {
    FILE *log = fopen("/data/freedom/voice_raw_tone.log", "w");
    if (log) { setvbuf(log, NULL, _IONBF, 0); stdout = log; }
    puts("raw 48k stereo AudioOut tone; no resampling/network/microphone");
    printf("user init=%d audio init=%d\n", sceUserServiceInitialize(0), sceAudioOutInit());
    int32_t handle = -1;
    for (int attempt = 0; attempt < 20; ++attempt) {
        handle = sceAudioOutOpen(0xff, 0, 0, 256, 48000, 1);
        if (handle >= 0) break;
        printf("open attempt=%d result=0x%08x\n", attempt, (uint32_t)handle);
        usleep(500000);
    }
    if (handle < 0) return 2;
    int32_t volume[2] = {32767, 32767};
    printf("handle=0x%08x volume=%d\n", (uint32_t)handle,
           sceAudioOutSetVolume(handle, 3, volume));
    int32_t samples[512];
    uint32_t phase = 0;
    const uint32_t step = (uint32_t)(((uint64_t)440 << 32) / 48000);
    int submitted = 0;
    for (; submitted < 750; ++submitted) {
        for (int i = 0; i < 256; ++i) {
            uint16_t position = (uint16_t)(phase >> 16);
            int32_t wave = position < 32768 ? -32768 + (int32_t)position * 2
                : 32767 - ((int32_t)position - 32768) * 2;
            int16_t sample = (int16_t)(wave * 12000 / 32768);
            samples[i * 2] = sample;
            samples[i * 2 + 1] = sample;
            phase += step;
        }
        int32_t result = sceAudioOutOutput(handle, samples);
        if (result != 256) {
            printf("output frame=%d result=0x%08x\n", submitted, (uint32_t)result);
            break;
        }
    }
    printf("submitted=%d close=%d\n", submitted, sceAudioOutClose(handle));
    sceUserServiceTerminate();
    return submitted == 750 ? 0 : 3;
}
