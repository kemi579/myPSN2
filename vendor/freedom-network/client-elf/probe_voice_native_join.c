/* Controlled lifecycle test only: joining then closing schedules a server-side
 * departure. Do not run this against a person's active party. */
#define FREEDOM_NATIVE_PARTY_PROBE 1
#define FREEDOM_NATIVE_JOIN_PROBE 1
#include "probe_voice_tls_socket.c"
