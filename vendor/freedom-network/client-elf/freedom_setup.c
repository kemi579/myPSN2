/* First-run Freedom phone linking. No credentials or account tokens are logged.
 * The console displays a short code; the phone approves it at /link. */
#include <ps5/kernel.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "push_relay_http.h"
#include "freedom_local_user.h"
#include "freedom_fw.h" /* myPSN2: shared firmware gate (MYPSN2-PATCHES.md) */

#ifndef FREEDOM_NOTIFICATION_DEFINED
#define FREEDOM_NOTIFICATION_DEFINED
typedef struct {
    int32_t type, req_id, priority, msg_id, target_id, user_id, unk1, unk2;
    int32_t app_id, error_num, unk3;
    uint8_t use_icon_image_uri;
    char message[1024];
    char icon_uri[1024];
    uint8_t unk4[1024];
} SceNotificationRequest;
extern int sceKernelSendNotificationRequest(int, SceNotificationRequest *, size_t, int);
#endif

static void notify(const char *message) {
    SceNotificationRequest req;
    memset(&req, 0, sizeof(req));
    req.target_id = -1;
    snprintf(req.message, sizeof(req.message), "%s", message);
    sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
}

static void wipe(void *pointer, size_t size) {
    volatile unsigned char *p = pointer;
    while (size--) *p++ = 0;
}

/* Extract only the unescaped JSON strings emitted by device.mjs. */
static int json_string(const char *json, const char *key, char *out, size_t cap) {
    char needle[64];
    if (snprintf(needle, sizeof(needle), "\"%s\":\"", key) >= (int)sizeof(needle)) return -1;
    const char *p = strstr(json, needle);
    if (!p) return -1;
    p += strlen(needle);
    size_t n = 0;
    while (p[n] && p[n] != '"') {
        if (p[n] == '\\' || (unsigned char)p[n] < 0x20 || n + 1 >= cap) return -1;
        ++n;
    }
    if (p[n] != '"' || n == 0) return -1;
    memcpy(out, p, n);
    out[n] = 0;
    return 0;
}

static int save_secret(const char *path, const char *value, size_t size) {
    char temporary[128];
    uint32_t suffix = (uint32_t)getpid();
    if (snprintf(temporary, sizeof(temporary), "%s.%08x.tmp", path, suffix) >= (int)sizeof(temporary)) return -1;
    int fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return -1;
    size_t done = 0;
    while (done < size) {
        ssize_t n = write(fd, value + done, size - done);
        if (n <= 0) { close(fd); unlink(temporary); return -1; }
        done += (size_t)n;
    }
    if (close(fd) != 0 || rename(temporary, path) != 0) {
        unlink(temporary);
        return -1;
    }
    return 0;
}

int main(void) {
    if (!freedom_fw_supported((kernel_get_fw_version() >> 16) & 0xffffU)) {
        notify(FREEDOM_FW_REQUIRED_TEXT);
        return 1;
    }
    mkdir("/data/freedom", 0700);
    const int32_t local_user = freedom_current_local_user();
    char user_dir[80], session_path[112], account_path[112];
    if (freedom_user_dir(local_user, user_dir, sizeof(user_dir)) != 0) {
        notify("Freedom: sign in to a local PS5 user first.");
        return 1;
    }
    mkdir("/data/freedom/users", 0700);
    mkdir(user_dir, 0700);
    snprintf(session_path, sizeof(session_path), "%s/session.cfg", user_dir);
    snprintf(account_path, sizeof(account_path), "%s/account.cfg", user_dir);
    if (access(account_path, F_OK) == 0) {
        notify("Freedom is already linked. Run Freedom to continue.");
        return 0;
    }

    FreedomPushHttp client;
    FreedomPushHttpResult result;
    char response[4096];
    char code[16] = {0}, device_token[64] = {0};
    char web_token[256] = {0}, np_token[16] = {0};
    char account_id[24] = {0}, online_id[24] = {0};
    int rc = freedom_setup_http_open(&client);
    if (rc != 0) {
        notify("Freedom setup could not start HTTPS. Check Internet and retry.");
        return 1;
    }
    rc = freedom_setup_http_post_json(&client, "/freedom/api/device/start-code", "{}", 2,
                                      response, sizeof(response), &result);
    if (rc != 0 || result.http_status != 200 ||
        json_string(response, "code", code, sizeof(code)) != 0 ||
        json_string(response, "deviceToken", device_token, sizeof(device_token)) != 0 ||
        strlen(code) != 9 || code[4] != '-') {
        notify("Freedom setup could not reach the server. Retry shortly.");
        freedom_push_http_close(&client);
        return 1;
    }
    wipe(response, sizeof(response));
    char message[256];
    snprintf(message, sizeof(message),
             "Freedom: on your phone open server.example.invalid/link and enter %s", code);
    notify(message);

    char post[128];
    snprintf(post, sizeof(post), "{\"deviceToken\":\"%s\"}", device_token);
    for (int attempt = 0; attempt < 150; ++attempt) {
        rc = freedom_setup_http_post_json(&client, "/freedom/api/device/poll", post, strlen(post),
                                          response, sizeof(response), &result);
        if (rc == 0 && result.http_status == 200) break;
        if (rc != 0 || result.http_status != 202) {
            notify("Freedom linking failed or expired. Run setup again.");
            freedom_push_http_close(&client);
            return 1;
        }
        wipe(response, sizeof(response));
        sleep(2);
    }
    int ok = rc == 0 && result.http_status == 200 &&
        json_string(response, "token", web_token, sizeof(web_token)) == 0 &&
        json_string(response, "npToken", np_token, sizeof(np_token)) == 0 &&
        json_string(response, "accountId", account_id, sizeof(account_id)) == 0 &&
        json_string(response, "onlineId", online_id, sizeof(online_id)) == 0 &&
        strlen(np_token) == 15 && strlen(online_id) <= 16;
    char native_cfg[128] = {0};
    if (ok) {
        int n = snprintf(native_cfg, sizeof(native_cfg), "%s %s %s\n",
                         account_id, online_id, np_token);
        /* account.cfg is the community entry point's linked marker. Write it
         * last so a failed session write cannot start the resident client with
         * only half of the credentials saved. */
        ok = n > 0 && n < (int)sizeof(native_cfg) &&
            save_secret(session_path, web_token, strlen(web_token)) == 0 &&
            save_secret(account_path, native_cfg, (size_t)n) == 0;
    }
    wipe(response, sizeof(response));
    wipe(post, sizeof(post));
    wipe(native_cfg, sizeof(native_cfg));
    wipe(web_token, sizeof(web_token));
    wipe(np_token, sizeof(np_token));
    wipe(device_token, sizeof(device_token));
    freedom_push_http_close(&client);
    notify(ok ? "Freedom linked. Run Freedom to finish setup." :
                "Freedom could not save setup. No credentials were logged; retry.");
    return ok ? 0 : 1;
}
