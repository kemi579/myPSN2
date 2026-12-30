// AudioOut route probe only: opens/closes ports, submits no samples.
#include <stdint.h>
#include <stdio.h>
extern int32_t sceAudioOutInit(void);
extern int32_t sceAudioOutOpen(int32_t, int32_t, int32_t, uint32_t, uint32_t, uint32_t);
extern int32_t sceAudioOutClose(int32_t);
extern int sceUserServiceInitialize(const void *);
extern int sceUserServiceGetForegroundUser(int *);
extern int sceUserServiceTerminate(void);
int main(void) {
    FILE *log = fopen("/data/freedom/voice_output_ports.log", "w");
    if (log) { setvbuf(log, NULL, _IONBF, 0); stdout = log; }
    int user = -1;
    printf("user init=%d\n", sceUserServiceInitialize(0));
    printf("foreground=%d\n", sceUserServiceGetForegroundUser(&user));
    printf("audio init=%d user=%d\n", sceAudioOutInit(), user);
    const int32_t users[2] = {0xff, user};
    for (int u = 0; u < 2; ++u) {
        for (int type = 0; type <= 2; ++type) {
            uint32_t format = type == 0 ? 1U : 0U;
            int32_t handle = sceAudioOutOpen(users[u], type, 0, 256, 48000, format);
            printf("user=%d type=%d format=%u open=%d (0x%08x)\n", users[u], type,
                   format, handle, (uint32_t)handle);
            if (handle >= 0) printf("close=%d\n", sceAudioOutClose(handle));
        }
    }
    sceUserServiceTerminate();
    return 0;
}
