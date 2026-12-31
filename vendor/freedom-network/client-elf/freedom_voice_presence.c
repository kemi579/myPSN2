#include "freedom_voice_presence.h"
#include "freedom_voice_wss.h"
#include "push_relay_http.h"
#include "push_relay_parse.h"
#ifndef FREEDOM_PARTY_AUDIO
#define FREEDOM_PARTY_AUDIO 0
#endif
#if FREEDOM_PARTY_AUDIO
#include "freedom_voice_party_audio.h"
#include "freedom_voice_pcm.h"
#include "freedom_voice_packet.h"
#endif

#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

extern int sceUserServiceGetForegroundUser(int32_t *user_id);

static int32_t current_user(void) {
    int32_t user = -1;
    return sceUserServiceGetForegroundUser(&user) == 0 ? user : -1;
}

static int active(FreedomVoicePresence *presence) {
    if (atomic_load(&presence->stop) != 0) return 0;
    /* UserService can briefly fail while ShellUI changes screens. An unknown
     * user is not evidence that another account took over this process. */
    int32_t user = current_user();
    return user < 0 || user == presence->local_user;
}

static void desired_get(FreedomVoicePresence *presence, char out[37]) {
    pthread_mutex_lock(&presence->session_lock);
    memcpy(out, presence->desired_session, 37);
    pthread_mutex_unlock(&presence->session_lock);
}

static void desired_set(FreedomVoicePresence *presence, const char id[37]) {
    pthread_mutex_lock(&presence->session_lock);
    memcpy(presence->desired_session, id, 37);
    pthread_mutex_unlock(&presence->session_lock);
}

#if FREEDOM_PARTY_AUDIO
typedef struct {
    uint8_t bytes[16384];
    size_t head, tail, used;
    unsigned packets, grains, dropped;
} PlaybackQueue;

static uint64_t monotonic_ms(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
    return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}

static void playback_enqueue(PlaybackQueue *queue, const int16_t pcm[320]) {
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

static int playback_submit(FreedomPartyAudio *audio, PlaybackQueue *queue) {
    if (queue->used < 1024) return 0;
    int16_t grain[512];
    uint8_t *out = (uint8_t *)grain;
    for (size_t i = 0; i < sizeof(grain); i++)
        out[i] = queue->bytes[(queue->head + i) % sizeof(queue->bytes)];
    int result = freedom_party_audio_playback(audio, grain);
    if (result != 0) return result;
    queue->head = (queue->head + sizeof(grain)) % sizeof(queue->bytes);
    queue->used -= sizeof(grain);
    queue->grains++;
    return 0;
}
#endif

/* HTTPS can wait many seconds for a response. Keep it away from the socket
 * thread, which must answer the relay's WebSocket ping promptly. */
static void *discovery_thread(void *arg) {
    FreedomVoicePresence *presence = arg;
    atomic_store(&presence->discovery_alive, 1);
    FILE *log = fopen("/data/freedom/voice_presence.log", "a");
    if (log) setvbuf(log, NULL, _IONBF, 0);
    FreedomPushHttp http;
    int http_ready = 0, reported_failure = 0;
    char body[8192];
    while (active(presence)) {
        if (!http_ready) {
            if (freedom_push_http_open_bound(&http, presence->account_id,
                    presence->online_id, presence->native_token) != 0) {
                if (log && !reported_failure) fprintf(log, "HTTP open failed; retrying\n");
                reported_failure = 1;
                goto pause;
            }
            http_ready = 1;
        }
        FreedomPushHttpResult result;
        int fetched = freedom_push_http_get_json(&http,
            "/np/sessionManager/v2/users/me/partySessions", body, sizeof(body), &result);
        char found[37] = {0};
        int selected = fetched == 0 ? freedom_party_list_single(body, result.body_size,
            presence->account_id, found) : -1;
        if (selected >= 0) {
            desired_set(presence, found);
            reported_failure = 0;
        } else if (log && !reported_failure) {
            fprintf(log, "party discovery failed; retaining current session\n");
            reported_failure = 1;
        }
pause:
        for (int i = 0; i < 50 && active(presence); i++) usleep(100000);
    }
    if (http_ready) freedom_push_http_close(&http);
    if (log) fclose(log);
    atomic_store(&presence->discovery_alive, 0);
    return NULL;
}

static void *voice_thread(void *arg) {
    FreedomVoicePresence *presence = arg;
    atomic_store(&presence->voice_alive, 1);
    FILE *log = fopen("/data/freedom/voice_presence.log", "a");
    if (log) setvbuf(log, NULL, _IONBF, 0);
    FILE *audio_log = log ? log : stderr;
    (void)audio_log; /* myPSN2: used only under FREEDOM_PARTY_AUDIO; keep -Werror builds green without it */
    FreedomVoiceWss ws = { .pool = -1, .socket = -1, .ssl = -1, .connection = -1 };
    char current_session[37] = {0};
    uint8_t frame_buffer[8192];
    unsigned retry_ms = 0;
    int reported_connect_failure = 0;
#if FREEDOM_PARTY_AUDIO
    FreedomPartyAudio audio = {0};
    char audio_session[37] = {0};
    FreedomVoiceDownsampler down = {0};
    PlaybackQueue playback = {0};
    unsigned audio_retry_ms = 0;
    int32_t audio_blocked_pid = -1;
    uint64_t audio_disconnected_at_ms = 0;
    unsigned audio_sent = 0, audio_dropped = 0;
#endif
    while (active(presence)) {
#if FREEDOM_PARTY_AUDIO
        int audio_fault = 0;
#endif
        char desired[37];
        desired_get(presence, desired);
#if FREEDOM_PARTY_AUDIO
        if (audio.running && strcmp(desired, audio_session) != 0) {
            int32_t old_pid = audio.daemon_pid;
            if (freedom_party_audio_stop(&audio, audio_log) < 0)
                audio_blocked_pid = old_pid;
            audio_session[0] = 0;
            audio_retry_ms = 5000;
            memset(&playback, 0, sizeof(playback));
            memset(&down, 0, sizeof(down));
            if (log) fprintf(log, "party audio stopped after membership change\n");
        }
#endif
        if (ws.connection >= 0 && strcmp(desired, current_session) != 0) {
#if FREEDOM_PARTY_AUDIO
            memset(&playback, 0, sizeof(playback));
            memset(&down, 0, sizeof(down));
#endif
            freedom_voice_wss_close(&ws);
            current_session[0] = 0;
            retry_ms = 0;
            reported_connect_failure = 0;
            if (log) fprintf(log, "party changed or ended\n");
        }
        if (ws.connection < 0 && desired[0] && retry_ms == 0) {
            int opened = freedom_voice_wss_open(&ws, presence->native_token);
            int joined = opened == 0 ? freedom_voice_wss_join(&ws, desired) : -999;
            int nonblocking = joined == 0 ? freedom_voice_wss_nonblocking(&ws) : -999;
            if (opened == 0 && joined == 0 && nonblocking == 0) {
                memcpy(current_session, desired, sizeof(desired));
                reported_connect_failure = 0;
                if (log) fprintf(log, "party voice connected session=%s\n", desired);
            } else {
                uint32_t tls_error = ws.verify_errors;
                uint32_t io_error = ws.last_io_error;
                freedom_voice_wss_close(&ws);
                retry_ms = 5000;
                if (log && !reported_connect_failure)
                    fprintf(log, "party voice connect failed open=%d stage=%u join=%d nonblock=%d tls=0x%x io=0x%x; retrying\n",
                            opened, ws.open_stage, joined, nonblocking, tls_error, io_error);
                reported_connect_failure = 1;
            }
        }
        if (ws.connection >= 0) {
            FreedomWsFrame frame;
            int polled = freedom_voice_wss_poll(&ws, frame_buffer,
                                                sizeof(frame_buffer), &frame);
            if (polled < 0) {
                freedom_voice_wss_close(&ws);
                current_session[0] = 0;
                retry_ms = 5000;
                if (log) fprintf(log, "party voice disconnected\n");
#if FREEDOM_PARTY_AUDIO
                memset(&playback, 0, sizeof(playback));
                memset(&down, 0, sizeof(down));
#endif
            }
#if FREEDOM_PARTY_AUDIO
            if (polled == 1 && frame.opcode == 2 && audio.running) {
                uint8_t sender[16];
                int16_t incoming[320];
                if (freedom_voice_packet_decode(frame.payload, frame.length,
                        ws.peer_id, sender, incoming) == 0)
                    playback_enqueue(&playback, incoming);
                else {
                    if (log) fprintf(log, "invalid inbound voice frame; reconnecting\n");
                    freedom_voice_wss_close(&ws);
                    current_session[0] = 0;
                    retry_ms = 5000;
                    memset(&playback, 0, sizeof(playback));
                    memset(&down, 0, sizeof(down));
                }
            }
#endif
        }
#if FREEDOM_PARTY_AUDIO
        if (ws.connection >= 0 && !audio.running && audio_retry_ms == 0) {
            int32_t daemon_pid = freedom_party_audio_daemon_pid();
            if (daemon_pid > 0 && daemon_pid != audio_blocked_pid) {
                int started = freedom_party_audio_start(&audio, audio_log);
                if (started != 0) {
                    if (started == -3) audio_blocked_pid = daemon_pid;
                    audio_retry_ms = 5000;
                    if (log) fprintf(log, "party audio install failed=%d pid=%d; retrying when safe\n",
                                     started, daemon_pid);
                } else {
                    audio_blocked_pid = -1;
                    audio_disconnected_at_ms = 0;
                    memcpy(audio_session, desired, sizeof(desired));
                }
            } else audio_retry_ms = 1000;
        }
        if (audio.running) {
            int result = playback_submit(&audio, &playback);
            if (result < 0) audio_fault = 1;
            int16_t grain[256], pcm[320];
            result = freedom_party_audio_capture(&audio, grain);
            if (result < 0) audio_fault = 1;
            else if (result == 1) {
                int complete = freedom_voice_downsample_grain(&down, grain, pcm);
                if (complete < 0) audio_fault = 1;
                else if (complete == 1 && ws.connection >= 0) {
                    int sent = freedom_voice_wss_send_pcm(&ws, pcm);
                    if (sent == 0) audio_sent++;
                    else if (sent == 1) audio_dropped++;
                    else {
                        freedom_voice_wss_close(&ws);
                        current_session[0] = 0;
                        retry_ms = 5000;
                        memset(&playback, 0, sizeof(playback));
                        memset(&down, 0, sizeof(down));
                        if (log) fprintf(log, "party voice send failed; reconnecting\n");
                    }
                }
            }
            if (ws.connection < 0) {
                uint64_t now_ms = monotonic_ms();
                if (audio_disconnected_at_ms == 0) audio_disconnected_at_ms = now_ms;
                if (now_ms && audio_disconnected_at_ms &&
                    now_ms - audio_disconnected_at_ms >= 30000) audio_fault = 1;
            } else audio_disconnected_at_ms = 0;
            if (audio_fault) {
                if (log) fprintf(log, "party audio fault sent=%u dropped=%u received=%u playback_grains=%u playback_dropped=%u\n",
                                 audio_sent, audio_dropped, playback.packets,
                                 playback.grains, playback.dropped);
                int32_t old_pid = audio.daemon_pid;
                if (freedom_party_audio_stop(&audio, audio_log) < 0)
                    audio_blocked_pid = old_pid;
                audio_session[0] = 0;
                audio_disconnected_at_ms = 0;
                audio_retry_ms = 5000;
                memset(&playback, 0, sizeof(playback));
                memset(&down, 0, sizeof(down));
            }
        }
#endif
#if FREEDOM_PARTY_AUDIO
        unsigned sleep_ms = audio.running ? 1 : 20;
#else
        unsigned sleep_ms = 20;
#endif
        retry_ms = retry_ms > sleep_ms ? retry_ms - sleep_ms : 0;
#if FREEDOM_PARTY_AUDIO
        audio_retry_ms = audio_retry_ms > sleep_ms ? audio_retry_ms - sleep_ms : 0;
#endif
        usleep(sleep_ms * 1000);
    }
#if FREEDOM_PARTY_AUDIO
    if (audio.running) (void)freedom_party_audio_stop(&audio, audio_log);
    if (log) fprintf(log, "party audio totals sent=%u dropped=%u received=%u playback_grains=%u playback_dropped=%u\n",
                     audio_sent, audio_dropped, playback.packets,
                     playback.grains, playback.dropped);
#endif
    freedom_voice_wss_close(&ws);
    if (log) { fprintf(log, "voice presence stopped\n"); fclose(log); }
    atomic_store(&presence->voice_alive, 0);
    return NULL;
}

int freedom_voice_presence_start(FreedomVoicePresence *presence,
                                 int32_t local_user, uint64_t account_id,
                                 const char *online_id, const char *native_token) {
    if (!presence || local_user < 0 || !account_id || !online_id || !native_token ||
        strlen(online_id) > 16 || strlen(native_token) != 15) return -1;
    memset(presence, 0, sizeof(*presence));
    presence->local_user = local_user;
    presence->account_id = account_id;
    strcpy(presence->online_id, online_id);
    strcpy(presence->native_token, native_token);
    atomic_init(&presence->stop, 0);
    atomic_init(&presence->voice_alive, 0);
    atomic_init(&presence->discovery_alive, 0);
    if (pthread_mutex_init(&presence->session_lock, NULL) != 0) goto fail;
    pthread_attr_t voice_attr;
    int attr_ready = pthread_attr_init(&voice_attr) == 0;
    if (!attr_ready || pthread_attr_setstacksize(&voice_attr, 1024 * 1024) != 0 ||
        pthread_create(&presence->thread, &voice_attr, voice_thread, presence) != 0) {
        if (attr_ready) pthread_attr_destroy(&voice_attr);
        pthread_mutex_destroy(&presence->session_lock);
        goto fail;
    }
    pthread_attr_destroy(&voice_attr);
    presence->started = 1;
    if (pthread_create(&presence->discovery_thread, NULL, discovery_thread, presence) != 0) {
        atomic_store(&presence->stop, 1);
        pthread_join(presence->thread, NULL);
        pthread_mutex_destroy(&presence->session_lock);
        presence->started = 0;
        goto fail;
    }
    presence->discovery_started = 1;
    return 0;
fail:
    memset(presence->native_token, 0, sizeof(presence->native_token));
    return -1;
}

void freedom_voice_presence_stop(FreedomVoicePresence *presence) {
    if (!presence || !presence->started) return;
    atomic_store(&presence->stop, 1);
    if (presence->discovery_started) pthread_join(presence->discovery_thread, NULL);
    pthread_join(presence->thread, NULL);
    pthread_mutex_destroy(&presence->session_lock);
    presence->started = presence->discovery_started = 0;
    memset(presence->native_token, 0, sizeof(presence->native_token));
}
