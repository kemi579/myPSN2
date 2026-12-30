// SPDX-License-Identifier: GPL-3.0-or-later
// Local PS5 PCM audio only. No network, Party2, daemon, or relay injection code.
#include "freedom_voice_audio.h"

#include <dlfcn.h>
#include <string.h>

/* The PS5 SDK ships the AudioOut import library but not its public header. */
extern int32_t sceAudioOutInit(void);
extern int32_t sceAudioOutOpen(int32_t user_id, int32_t type, int32_t index,
                               uint32_t length, uint32_t frequency,
                               uint32_t format);
extern int32_t sceAudioOutOutput(int32_t handle, const void *samples);
extern int32_t sceAudioOutClose(int32_t handle);
extern int32_t sceAudioOutSetVolume(int32_t handle, int32_t flags,
                                    int32_t *volume);

#define AUDIO_OUT_SYSTEM_USER 0xFF
#define AUDIO_OUT_PORT_MAIN 0
#define AUDIO_OUT_FORMAT_STEREO 1U
#define AUDIO_OUT_RATE 48000U
#define AUDIO_OUT_GRANULE FREEDOM_VOICE_OUTPUT_PENDING_SAMPLES
#define AUDIO_OUT_VOLUME_STEREO 3

typedef int32_t (*sceAudioInInitFn)(void);
typedef int32_t (*sceAudioInOpenFn)(int32_t user_id, uint32_t type,
                                    uint32_t index, uint32_t length,
                                    uint32_t frequency, uint32_t format);
typedef int32_t (*sceAudioInInputFn)(int32_t handle, void *samples);
typedef int32_t (*sceAudioInCloseFn)(int32_t handle);

/* Deliberately isolated: failure here never prevents local AudioOut playback. */
static struct {
    bool attempted;
    void *library;
    sceAudioInInitFn init;
    sceAudioInOpenFn open;
    sceAudioInInputFn input;
    sceAudioInCloseFn close;
} audio_in;

static bool resolve_audio_in(void) {
    void *symbol;

    if (audio_in.attempted)
        return audio_in.library != NULL;
    audio_in.attempted = true;
    audio_in.library = dlopen("libSceAudioIn.sprx", RTLD_NOW | RTLD_LOCAL);
    if (!audio_in.library)
        return false;

    _Static_assert(sizeof(symbol) == sizeof(audio_in.open),
                   "function and data pointers must have equal size");
    symbol = dlsym(audio_in.library, "sceAudioInOpen");
    if (!symbol)
        goto unresolved;
    memcpy(&audio_in.open, &symbol, sizeof(symbol));
    symbol = dlsym(audio_in.library, "sceAudioInInit");
    if (!symbol)
        goto unresolved;
    memcpy(&audio_in.init, &symbol, sizeof(symbol));
    symbol = dlsym(audio_in.library, "sceAudioInInput");
    if (!symbol)
        goto unresolved;
    memcpy(&audio_in.input, &symbol, sizeof(symbol));
    symbol = dlsym(audio_in.library, "sceAudioInClose");
    if (!symbol)
        goto unresolved;
    memcpy(&audio_in.close, &symbol, sizeof(symbol));
    return true;

unresolved:
    dlclose(audio_in.library);
    audio_in.library = NULL;
    audio_in.init = NULL;
    audio_in.open = NULL;
    audio_in.input = NULL;
    audio_in.close = NULL;
    return false;
}

void freedom_voice_playback_init(FreedomVoicePlayback *playback) {
    if (playback) {
        memset(playback, 0, sizeof(*playback));
        playback->handle = -1;
    }
}

void freedom_voice_microphone_init(FreedomVoiceMicrophone *microphone) {
    if (microphone) {
        memset(microphone, 0, sizeof(*microphone));
        microphone->handle = -1;
    }
}

static int output_pending(FreedomVoicePlayback *playback) {
    int32_t status;

    memset(playback->pending + playback->pending_samples, 0,
           (AUDIO_OUT_GRANULE - playback->pending_samples) * sizeof(int16_t));
    playback->pending_samples = 0;
    status = sceAudioOutOutput(playback->handle, playback->pending);
    playback->native_error = status;
    /* PS5 returns the submitted frame count (256 here) on success. */
    if (status != (int32_t)(AUDIO_OUT_GRANULE / 2))
        return FREEDOM_VOICE_ERROR_OUTPUT_WRITE;
    return FREEDOM_VOICE_OK;
}

static int output_sample(FreedomVoicePlayback *playback, int32_t sample) {
    playback->pending[playback->pending_samples++] = (int16_t)sample;
    playback->pending[playback->pending_samples++] = (int16_t)sample;
    if (playback->pending_samples == AUDIO_OUT_GRANULE)
        return output_pending(playback);
    return FREEDOM_VOICE_OK;
}

int freedom_voice_playback_open(FreedomVoicePlayback *playback,
                                int32_t user_id, int32_t volume) {
    int32_t status;

    if (!playback || volume < 0 || volume > FREEDOM_VOICE_VOLUME_MAX)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    if (playback->handle >= 0)
        return FREEDOM_VOICE_ERROR_BAD_STATE;

    (void)user_id; /* MAIN is owned by the system user, not a login user. */
    memset(playback, 0, sizeof(*playback));
    playback->handle = -1;
    playback->volume[0] = volume;
    playback->volume[1] = volume;
    status = sceAudioOutInit();
    playback->native_error = status;
    if (status != 0 && status != (int32_t)0x8026000c &&
        status != (int32_t)0x8026000e)
        return FREEDOM_VOICE_ERROR_OUTPUT_OPEN;
    status = sceAudioOutOpen(AUDIO_OUT_SYSTEM_USER, AUDIO_OUT_PORT_MAIN, 0,
                            AUDIO_OUT_GRANULE / 2, AUDIO_OUT_RATE,
                            AUDIO_OUT_FORMAT_STEREO);
    playback->native_error = status;
    if (status < 0)
        return FREEDOM_VOICE_ERROR_OUTPUT_OPEN;
    playback->handle = status;

    status = sceAudioOutSetVolume(playback->handle, AUDIO_OUT_VOLUME_STEREO,
                                  playback->volume);
    playback->native_error = status;
    if (status != 0) {
        sceAudioOutClose(playback->handle);
        playback->handle = -1;
        return FREEDOM_VOICE_ERROR_OUTPUT_VOLUME;
    }
    return FREEDOM_VOICE_OK;
}

int freedom_voice_playback_write(FreedomVoicePlayback *playback,
                                 const int16_t *samples, size_t sample_count) {
    if (!playback || !samples || sample_count != FREEDOM_VOICE_FRAME_SAMPLES)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    if (playback->handle < 0)
        return FREEDOM_VOICE_ERROR_BAD_STATE;

    playback->native_error = 0;
    for (size_t i = 0; i < sample_count; ++i) {
        int32_t current = samples[i];
        int32_t delta = current - playback->previous_sample;
        for (uint32_t sub = 0; sub < 3; ++sub) {
            int result = output_sample(
                playback, playback->previous_sample + (delta * (int32_t)sub) / 3);
            if (result != FREEDOM_VOICE_OK)
                return result;
        }
        playback->previous_sample = samples[i];
    }
    return FREEDOM_VOICE_OK;
}

int freedom_voice_playback_close(FreedomVoicePlayback *playback) {
    int result = FREEDOM_VOICE_OK;
    int32_t write_native = 0;
    int32_t close_status;

    if (!playback)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    if (playback->handle < 0)
        return FREEDOM_VOICE_ERROR_BAD_STATE;

    playback->native_error = 0;
    if (playback->pending_samples != 0) {
        result = output_pending(playback);
        write_native = playback->native_error;
    }
    close_status = sceAudioOutClose(playback->handle);
    playback->handle = -1;
    playback->pending_samples = 0;
    playback->previous_sample = 0;
    if (close_status != 0) {
        playback->native_error = close_status;
        return FREEDOM_VOICE_ERROR_OUTPUT_CLOSE;
    }
    playback->native_error = write_native;
    return result;
}

int freedom_voice_microphone_open(FreedomVoiceMicrophone *microphone,
                                  int32_t user_id) {
    int32_t status;

    if (!microphone)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    if (microphone->handle >= 0)
        return FREEDOM_VOICE_ERROR_BAD_STATE;
    memset(microphone, 0, sizeof(*microphone));
    microphone->handle = -1;
    if (!resolve_audio_in())
        return FREEDOM_VOICE_ERROR_INPUT_UNAVAILABLE;

    status = audio_in.init();
    microphone->native_error = status;
    if (status < 0 && status != (int32_t)0x8026000c &&
        status != (int32_t)0x8026000e)
        return FREEDOM_VOICE_ERROR_INPUT_OPEN;
    status = audio_in.open(user_id, 0, 0, 256, 48000, 0);
    microphone->native_error = status;
    if (status < 0)
        return FREEDOM_VOICE_ERROR_INPUT_OPEN;
    microphone->handle = status;
    microphone->next_native_sample = 256;
    return FREEDOM_VOICE_OK;
}

int freedom_voice_microphone_read(FreedomVoiceMicrophone *microphone,
                                  int16_t *samples, size_t sample_count) {
    int32_t status;

    if (!microphone || !samples || sample_count != FREEDOM_VOICE_FRAME_SAMPLES)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    if (microphone->handle < 0 || !audio_in.input)
        return FREEDOM_VOICE_ERROR_BAD_STATE;
    /* A 20 ms wire frame consumes exactly 960 native samples. AudioIn reads
     * 256 at a time, so carry the remainder into the next frame. */
    for (size_t i = 0; i < sample_count; ++i) {
        int32_t sum = 0;
        for (size_t sub = 0; sub < 3; ++sub) {
            if (microphone->next_native_sample == 256) {
                status = audio_in.input(microphone->handle,
                                        microphone->native_pending);
                microphone->native_error = status;
                if (status != 256)
                    return FREEDOM_VOICE_ERROR_INPUT_READ;
                microphone->next_native_sample = 0;
            }
            sum += microphone->native_pending[microphone->next_native_sample++];
        }
        samples[i] = (int16_t)(sum / 3);
    }
    return FREEDOM_VOICE_OK;
}

int freedom_voice_microphone_close(FreedomVoiceMicrophone *microphone) {
    int32_t status;

    if (!microphone)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    if (microphone->handle < 0 || !audio_in.close)
        return FREEDOM_VOICE_ERROR_BAD_STATE;
    status = audio_in.close(microphone->handle);
    microphone->native_error = status;
    microphone->handle = -1;
    if (status != 0)
        return FREEDOM_VOICE_ERROR_INPUT_CLOSE;
    return FREEDOM_VOICE_OK;
}

int32_t freedom_voice_playback_native_error(const FreedomVoicePlayback *playback) {
    return playback ? playback->native_error : FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
}

int32_t freedom_voice_microphone_native_error(const FreedomVoiceMicrophone *microphone) {
    return microphone ? microphone->native_error : FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
}

int freedom_voice_generate_tone(int16_t *samples, size_t sample_count,
                                uint32_t *phase, uint32_t frequency_hz,
                                int32_t amplitude) {
    uint32_t step;

    if (!samples || !phase || sample_count != FREEDOM_VOICE_FRAME_SAMPLES ||
        frequency_hz < 20 || frequency_hz > 2000 ||
        amplitude < 0 || amplitude > 32767)
        return FREEDOM_VOICE_ERROR_INVALID_ARGUMENT;
    step = (uint32_t)(((uint64_t)frequency_hz << 32) /
                      FREEDOM_VOICE_SAMPLE_RATE);
    for (size_t i = 0; i < sample_count; ++i) {
        uint16_t position = (uint16_t)(*phase >> 16);
        int32_t wave;
        if (position < 32768U)
            wave = -32768 + (int32_t)position * 2;
        else
            wave = 32767 - ((int32_t)position - 32768) * 2;
        samples[i] = (int16_t)((wave * amplitude) / 32768);
        *phase += step;
    }
    return FREEDOM_VOICE_OK;
}

static uint32_t integer_square_root(uint64_t value) {
    uint64_t result = 0;
    uint64_t bit = 1ULL << 62;

    while (bit > value)
        bit >>= 2;
    while (bit != 0) {
        if (value >= result + bit) {
            value -= result + bit;
            result = (result >> 1) + bit;
        } else {
            result >>= 1;
        }
        bit >>= 2;
    }
    return (uint32_t)result;
}

FreedomVoiceActivity freedom_voice_activity_measure(const int16_t *samples) {
    FreedomVoiceActivity activity = {0, 0, false};
    uint32_t peak = 0;
    uint64_t square_sum = 0;

    if (!samples)
        return activity;
    for (size_t i = 0; i < FREEDOM_VOICE_FRAME_SAMPLES; ++i) {
        int32_t sample = samples[i];
        uint32_t magnitude = sample < 0 ? (uint32_t)(-sample) : (uint32_t)sample;
        if (magnitude > peak)
            peak = magnitude;
        square_sum += (uint64_t)magnitude * magnitude;
    }
    activity.peak = (uint16_t)((peak * 1000U + 16384U) / 32768U);
    {
        uint32_t rms = integer_square_root(
            (square_sum + FREEDOM_VOICE_FRAME_SAMPLES / 2U) /
            FREEDOM_VOICE_FRAME_SAMPLES);
        activity.rms = (uint16_t)((rms * 1000U + 16384U) / 32768U);
    }
    activity.active = activity.rms >= 10; /* 1% full-scale RMS threshold. */
    return activity;
}

const char *freedom_voice_audio_strerror(int result) {
    switch (result) {
    case FREEDOM_VOICE_OK: return "success";
    case FREEDOM_VOICE_ERROR_INVALID_ARGUMENT: return "invalid argument or frame size";
    case FREEDOM_VOICE_ERROR_BAD_STATE: return "audio device is not in the required state";
    case FREEDOM_VOICE_ERROR_OUTPUT_OPEN: return "sceAudioOutOpen failed";
    case FREEDOM_VOICE_ERROR_OUTPUT_VOLUME: return "sceAudioOutSetVolume failed";
    case FREEDOM_VOICE_ERROR_OUTPUT_WRITE: return "sceAudioOutOutput failed";
    case FREEDOM_VOICE_ERROR_OUTPUT_CLOSE: return "sceAudioOutClose failed";
    case FREEDOM_VOICE_ERROR_INPUT_UNAVAILABLE: return "libSceAudioIn.sprx or its symbols are unavailable";
    case FREEDOM_VOICE_ERROR_INPUT_OPEN: return "sceAudioInOpen failed";
    case FREEDOM_VOICE_ERROR_INPUT_READ: return "sceAudioInInput failed";
    case FREEDOM_VOICE_ERROR_INPUT_CLOSE: return "sceAudioInClose failed";
    case FREEDOM_VOICE_ERROR_UNSUPPORTED_FORMAT: return "unsupported audio format";
    default: return "unknown Freedom voice audio error";
    }
}
