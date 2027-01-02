/*
 * myPSN2 probe: PartyLink audio cave behind the FreedomPartyAudio seam.
 *
 * The cave (party_cave/audio_cave.c, MIT, PartyLink by PXVLOMUSIC) is
 * injected into ScePartyDaemon with the ported ptrace layer
 * (party_cave/ps5_pt.c) and runs in AUDIO_MODE_BRIDGE: 48 kHz mono grains
 * flow through SPSC rings inside a remote audio_cave_ctx_t. This glue only
 * translates between those rings and the presence thread's grain contract
 * (256-sample mono capture grains / 256-stereo-frame playback grains), so
 * freedom_voice_presence.c does not change.
 *
 * Fail-closed rules (no dumps, no offsets):
 *  - every function pointer is resolved by name in the target process;
 *  - if the remote thread cannot be stopped cleanly, its mappings are NOT
 *    released and stop() keeps `running` set so the caller retries cleanup
 *    instead of starting a second cave in the same daemon;
 *  - if ScePartyDaemon was replaced, the old mappings died with it and the
 *    state is cleared.
 *
 * Built only with FREEDOM_PARTY_AUDIO=1 + FREEDOM_PARTY_AUDIO_CAVE=1
 * (see build_community.sh). This path is unverified on hardware: the first
 * test is judged by the log lines below and the presence log, not by dumps.
 */
#include "freedom_voice_party_audio.h"
#include "party_cave/audio_cave_abi.h"
#include "party_cave/audio_cave_bin.h"
#include "party_cave/ps5_pt.h"

#include <ps5/kernel.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

#ifndef PAGE_SIZE
#define PAGE_SIZE 4096u
#endif

#define PARTY_DAEMON_NAME "ScePartyDaemon"
#define CAVE_GRAIN_SAMPLES 256u

extern int sceUserServiceInitialize(void *settings);
extern int sceUserServiceGetLoginUserIdList(int32_t ids[4]);
extern int sceUserServiceGetInitialUser(int32_t *user_id);
extern int sceUserServiceGetForegroundUser(int32_t *user_id);

/* Q15 sine table (64 samples), same shape the cave's chime expects. */
static const int16_t k_sine_lut[64] = {
    0,3212,6393,9512,12539,15446,18204,20787,
    23170,25329,27245,28898,30273,31356,32137,32609,
    32767,32609,32137,31356,30273,28898,27245,25329,
    23170,20787,18204,15446,12539,9512,6393,3212,
    0,-3212,-6393,-9512,-12539,-15446,-18204,-20787,
    -23170,-25329,-27245,-28898,-30273,-31356,-32137,-32609,
    -32767,-32609,-32137,-31356,-30273,-28898,-27245,-25329,
    -23170,-20787,-18204,-15446,-12539,-9512,-6393,-3212,
};

static int32_t resolve_user_id(void) {
    int32_t ids[4] = { -1, -1, -1, -1 };
    if (sceUserServiceGetLoginUserIdList(ids) == 0) {
        for (int i = 0; i < 4; ++i) {
            if (ids[i] != -1 && ids[i] != 0) {
                return ids[i];
            }
        }
    }
    int32_t uid = 0xff;
    if (sceUserServiceGetInitialUser(&uid) == 0 && uid != -1) return uid;
    if (sceUserServiceGetForegroundUser(&uid) == 0 && uid != -1) return uid;
    return 0xff;
}

static int ctx_read_u32(FreedomPartyAudio *audio, size_t offset, uint32_t *out) {
    return kernel_proc_copyout(audio->daemon_pid,
                               (intptr_t)(audio->cave_ctx + (uint64_t)offset),
                               out, sizeof(*out)) == 0 ? 0 : -1;
}

static int ctx_read_i32(FreedomPartyAudio *audio, size_t offset, int32_t *out) {
    return kernel_proc_copyout(audio->daemon_pid,
                               (intptr_t)(audio->cave_ctx + (uint64_t)offset),
                               out, sizeof(*out)) == 0 ? 0 : -1;
}

static int ctx_read_u64(FreedomPartyAudio *audio, size_t offset, uint64_t *out) {
    return kernel_proc_copyout(audio->daemon_pid,
                               (intptr_t)(audio->cave_ctx + (uint64_t)offset),
                               out, sizeof(*out)) == 0 ? 0 : -1;
}

static int ctx_write_i32(FreedomPartyAudio *audio, size_t offset, int32_t value) {
    return kernel_proc_copyin(audio->daemon_pid, &value,
                              (intptr_t)(audio->cave_ctx + (uint64_t)offset),
                              sizeof(value)) == 0 ? 0 : -1;
}

static int ctx_write_u32(FreedomPartyAudio *audio, size_t offset, uint32_t value) {
    return kernel_proc_copyin(audio->daemon_pid, &value,
                              (intptr_t)(audio->cave_ctx + (uint64_t)offset),
                              sizeof(value)) == 0 ? 0 : -1;
}

/* Unmap whatever was allocated, while attached. Returns 0 when clean. */
static int release_remote(FreedomPartyAudio *audio) {
    int rc = 0;
    if (audio->cave_ctx && audio->cave_ctx_len &&
        ps5_pt_munmap(audio->daemon_pid, (intptr_t)audio->cave_ctx,
                      (size_t)audio->cave_ctx_len) != 0) {
        rc = -1;
    }
    if (audio->cave_code && audio->cave_code_len &&
        ps5_pt_munmap(audio->daemon_pid, (intptr_t)audio->cave_code,
                      (size_t)audio->cave_code_len) != 0) {
        rc = -1;
    }
    if (audio->cave_trap && audio->cave_trap_len &&
        ps5_pt_munmap(audio->daemon_pid, (intptr_t)audio->cave_trap,
                      (size_t)audio->cave_trap_len) != 0) {
        rc = -1;
    }
    return rc;
}

int freedom_party_audio_start(FreedomPartyAudio *audio, FILE *log) {
    if (!audio || !log || audio->running) return -1;
    memset(audio, 0, sizeof(*audio));

    pid_t pid = ps5_pt_find_pid(PARTY_DAEMON_NAME);
    if (pid <= 0) {
        fprintf(log, "party cave: ScePartyDaemon not found\n");
        return -1;
    }
    audio->daemon_pid = (int32_t)pid;

    uint32_t h_kern = 0x2001u;
    uint32_t h_out = 0, h_in = 0;
    if (kernel_dynlib_handle(pid, "libkernel_sys.sprx", &h_kern) != 0 ||
        kernel_dynlib_handle(pid, "libSceAudioOut.sprx", &h_out) != 0 ||
        kernel_dynlib_handle(pid, "libSceAudioIn.sprx", &h_in) != 0) {
        fprintf(log, "party cave: missing audio modules in pid=%d\n", (int)pid);
        return -1;
    }

    intptr_t fn_pthread_create = kernel_dynlib_dlsym(pid, h_kern, "pthread_create");
    intptr_t fn_usleep = kernel_dynlib_dlsym(pid, h_kern, "usleep");

    audio_cave_ctx_t ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.fn_out_init   = (uint64_t)kernel_dynlib_dlsym(pid, h_out, "sceAudioOutInit");
    ctx.fn_out_open   = (uint64_t)kernel_dynlib_dlsym(pid, h_out, "sceAudioOutOpen");
    ctx.fn_out_output = (uint64_t)kernel_dynlib_dlsym(pid, h_out, "sceAudioOutOutput");
    ctx.fn_out_setvol = (uint64_t)kernel_dynlib_dlsym(pid, h_out, "sceAudioOutSetVolume");
    ctx.fn_out_close  = (uint64_t)kernel_dynlib_dlsym(pid, h_out, "sceAudioOutClose");
    ctx.fn_in_init    = (uint64_t)kernel_dynlib_dlsym(pid, h_in, "sceAudioInInit");
    ctx.fn_in_open    = (uint64_t)kernel_dynlib_dlsym(pid, h_in, "sceAudioInOpen");
    ctx.fn_in_input   = (uint64_t)kernel_dynlib_dlsym(pid, h_in, "sceAudioInInput");
    ctx.fn_in_silent  = (uint64_t)kernel_dynlib_dlsym(pid, h_in, "sceAudioInGetSilentState");
    ctx.fn_in_close   = (uint64_t)kernel_dynlib_dlsym(pid, h_in, "sceAudioInClose");
    ctx.fn_usleep     = (uint64_t)fn_usleep;

    if (!fn_pthread_create || !ctx.fn_out_open || !ctx.fn_out_output ||
        !ctx.fn_out_close || !ctx.fn_in_open || !ctx.fn_in_input ||
        !ctx.fn_in_close) {
        fprintf(log, "party cave: incomplete symbols in pid=%d\n", (int)pid);
        return -1;
    }

    (void)sceUserServiceInitialize(NULL);
    ctx.user_id = resolve_user_id();
    ctx.mode = AUDIO_MODE_BRIDGE;
    ctx.gain_q8 = 256; /* 1.0x */
    ctx.muted = 0;
    ctx.deafened = 0;
    ctx.chime_enabled = 1; /* audible join cue: the cheapest hardware signal */
    ctx.out_port_req = -1;
    ctx.out_handle = -1;
    ctx.out_port_type = -1;
    ctx.in_handle = -1;
    memcpy(ctx.sine_lut, k_sine_lut, sizeof(ctx.sine_lut));

    if (ps5_pt_attach(pid) != 0) {
        fprintf(log, "party cave: ptrace attach failed pid=%d\n", (int)pid);
        return -1;
    }

    uint8_t trap_byte = 0xCC;
    size_t trap_len = 0, code_len = 0;
    intptr_t trap_addr = ps5_pt_alloc_code(pid, &trap_byte, 1u, &trap_len);
    intptr_t code_addr = ps5_pt_alloc_code(pid, g_audio_cave_bin,
                                           sizeof(g_audio_cave_bin), &code_len);
    size_t ctx_map_len = ((sizeof(ctx) + 64u) + PAGE_SIZE - 1u) &
                         ~(size_t)(PAGE_SIZE - 1u);
    intptr_t ctx_addr = ps5_pt_mmap(pid, 0, ctx_map_len, PROT_READ | PROT_WRITE,
                                    MAP_PRIVATE | MAP_ANON, -1, 0);

    audio->cave_trap = (uint64_t)trap_addr;
    audio->cave_trap_len = (uint64_t)trap_len;
    audio->cave_code = (uint64_t)code_addr;
    audio->cave_code_len = (uint64_t)code_len;
    audio->cave_ctx = (ctx_addr > 0) ? (uint64_t)ctx_addr : 0;
    audio->cave_ctx_len = (uint64_t)ctx_map_len;

    if (!trap_addr || !code_addr || ctx_addr == -1 || ctx_addr == 0) {
        fprintf(log, "party cave: remote mapping failed pid=%d\n", (int)pid);
        (void)release_remote(audio);
        (void)ps5_pt_detach(pid, 0);
        return -1;
    }

    if (ps5_pt_copyin(pid, &ctx, ctx_addr, sizeof(ctx)) != 0) {
        fprintf(log, "party cave: copyin(ctx) failed pid=%d\n", (int)pid);
        (void)release_remote(audio);
        (void)ps5_pt_detach(pid, 0);
        return -1;
    }

    /* pthread_t slot lives in the slack right after ctx in the same page. */
    intptr_t tid_addr = ctx_addr + (intptr_t)sizeof(ctx);
    int64_t rax = -1;
    int call_rc = ps5_pt_call_trap(pid, trap_addr, fn_pthread_create,
                                   (uint64_t)tid_addr, 0ULL,
                                   (uint64_t)code_addr, (uint64_t)ctx_addr,
                                   0ULL, 0ULL, &rax);
    (void)ps5_pt_detach(pid, 0);

    if (call_rc != 0 || rax != 0) {
        fprintf(log, "party cave: remote pthread_create failed call=%d rax=%lld pid=%d\n",
                call_rc, (long long)rax, (int)pid);
        if (call_rc != 0) {
            /* The trap never returned cleanly: a thread may exist. Keep the
             * mappings, block this pid in the caller, never unmap blindly. */
            audio->running = 1;
            return -3;
        }
        if (ps5_pt_attach(pid) == 0) {
            (void)release_remote(audio);
            (void)ps5_pt_detach(pid, 0);
        }
        return -1;
    }

    audio->running = 1;
    audio->map = audio->cave_ctx;

    int ready = 0;
    for (int i = 0; i < 40; ++i) {
        int32_t value = 0;
        if (ctx_read_i32(audio, offsetof(audio_cave_ctx_t, ready), &value) == 0 &&
            value != 0) {
            ready = 1;
            break;
        }
        usleep(50000u);
    }

    int32_t out_handle = -1, in_handle = -1, out_type = -1, out_err = 0, in_err = 0;
    uint32_t in_rate = 0;
    (void)ctx_read_i32(audio, offsetof(audio_cave_ctx_t, out_handle), &out_handle);
    (void)ctx_read_i32(audio, offsetof(audio_cave_ctx_t, in_handle), &in_handle);
    (void)ctx_read_i32(audio, offsetof(audio_cave_ctx_t, out_port_type), &out_type);
    (void)ctx_read_i32(audio, offsetof(audio_cave_ctx_t, out_err), &out_err);
    (void)ctx_read_i32(audio, offsetof(audio_cave_ctx_t, in_err), &in_err);
    (void)ctx_read_u32(audio, offsetof(audio_cave_ctx_t, in_rate), &in_rate);
    fprintf(log, "party cave: ready=%d uid=0x%x out(h=%d type=%d err=0x%x) "
                 "in(h=%d rate=%u err=0x%x) pid=%d\n",
            ready, (unsigned)ctx.user_id, out_handle, out_type, (unsigned)out_err,
            in_handle, in_rate, (unsigned)in_err, (int)pid);

    if (!ready || out_handle < 0 || in_handle < 0) {
        (void)freedom_party_audio_stop(audio, log);
        return -1;
    }
    return 0;
}

int freedom_party_audio_capture(FreedomPartyAudio *audio, int16_t grain[256]) {
    if (!audio || !audio->running || !grain) return -1;
    if ((audio->grains % 200u) == 0u) {
        int32_t current_pid = ps5_pt_find_pid(PARTY_DAEMON_NAME);
        if (current_pid > 0 && current_pid != audio->daemon_pid) return -1;
    }

    uint32_t wpos = 0;
    if (ctx_read_u32(audio, offsetof(audio_cave_ctx_t, mic_wpos), &wpos) != 0) {
        return -1;
    }
    uint32_t rpos = audio->mic_rpos;
    if (wpos - rpos < CAVE_GRAIN_SAMPLES) return 0;

    uint32_t offset = rpos & CAVE_RING_MASK;
    size_t first = CAVE_GRAIN_SAMPLES;
    if (offset + first > CAVE_RING_CAP) first = CAVE_RING_CAP - offset;
    intptr_t ring = (intptr_t)(audio->cave_ctx +
                               (uint64_t)offsetof(audio_cave_ctx_t, mic_ring));
    if (kernel_proc_copyout(audio->daemon_pid, ring + (intptr_t)(offset * 2u),
                            grain, first * sizeof(int16_t)) != 0) {
        return -1;
    }
    if (first < CAVE_GRAIN_SAMPLES &&
        kernel_proc_copyout(audio->daemon_pid, ring,
                            grain + first,
                            (CAVE_GRAIN_SAMPLES - first) * sizeof(int16_t)) != 0) {
        return -1;
    }

    uint32_t new_rpos = rpos + CAVE_GRAIN_SAMPLES;
    if (ctx_write_u32(audio, offsetof(audio_cave_ctx_t, mic_rpos), new_rpos) != 0) {
        return -1;
    }
    audio->mic_rpos = new_rpos;
    audio->grains++;
    return 1;
}

int freedom_party_audio_playback(FreedomPartyAudio *audio,
                                 const int16_t stereo_grain[512]) {
    if (!audio || !audio->running || !stereo_grain) return -1;

    uint32_t rpos = 0;
    if (ctx_read_u32(audio, offsetof(audio_cave_ctx_t, spk_rpos), &rpos) != 0) {
        return -1;
    }
    uint32_t used = audio->spk_wpos - rpos;
    if (used > CAVE_RING_CAP) return -1;
    if (CAVE_RING_CAP - used < CAVE_GRAIN_SAMPLES) return 1; /* ring full: busy */

    int16_t mono[CAVE_GRAIN_SAMPLES];
    for (size_t i = 0; i < CAVE_GRAIN_SAMPLES; ++i) {
        int32_t mixed = (int32_t)stereo_grain[i * 2u] + (int32_t)stereo_grain[i * 2u + 1u];
        mono[i] = (int16_t)(mixed / 2);
    }

    uint32_t offset = audio->spk_wpos & CAVE_RING_MASK;
    size_t first = CAVE_GRAIN_SAMPLES;
    if (offset + first > CAVE_RING_CAP) first = CAVE_RING_CAP - offset;
    intptr_t ring = (intptr_t)(audio->cave_ctx +
                               (uint64_t)offsetof(audio_cave_ctx_t, spk_ring));
    if (kernel_proc_copyin(audio->daemon_pid, mono,
                           ring + (intptr_t)(offset * 2u),
                           first * sizeof(int16_t)) != 0) {
        return -1;
    }
    if (first < CAVE_GRAIN_SAMPLES &&
        kernel_proc_copyin(audio->daemon_pid, mono + first, ring,
                           (CAVE_GRAIN_SAMPLES - first) * sizeof(int16_t)) != 0) {
        return -1;
    }

    uint32_t new_wpos = audio->spk_wpos + CAVE_GRAIN_SAMPLES;
    if (ctx_write_u32(audio, offsetof(audio_cave_ctx_t, spk_wpos), new_wpos) != 0) {
        return -1;
    }
    audio->spk_wpos = new_wpos;
    return 0;
}

int freedom_party_audio_daemon_pid(void) {
    return ps5_pt_find_pid(PARTY_DAEMON_NAME);
}

int freedom_party_audio_stop(FreedomPartyAudio *audio, FILE *log) {
    if (!audio || !log || !audio->running) return -1;

    int32_t current_pid = ps5_pt_find_pid(PARTY_DAEMON_NAME);
    if (current_pid < 0) {
        fprintf(log, "party cave: daemon identity unavailable before stop\n");
        return -1; /* keep state: caller retries cleanup */
    }
    if (current_pid != audio->daemon_pid) {
        fprintf(log, "party cave: daemon changed before stop; old mappings gone\n");
        memset(audio, 0, sizeof(*audio));
        return 1;
    }

    uint64_t frames_ok = 0, in_errors = 0, out_errors = 0, underruns = 0, trims = 0;
    int32_t done = 0;
    (void)ctx_read_u64(audio, offsetof(audio_cave_ctx_t, frames_ok), &frames_ok);
    (void)ctx_read_u64(audio, offsetof(audio_cave_ctx_t, in_errors), &in_errors);
    (void)ctx_read_u64(audio, offsetof(audio_cave_ctx_t, out_errors), &out_errors);
    (void)ctx_read_u64(audio, offsetof(audio_cave_ctx_t, underruns), &underruns);
    (void)ctx_read_u64(audio, offsetof(audio_cave_ctx_t, trims), &trims);

    if (ctx_write_i32(audio, offsetof(audio_cave_ctx_t, stop_req), 1) != 0) {
        fprintf(log, "party cave: stop request write failed\n");
        return -1;
    }
    for (int i = 0; i < 40 && done != 1; ++i) {
        if (ctx_read_i32(audio, offsetof(audio_cave_ctx_t, done), &done) != 0) {
            fprintf(log, "party cave: done poll failed\n");
            return -1;
        }
        if (done != 1) usleep(50000u);
    }
    if (done != 1) {
        /* Thread may still be inside the cave: never unmap under it. State
         * stays set so the caller retries stop instead of double-starting. */
        fprintf(log, "party cave: stop timed out (done=%d); mappings retained\n", done);
        return -1;
    }

    usleep(100000u);
    int released = -1;
    if (ps5_pt_attach(audio->daemon_pid) == 0) {
        released = release_remote(audio);
        (void)ps5_pt_detach(audio->daemon_pid, 0);
    }
    fprintf(log, "party cave: stopped frames=%llu in_err=%llu out_err=%llu "
                 "underruns=%llu trims=%llu grains=%u released=%d\n",
            (unsigned long long)frames_ok, (unsigned long long)in_errors,
            (unsigned long long)out_errors, (unsigned long long)underruns,
            (unsigned long long)trims, audio->grains, released == 0);
    if (released != 0) {
        return -1; /* cave is done but unmap failed: keep state, retry later */
    }
    memset(audio, 0, sizeof(*audio));
    return 0;
}
