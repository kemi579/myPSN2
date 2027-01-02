/* Vendored from PartyLink (https://github.com/PXVLOMUSIC/partylink-ps5),
 * MIT License (see PARTYLINK-LICENSE in this directory), Copyright (c) 2026 PXVLOMUSIC.
 * myPSN2 change: none to the logic; used as the gated FREEDOM_PARTY_AUDIO_CAVE probe.
 */
#include "audio_cave_abi.h"

#include <stddef.h>
#include <stdint.h>

typedef int (*fn_out_init_t)(void);
typedef int (*fn_out_open_t)(int32_t uid, int32_t type, int32_t index,
                             uint32_t len, uint32_t freq, uint32_t param);
typedef int (*fn_out_output_t)(int32_t handle, const void *ptr);
typedef int (*fn_out_setvol_t)(int32_t handle, uint32_t flag, int32_t *vol);
typedef int (*fn_out_close_t)(int32_t handle);

typedef int (*fn_in_init_t)(void);
typedef int (*fn_in_open_t)(int32_t uid, int32_t type, int32_t index,
                            uint32_t len, uint32_t freq, uint32_t param);
typedef int (*fn_in_input_t)(int32_t handle, void *ptr);
typedef int (*fn_in_silent_t)(int32_t handle);
typedef int (*fn_in_close_t)(int32_t handle);

typedef int (*fn_usleep_t)(uint32_t usec);

#define CAVE_GRAIN 256u
#define CAVE_BARRIER() __asm__ volatile("" ::: "memory")

static inline int16_t soft_clip_i16(int32_t x) {
    if (x > 24000) {
        int32_t over = x - 24000;
        x = 24000 + (over * 8767) / (over + 8767);
    } else if (x < -24000) {
        int32_t over = -24000 - x;
        x = -24000 - (over * 8767) / (over + 8767);
    }
    if (x > 32767) return 32767;
    if (x < -32768) return -32768;
    return (int16_t)x;
}

static void emit_chime(audio_cave_ctx_t *ctx, int32_t kind,
                       fn_out_output_t p_out_output, int32_t out_h,
                       fn_in_input_t p_in_input, int32_t in_h, uint32_t in_rate) {
    int16_t stereo[CAVE_GRAIN * 2u];
    int16_t drain_mono[CAVE_GRAIN];
    uint32_t phase = 0;
    /* step = 64 * freq / 48000 en Q16 */
    uint32_t step1 = 57606u, step2 = 86314u; /* kind=1 join: E5 (659Hz) -> B5 (988Hz) */
    uint32_t total_blk = 44u, split_blk = 16u;
    if (kind == 2) {
        /* leave: G5 (784Hz) -> D5 (587Hz) */
        step1 = 68507u; step2 = 51320u; total_blk = 38u; split_blk = 15u;
    } else if (kind == 3) {
        /* msg / friend / req: A5 (880Hz) -> C#6 (1109Hz) */
        step1 = 76895u; step2 = 96879u; total_blk = 30u; split_blk = 12u;
    } else if (kind == 4) {
        /* info: E6 (1319Hz) single short ping */
        step1 = 115212u; step2 = 115212u; total_blk = 18u; split_blk = 18u;
    }

    for (uint32_t blk = 0; blk < total_blk && !ctx->stop_req; ++blk) {
        uint32_t step = (blk < split_blk) ? step1 : step2;
        uint32_t env_amp = (blk < split_blk) ? 2600u : 2800u;
        for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
            uint32_t idx = (phase >> 16) & 63u;
            int32_t s = ((int32_t)ctx->sine_lut[idx] * (int32_t)env_amp) >> 15;
            if (blk == 0u || blk == split_blk) {
                s = (s * (int32_t)i) / (int32_t)CAVE_GRAIN;
            } else if (blk + 1u == total_blk || blk + 1u == split_blk) {
                s = (s * (int32_t)(CAVE_GRAIN - 1u - i)) / (int32_t)CAVE_GRAIN;
            }
            int16_t v = (int16_t)s;
            stereo[2u * i + 0u] = v;
            stereo[2u * i + 1u] = v;
            phase += step;
        }
        (void)p_out_output(out_h, stereo);
        if (in_rate == 48000u && p_in_input) {
            (void)p_in_input(in_h, drain_mono);
        }
    }
}

static void push_mic_ring(audio_cave_ctx_t *ctx, const int16_t *samples,
                          uint32_t count, int32_t muted) {
    uint32_t w = ctx->mic_wpos;
    uint32_t r = ctx->mic_rpos;
    CAVE_BARRIER();
    uint32_t used = w - r;
    uint32_t avail = (used < CAVE_RING_CAP) ? (CAVE_RING_CAP - used) : 0u;
    uint32_t n = (count <= avail) ? count : avail;
    if (n < count) {
        ctx->trims++;
    }
    for (uint32_t i = 0; i < n; ++i) {
        ctx->mic_ring[(w + i) & CAVE_RING_MASK] = muted ? 0 : samples[i];
    }
    CAVE_BARRIER();
    ctx->mic_wpos = w + n;
}

static void play_spk_block(audio_cave_ctx_t *ctx, fn_out_output_t p_out_output,
                           int32_t out_h, int32_t gain_q8, int32_t deafened,
                           int16_t stereo[CAVE_GRAIN * 2u],
                           int32_t *primed, int32_t *last_s) {
    uint32_t r = ctx->spk_rpos;
    uint32_t w = ctx->spk_wpos;
    CAVE_BARRIER();
    uint32_t avail = w - r;
    if (!(*primed) && avail >= 2400u) {
        *primed = 1;
    }
    if (!(*primed) || avail < CAVE_GRAIN) {
        if (*primed) {
            ctx->underruns++;
            *primed = 0;
        }
        int32_t ls = *last_s;
        for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
            ls = (ls * 7) / 8;
            stereo[2u * i + 0u] = (int16_t)ls;
            stereo[2u * i + 1u] = (int16_t)ls;
        }
        *last_s = ls;
    } else {
        if (avail > 9600u) {
            r = w - 3840u;
        }
        int32_t ls = *last_s;
        for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
            int16_t raw = ctx->spk_ring[(r + i) & CAVE_RING_MASK];
            int16_t s = 0;
            if (!deafened) {
                int32_t scaled = ((int32_t)raw * gain_q8) >> 8;
                s = soft_clip_i16(scaled);
            }
            ls = s;
            stereo[2u * i + 0u] = s;
            stereo[2u * i + 1u] = s;
        }
        *last_s = ls;
        CAVE_BARRIER();
        ctx->spk_rpos = r + CAVE_GRAIN;
    }

    int orc = p_out_output(out_h, stereo);
    if (orc < 0) {
        ctx->out_errors++;
        ctx->out_err = orc;
    } else {
        ctx->frames_ok++;
    }
}

__attribute__((section(".text.entry")))
void *audio_cave_entry(void *arg) {
    audio_cave_ctx_t *ctx = (audio_cave_ctx_t *)arg;
    if (!ctx) {
        return NULL;
    }

    fn_out_init_t   p_out_init   = (fn_out_init_t)(uintptr_t)ctx->fn_out_init;
    fn_out_open_t   p_out_open   = (fn_out_open_t)(uintptr_t)ctx->fn_out_open;
    fn_out_output_t p_out_output = (fn_out_output_t)(uintptr_t)ctx->fn_out_output;
    fn_out_setvol_t p_out_setvol = (fn_out_setvol_t)(uintptr_t)ctx->fn_out_setvol;
    fn_out_close_t  p_out_close  = (fn_out_close_t)(uintptr_t)ctx->fn_out_close;

    fn_in_init_t   p_in_init   = (fn_in_init_t)(uintptr_t)ctx->fn_in_init;
    fn_in_open_t   p_in_open   = (fn_in_open_t)(uintptr_t)ctx->fn_in_open;
    fn_in_input_t  p_in_input  = (fn_in_input_t)(uintptr_t)ctx->fn_in_input;
    fn_in_silent_t p_in_silent = (fn_in_silent_t)(uintptr_t)ctx->fn_in_silent;
    fn_in_close_t  p_in_close  = (fn_in_close_t)(uintptr_t)ctx->fn_in_close;

    fn_usleep_t p_usleep = (fn_usleep_t)(uintptr_t)ctx->fn_usleep;

    if (p_out_init) {
        (void)p_out_init();
    }
    if (p_in_init) {
        (void)p_in_init();
    }

    /* 1. Abrir salida VOICE (con fallbacks BGM/MAIN y 0xff) */
    int32_t out_h = -1;
    int32_t out_type = -1;
    int32_t last_out_err = 0;

    int32_t uids[2];
    uids[0] = ctx->user_id;
    uids[1] = 0xff;
    int32_t types[3];
    types[0] = 2; /* VOICE */
    types[1] = 1; /* BGM */
    types[2] = 0; /* MAIN */

    for (int ui = 0; ui < 2 && out_h < 0; ++ui) {
        if (ui == 1 && uids[0] == 0xff) {
            break;
        }
        for (int ti = 0; ti < 3 && out_h < 0; ++ti) {
            int h = p_out_open(uids[ui], types[ti], 0, CAVE_GRAIN, 48000u, 1u);
            if (h >= 0) {
                out_h = h;
                out_type = types[ti];
                if (p_out_setvol) {
                    int32_t vol[8];
                    for (int c = 0; c < 8; ++c) {
                        vol[c] = 0x8000;
                    }
                    (void)p_out_setvol(out_h, 0xffu, vol);
                }
            } else {
                last_out_err = h;
            }
        }
    }

    ctx->out_handle = out_h;
    ctx->out_port_type = out_type;
    ctx->out_err = (out_h >= 0) ? 0 : last_out_err;

    /* 2. Abrir micrófono 48 kHz mono/256 (fallback 16 kHz mono/256) */
    int32_t in_h = -1;
    uint32_t in_rate = 0;
    int32_t last_in_err = 0;
    uint32_t rates[2];
    rates[0] = 48000u;
    rates[1] = 16000u;

    for (int ri = 0; ri < 2 && in_h < 0; ++ri) {
        int h = p_in_open(ctx->user_id, 0 /* VOICE_CHAT */, 0, CAVE_GRAIN, rates[ri], 0u);
        if (h >= 0) {
            in_h = h;
            in_rate = rates[ri];
        } else {
            last_in_err = h;
        }
    }

    ctx->in_handle = in_h;
    ctx->in_rate = in_rate;
    ctx->in_grain = (in_h >= 0) ? CAVE_GRAIN : 0u;
    ctx->in_err = (in_h >= 0) ? 0 : last_in_err;
    if (in_h >= 0 && p_in_silent) {
        ctx->silent_state = p_in_silent(in_h);
    }

    ctx->ready = 1;

    if (out_h < 0 || in_h < 0) {
        if (in_h >= 0) (void)p_in_close(in_h);
        if (out_h >= 0) (void)p_out_close(out_h);
        ctx->in_handle = -1;
        ctx->out_handle = -1;
        ctx->done = 1;
        return NULL;
    }

    if (ctx->chime_enabled) {
        emit_chime(ctx, 1, p_out_output, out_h, p_in_input, in_h, in_rate);
    }

    int16_t mono[CAVE_GRAIN];
    int16_t up[CAVE_GRAIN * 3u];
    int16_t stereo[CAVE_GRAIN * 2u];
    int16_t prev_sample = 0;
    int32_t spk_primed = 0;
    int32_t spk_last = 0;
    uint32_t loop_cnt = 0;

    while (!ctx->stop_req) {
        int32_t preq = ctx->out_port_req;
        if (preq >= 0) {
            ctx->out_port_req = -1;
            if (preq != out_type && (preq == 0 || preq == 1 || preq == 2)) {
                int32_t new_h = -1;
                int32_t last_e = 0;
                for (int ui = 0; ui < 2 && new_h < 0; ++ui) {
                    if (ui == 1 && uids[0] == 0xff) break;
                    int h = p_out_open(uids[ui], preq, 0, CAVE_GRAIN, 48000u, 1u);
                    if (h >= 0) {
                        new_h = h;
                        if (p_out_setvol) {
                            int32_t vol[8];
                            for (int c = 0; c < 8; ++c) vol[c] = 0x8000;
                            (void)p_out_setvol(new_h, 0xffu, vol);
                        }
                    } else {
                        last_e = h;
                    }
                }
                if (new_h >= 0) {
                    if (out_h >= 0) (void)p_out_close(out_h);
                    out_h = new_h;
                    out_type = preq;
                    ctx->out_handle = out_h;
                    ctx->out_port_type = out_type;
                    ctx->out_err = 0;
                } else {
                    ctx->out_err = last_e;
                }
            }
        }
        if (ctx->chime_req) {
            int32_t ckind = ctx->chime_req;
            ctx->chime_req = 0;
            emit_chime(ctx, ckind, p_out_output, out_h, p_in_input, in_h, in_rate);
            continue;
        }

        int32_t mode = ctx->mode;
        int irc = p_in_input(in_h, mono);
        if (irc < 0) {
            ctx->in_errors++;
            ctx->in_err = irc;
            if (p_usleep) {
                (void)p_usleep(20000u);
            }
            continue;
        }

        int32_t peak = 0;
        uint64_t sum_sq = 0;
        for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
            int32_t v = mono[i];
            int32_t a = (v < 0) ? -v : v;
            if (a > peak) {
                peak = a;
            }
            sum_sq += (uint64_t)((int64_t)v * (int64_t)v);
        }
        ctx->mic_peak = peak;
        ctx->mic_sum_sq = sum_sq;
        ctx->mic_sum_n = CAVE_GRAIN;

        if ((loop_cnt % 20u) == 0u && p_in_silent) {
            ctx->silent_state = p_in_silent(in_h);
        }
        loop_cnt++;

        int32_t gain_q8 = ctx->gain_q8;
        int32_t muted = ctx->muted;
        int32_t deafened = ctx->deafened;
        int32_t hw_muted = (ctx->silent_state > 0 && (ctx->silent_state & 5)) ? 1 : 0;

        if (in_rate == 48000u) {
            for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
                ctx->vis_buf[i] = (muted || hw_muted) ? 0 : mono[i];
            }
        } else {
            int32_t prev = prev_sample;
            for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
                int32_t cur = mono[i];
                up[3u * i + 0u] = (int16_t)((2 * prev + cur) / 3);
                up[3u * i + 1u] = (int16_t)((prev + 2 * cur) / 3);
                up[3u * i + 2u] = (int16_t)cur;
                prev = cur;
            }
            prev_sample = (int16_t)prev;
            for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
                ctx->vis_buf[i] = (muted || hw_muted) ? 0 : up[(CAVE_GRAIN * 2u) + i];
            }
        }

        if (mode == AUDIO_MODE_IDLE) {
            spk_primed = 0;
            spk_last = 0;
            continue;
        }

        if (mode == AUDIO_MODE_BRIDGE) {
            if (in_rate == 48000u) {
                push_mic_ring(ctx, mono, CAVE_GRAIN, muted || hw_muted);
                play_spk_block(ctx, p_out_output, out_h, gain_q8, deafened, stereo, &spk_primed, &spk_last);
            } else {
                push_mic_ring(ctx, up, CAVE_GRAIN * 3u, muted || hw_muted);
                for (uint32_t b = 0; b < 3u; ++b) {
                    play_spk_block(ctx, p_out_output, out_h, gain_q8, deafened, stereo, &spk_primed, &spk_last);
                }
            }
            continue;
        }

        /* AUDIO_MODE_LOOPBACK */
        int32_t silence_loop = (muted || deafened) ? 1 : 0;
        if (in_rate == 48000u) {
            for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
                int16_t s = 0;
                if (!silence_loop) {
                    int32_t scaled = ((int32_t)mono[i] * gain_q8) >> 8;
                    s = soft_clip_i16(scaled);
                }
                stereo[2u * i + 0u] = s;
                stereo[2u * i + 1u] = s;
            }
            int orc = p_out_output(out_h, stereo);
            if (orc < 0) {
                ctx->out_errors++;
                ctx->out_err = orc;
            } else {
                ctx->frames_ok++;
            }
        } else {
            for (uint32_t b = 0; b < 3u; ++b) {
                uint32_t base = b * CAVE_GRAIN;
                for (uint32_t i = 0; i < CAVE_GRAIN; ++i) {
                    int16_t s = 0;
                    if (!silence_loop) {
                        int32_t scaled = ((int32_t)up[base + i] * gain_q8) >> 8;
                        s = soft_clip_i16(scaled);
                    }
                    stereo[2u * i + 0u] = s;
                    stereo[2u * i + 1u] = s;
                }
                int orc = p_out_output(out_h, stereo);
                if (orc < 0) {
                    ctx->out_errors++;
                    ctx->out_err = orc;
                } else {
                    ctx->frames_ok++;
                }
            }
        }
    }

    (void)p_in_close(in_h);
    (void)p_out_close(out_h);
    ctx->in_handle = -1;
    ctx->out_handle = -1;
    ctx->done = 1;
    return NULL;
}
