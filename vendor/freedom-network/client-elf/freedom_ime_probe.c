/* Experimental Freedom native text-entry probe. Collects and discards text.
 * No account request, credential storage, or system-app patch is performed. */
#include <ps5/kernel.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

typedef struct {
    int32_t user_id;
    int32_t type;
    uint64_t supported_languages;
    int32_t enter_label;
    int32_t input_method;
    void *filter;
    uint32_t option;
    uint32_t max_text_length;
    uint16_t *input_text_buffer;
    float pos_x, pos_y;
    int32_t horizontal_alignment, vertical_alignment;
    const uint16_t *placeholder, *title;
    uint8_t reserved[16];
} ImeParam;
typedef struct { int32_t end_status; uint8_t reserved[12]; } ImeResult;
_Static_assert(sizeof(ImeParam) == 96, "IME parameter layout");
_Static_assert(offsetof(ImeParam, input_text_buffer) == 40, "IME buffer offset");
_Static_assert(offsetof(ImeParam, title) == 72, "IME title offset");
_Static_assert(sizeof(ImeResult) == 16, "IME result layout");

extern int sceUserServiceInitialize(void *);
extern int sceUserServiceGetForegroundUser(int32_t *);
extern int sceUserServiceGetInitialUser(int32_t *);
extern int sceImeDialogInit(const ImeParam *, void *);
extern int sceImeDialogGetStatus(void);
extern int sceImeDialogGetResult(ImeResult *);
extern int sceImeDialogTerm(void);

static void wipe(void *ptr, size_t size) {
    volatile unsigned char *p = ptr;
    while (size--) *p++ = 0;
}
static void report(const char *message) {
    (void)write(STDOUT_FILENO, message, strlen(message));
}
static void log_stage(const char *stage, int rc) {
    FILE *log = fopen("/data/freedom/ime_probe.log", "a");
    if (!log) return;
    fprintf(log, "%s rc=0x%08x\n", stage, (unsigned)rc);
    fclose(log);
}

int main(void) {
    if (((kernel_get_fw_version() >> 16) & 0xffffU) != 0x1360U) return 1;
    log_stage("started", 0);
    int rc = sceUserServiceInitialize(NULL);
    log_stage("user_init", rc);
    if (rc != 0 && (uint32_t)rc != 0x80960003U) return 2;
    int32_t user_id = -1;
    rc = sceUserServiceGetForegroundUser(&user_id);
    log_stage("foreground_call", rc);
    log_stage("foreground_id", user_id);
    if (rc != 0 || user_id < 0) {
        user_id = -1;
        rc = sceUserServiceGetInitialUser(&user_id);
        log_stage("initial_call", rc);
        log_stage("initial_id", user_id);
        /* Diagnostic: check whether IME accepts the unset-user sentinel on
         * Add User. This probe never collects or sends credentials. */
        if (rc != 0 || user_id < 0) user_id = -1;
    }
    uint16_t input[33] = {0};
    static const uint16_t title[] = {'F','r','e','e','d','o','m',' ','t','e','x','t',' ','t','e','s','t',0};
    ImeParam param = {0};
    param.user_id = user_id;
    param.max_text_length = 32;
    param.input_text_buffer = input;
    param.title = title;
    rc = sceImeDialogInit(&param, NULL);
    log_stage("ime_init", rc);
    if (rc != 0) { wipe(input, sizeof(input)); return 4; }
    int status = 0;
    for (int attempt = 0; attempt < 3000; ++attempt) {
        status = sceImeDialogGetStatus();
        if (status == 2 || status < 0) break;
        usleep(20000);
    }
    ImeResult result = {0};
    int result_rc = status == 2 ? sceImeDialogGetResult(&result) : -1;
    int term_rc = sceImeDialogTerm();
    log_stage("ime_status", status);
    log_stage("ime_result", result_rc);
    log_stage("ime_term", term_rc);
    wipe(input, sizeof(input));
    if (status != 2 || result_rc != 0 || term_rc != 0) return 5;
    report(result.end_status == 0 ? "Freedom text entry accepted\n" :
           "Freedom text entry canceled\n");
    return 0;
}
