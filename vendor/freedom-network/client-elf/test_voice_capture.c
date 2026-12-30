/* Host regression for 48 kHz native-grain to 16 kHz wire-frame continuity. */
#include "freedom_voice_audio.h"

#include <assert.h>
#include <stdint.h>
#include <string.h>

static unsigned int native_cursor;
static unsigned int native_reads;
static int32_t output_status = 256;

static int32_t input_init(void) { return 0; }
static int32_t input_open(int32_t user, uint32_t type, uint32_t index,
                          uint32_t length, uint32_t rate, uint32_t format) {
    (void)user; (void)type; (void)index; (void)format;
    assert(length == 256 && rate == 48000);
    return 7;
}
static int32_t input_read(int32_t handle, void *out) {
    assert(handle == 7);
    int16_t *samples = out;
    for (unsigned int i = 0; i < 256; ++i)
        samples[i] = (int16_t)native_cursor++;
    ++native_reads;
    return 256;
}
static int32_t input_close(int32_t handle) {
    assert(handle == 7);
    return 0;
}

void *dlopen(const char *name, int flags) {
    (void)flags;
    assert(strcmp(name, "libSceAudioIn.sprx") == 0);
    return (void *)1;
}
void *dlsym(void *library, const char *symbol) {
    assert(library == (void *)1);
    if (strcmp(symbol, "sceAudioInInit") == 0) return (void *)input_init;
    if (strcmp(symbol, "sceAudioInOpen") == 0) return (void *)input_open;
    if (strcmp(symbol, "sceAudioInInput") == 0) return (void *)input_read;
    if (strcmp(symbol, "sceAudioInClose") == 0) return (void *)input_close;
    return 0;
}
int dlclose(void *library) { assert(library == (void *)1); return 0; }

int32_t sceAudioOutInit(void) { return (int32_t)0x8026000e; }
int32_t sceAudioOutOpen(int32_t user, int32_t type, int32_t index,
                         uint32_t length, uint32_t rate, uint32_t format) {
    (void)user; (void)type; (void)index; (void)length;
    (void)rate; (void)format;
    return 9;
}
int32_t sceAudioOutOutput(int32_t handle, const void *samples) {
    (void)handle; (void)samples; return output_status;
}
int32_t sceAudioOutClose(int32_t handle) { (void)handle; return 0; }
int32_t sceAudioOutSetVolume(int32_t handle, int32_t flags, int32_t *volume) {
    (void)handle; (void)flags; (void)volume; return 0;
}

int main(void) {
    FreedomVoiceMicrophone mic;
    FreedomVoicePlayback playback;
    int16_t frame[FREEDOM_VOICE_FRAME_SAMPLES];
    freedom_voice_microphone_init(&mic);
    assert(freedom_voice_microphone_open(&mic, 1) == FREEDOM_VOICE_OK);
    for (unsigned int f = 0; f < 4; ++f) {
        assert(freedom_voice_microphone_read(&mic, frame,
                                            FREEDOM_VOICE_FRAME_SAMPLES)
               == FREEDOM_VOICE_OK);
        for (unsigned int i = 0; i < FREEDOM_VOICE_FRAME_SAMPLES; ++i)
            assert(frame[i] == (int16_t)((f * 320 + i) * 3 + 1));
    }
    assert(native_reads == 15 && native_cursor == 3840);
    assert(freedom_voice_microphone_close(&mic) == FREEDOM_VOICE_OK);
    native_cursor = 0;
    assert(freedom_voice_microphone_open(&mic, 1) == FREEDOM_VOICE_OK);
    assert(freedom_voice_microphone_read(&mic, frame,
                                        FREEDOM_VOICE_FRAME_SAMPLES)
           == FREEDOM_VOICE_OK);
    assert(frame[0] == 1);
    assert(freedom_voice_microphone_close(&mic) == FREEDOM_VOICE_OK);
    memset(frame, 0, sizeof(frame));
    freedom_voice_playback_init(&playback);
    assert(freedom_voice_playback_open(&playback, 1, 16384)
           == FREEDOM_VOICE_OK);
    output_status = 0;
    assert(freedom_voice_playback_write(&playback, frame,
                                       FREEDOM_VOICE_FRAME_SAMPLES)
           == FREEDOM_VOICE_ERROR_OUTPUT_WRITE);
    output_status = 256;
    assert(freedom_voice_playback_close(&playback) == FREEDOM_VOICE_OK);
    return 0;
}
