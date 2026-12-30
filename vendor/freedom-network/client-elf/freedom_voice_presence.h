#ifndef FREEDOM_VOICE_PRESENCE_H
#define FREEDOM_VOICE_PRESENCE_H

#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>

typedef struct {
    pthread_t thread;
    pthread_t discovery_thread;
    pthread_mutex_t session_lock;
    atomic_int stop;
    atomic_int voice_alive;
    atomic_int discovery_alive;
    int started;
    int discovery_started;
    int32_t local_user;
    uint64_t account_id;
    char online_id[17];
    char native_token[16];
    char desired_session[37];
} FreedomVoicePresence;

/* Persistent party-presence transport. With FREEDOM_PARTY_AUDIO=1 it also
 * captures and plays native PartyDaemon audio for the discovered session. */
int freedom_voice_presence_start(FreedomVoicePresence *presence,
                                 int32_t local_user, uint64_t account_id,
                                 const char *online_id, const char *native_token);
void freedom_voice_presence_stop(FreedomVoicePresence *presence);

#endif
