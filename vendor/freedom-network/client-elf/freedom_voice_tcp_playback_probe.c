// SPDX-License-Identifier: GPL-3.0-or-later
// Receive-only diagnostic: Freedom VPS -> LAN test bridge -> PS5 AudioOut.
// No microphone, Party2, injection, account token, or Internet socket on the PS5.
#include "freedom_voice_audio.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>

extern int sceNetInit(void);
extern int sceNetSocket(const char *name, int domain, int type, int protocol);
extern int sceNetConnect(int socket, const struct sockaddr *address,
                         unsigned int address_length);
extern int sceNetRecv(int socket, void *buffer, size_t length, int flags);
extern int sceNetSocketClose(int socket);
extern int sceNetSetsockopt(int socket, int level, int option,
                            const void *value, unsigned int value_length);
extern int sceUserServiceInitialize(const void *params);
extern int sceUserServiceTerminate(void);
extern int sceUserServiceGetForegroundUser(int *user_id);

#define BRIDGE_ADDRESS "192.0.2.101"
#define BRIDGE_PORT 19210
#define MAX_FRAMES 500

static int receive_frame(int socket, int16_t *samples) {
    size_t offset = 0;
    while (offset < FREEDOM_VOICE_FRAME_BYTES) {
        int count = sceNetRecv(socket, (char *)samples + offset,
                               FREEDOM_VOICE_FRAME_BYTES - offset, 0);
        if (count <= 0)
            return count;
        offset += (size_t)count;
    }
    return 1;
}

int main(void) {
    FILE *log = fopen("/data/freedom/voice_tcp_playback_probe.log", "w");
    if (log) {
        setvbuf(log, NULL, _IONBF, 0);
        stdout = log;
        stderr = log;
    }
    setvbuf(stdout, NULL, _IONBF, 0);
    puts("freedom voice: receive-only LAN bridge playback probe; no microphone");

    int user_id = -1;
    int socket = -1;
    int result = sceUserServiceInitialize(NULL);
    if (result != 0) {
        printf("user service init=%d\n", result);
        return 2;
    }
    result = sceUserServiceGetForegroundUser(&user_id);
    if (result != 0) {
        printf("foreground user=%d\n", result);
        sceUserServiceTerminate();
        return 3;
    }

    FreedomVoicePlayback playback;
    freedom_voice_playback_init(&playback);
    result = freedom_voice_playback_open(&playback, user_id,
                                         FREEDOM_VOICE_VOLUME_MAX);
    if (result != FREEDOM_VOICE_OK) {
        printf("playback open result=%d native=%d\n", result,
               freedom_voice_playback_native_error(&playback));
        sceUserServiceTerminate();
        return 4;
    }

    result = sceNetInit();
    if (result != 0) {
        printf("network init=%d\n", result);
        goto fail;
    }
    socket = sceNetSocket("freedom_voice_tcp_rx", AF_INET, SOCK_STREAM, 0);
    if (socket < 0) {
        printf("socket=%d\n", socket);
        goto fail;
    }
    struct timeval timeout = {15, 0};
    result = sceNetSetsockopt(socket, SOL_SOCKET, SO_RCVTIMEO,
                              &timeout, sizeof(timeout));
    if (result != 0) {
        printf("receive timeout=%d\n", result);
        goto fail;
    }
    struct sockaddr_in bridge;
    memset(&bridge, 0, sizeof(bridge));
    bridge.sin_family = AF_INET;
    bridge.sin_port = htons(BRIDGE_PORT);
    bridge.sin_addr.s_addr = inet_addr(BRIDGE_ADDRESS);
    result = sceNetConnect(socket, (const struct sockaddr *)&bridge,
                           sizeof(bridge));
    if (result != 0) {
        printf("bridge connect=%d\n", result);
        goto fail;
    }
    puts("connected to LAN test bridge; waiting for relay PCM");

    int frames = 0;
    uint32_t peak = 0;
    for (; frames < MAX_FRAMES; ++frames) {
        int16_t samples[FREEDOM_VOICE_FRAME_SAMPLES];
        result = receive_frame(socket, samples);
        if (result != 1) {
            printf("receive stopped at frame=%d result=%d\n", frames, result);
            break;
        }
        FreedomVoiceActivity activity = freedom_voice_activity_measure(samples);
        if (activity.peak > peak)
            peak = activity.peak;
        result = freedom_voice_playback_write(
            &playback, samples, FREEDOM_VOICE_FRAME_SAMPLES);
        if (result != FREEDOM_VOICE_OK) {
            printf("playback frame=%d result=%d native=%d\n", frames, result,
                   freedom_voice_playback_native_error(&playback));
            goto fail;
        }
    }
    printf("playback frames=%d peak=%u/1000\n", frames, peak);
    sceNetSocketClose(socket);
    socket = -1;
    result = freedom_voice_playback_close(&playback);
    printf("playback close=%d native=%d\n", result,
           freedom_voice_playback_native_error(&playback));
    sceUserServiceTerminate();
    return frames > 0 && result == FREEDOM_VOICE_OK ? 0 : 5;

fail:
    if (socket >= 0)
        sceNetSocketClose(socket);
    printf("playback cleanup=%d native=%d\n",
           freedom_voice_playback_close(&playback),
           freedom_voice_playback_native_error(&playback));
    sceUserServiceTerminate();
    return 6;
}
