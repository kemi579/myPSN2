/* Vendored from PartyLink (https://github.com/PXVLOMUSIC/partylink-ps5),
 * MIT License (see PARTYLINK-LICENSE in this directory), Copyright (c) 2026 PXVLOMUSIC.
 * myPSN2 change: none to the logic; used as the gated FREEDOM_PARTY_AUDIO_CAVE probe.
 */
#ifndef PSN_AUDIO_CAVE_ABI_H
#define PSN_AUDIO_CAVE_ABI_H

#include <stdint.h>

#define AUDIO_MODE_IDLE     0
#define AUDIO_MODE_LOOPBACK 1
#define AUDIO_MODE_BRIDGE   2

#define CAVE_RING_CAP 16384u
#define CAVE_RING_MASK (CAVE_RING_CAP - 1u)

typedef struct {
    /* Punteros de función resueltos en el proceso anfitrión (ScePartyDaemon) */
    uint64_t fn_out_init;
    uint64_t fn_out_open;
    uint64_t fn_out_output;
    uint64_t fn_out_setvol;
    uint64_t fn_out_close;

    uint64_t fn_in_init;
    uint64_t fn_in_open;
    uint64_t fn_in_input;
    uint64_t fn_in_silent;
    uint64_t fn_in_close;

    uint64_t fn_usleep;

    /* Configuración y control vivo */
    int32_t user_id;
    volatile int32_t mode;          /* AUDIO_MODE_IDLE / LOOPBACK / BRIDGE */
    volatile int32_t gain_q8;       /* 256 = 1.0x (100%) */
    volatile int32_t muted;         /* 1 = silenciar micro saliente */
    volatile int32_t deafened;      /* 1 = silenciar audio entrante */
    volatile int32_t chime_req;     /* 1 = emitir chime bajo demanda */
    int32_t chime_enabled;          /* 1 = emitir chime al arrancar */
    volatile int32_t out_port_req;  /* -1 = sin cambio, 2=VOICE, 1=BGM, 0=MAIN, 3=PADSPK */

    /* Control de ciclo de vida */
    volatile int32_t stop_req;
    volatile int32_t ready;
    volatile int32_t done;
    int32_t reserved1;

    /* Telemetría viva */
    int32_t out_handle;
    int32_t out_port_type; /* 2=VOICE, 1=BGM, 0=MAIN, -1=cerrado */
    int32_t out_err;
    int32_t in_handle;
    uint32_t in_rate;      /* 48000 o 16000 */
    uint32_t in_grain;     /* 256 */
    int32_t in_err;
    int32_t silent_state;
    int32_t mic_peak;
    uint32_t mic_sum_n;
    uint64_t mic_sum_sq;
    uint64_t frames_ok;
    uint64_t in_errors;
    uint64_t out_errors;
    uint64_t underruns;
    uint64_t trims;

    /* Tabla seno Q15 de 64 muestras precargada por el host */
    int16_t sine_lut[64];

    /* Ultima ventana PCM 48 kHz mono para espectro de micro en tiempo real */
    int16_t vis_buf[256];

    /* Anillos SPSC (48 kHz mono int16_t) para AUDIO_MODE_BRIDGE */
    volatile uint32_t mic_wpos; /* Escrito por cave, leido por host */
    volatile uint32_t mic_rpos; /* Escrito por host, leido por cave */
    int16_t mic_ring[CAVE_RING_CAP];

    volatile uint32_t spk_wpos; /* Escrito por host, leido por cave */
    volatile uint32_t spk_rpos; /* Escrito por cave, leido por host */
    int16_t spk_ring[CAVE_RING_CAP];
} audio_cave_ctx_t;

#endif /* PSN_AUDIO_CAVE_ABI_H */
