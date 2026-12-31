/* Native Freedom account handoff. Passwords are sent over verified HTTPS and
 * are never written to disk or diagnostics. */
#include "native_auth.h"
#include "push_relay_http.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void wipe(void *value, size_t size) {
    volatile unsigned char *p = value;
    while (size--) *p++ = 0;
}

static void say(char *out, size_t cap, const char *value) {
    if (cap) snprintf(out, cap, "%s", value);
}

static int append_literal(char *out, size_t cap, size_t *used, const char *value) {
    const size_t length = strlen(value);
    if (*used + length >= cap) return -1;
    memcpy(out + *used, value, length);
    *used += length;
    out[*used] = 0;
    return 0;
}

static int append_json_string(char *out, size_t cap, size_t *used, const char *value) {
    if (append_literal(out, cap, used, "\"") != 0) return -1;
    for (const unsigned char *p = (const unsigned char *)value; *p; ++p) {
        if (*p < 0x20 || *p > 0x7e) return -1;
        if (*p == '"' || *p == '\\') {
            if (append_literal(out, cap, used, "\\") != 0) return -1;
        }
        if (*used + 1 >= cap) return -1;
        out[(*used)++] = (char)*p;
        out[*used] = 0;
    }
    return append_literal(out, cap, used, "\"");
}

/* Server-created values are ASCII without JSON escapes. Reject malformed or
 * unexpectedly large responses before they reach the resident ELF. */
static int json_string(const char *json, const char *key, char *out, size_t cap) {
    char needle[64];
    if (snprintf(needle, sizeof(needle), "\"%s\":\"", key) >= (int)sizeof(needle)) return -1;
    const char *p = strstr(json, needle);
    if (!p) return -1;
    p += strlen(needle);
    size_t length = 0;
    while (p[length] && p[length] != '"') {
        if (p[length] == '\\' || (unsigned char)p[length] < 0x20 || length + 1 >= cap) return -1;
        ++length;
    }
    if (p[length] != '"' || !length) return -1;
    memcpy(out, p, length);
    out[length] = 0;
    return 0;
}

static int valid_token(const char *text, size_t length) {
    if (strlen(text) != length) return 0;
    for (size_t i = 0; i < length; ++i) {
        const char c = text[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-')) return 0;
    }
    return 1;
}

static int valid_account_id(const char *text) {
    const size_t length = strlen(text);
    if (!length || length > 20) return 0;
    for (size_t i = 0; i < length; ++i)
        if (text[i] < '0' || text[i] > '9') return 0;
    return text[0] != '0';
}

static int valid_online_id(const char *text, size_t max_length) {
    const size_t length = strlen(text);
    if (length < 3 || length > max_length) return 0;
    for (size_t i = 0; i < length; ++i) {
        const char c = text[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '-')) return 0;
    }
    return 1;
}

static int save_secret(const char *path, const char *value, size_t length) {
    char temporary[128];
    if (snprintf(temporary, sizeof(temporary), "%s.%d.tmp", path, (int)getpid()) >=
        (int)sizeof(temporary)) return -1;
    const int fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return -1;
    size_t done = 0;
    while (done < length) {
        const ssize_t count = write(fd, value + done, length - done);
        if (count <= 0) {
            const int error = count == 0 ? EIO : errno;
            close(fd);
            unlink(temporary);
            errno = error;
            return -1;
        }
        done += (size_t)count;
    }
    if (close(fd) != 0) {
        const int error = errno;
        unlink(temporary);
        errno = error;
        return -1;
    }
    if (rename(temporary, path) != 0) {
        const int error = errno;
        unlink(temporary);
        errno = error;
        return -1;
    }
    return 0;
}

static int ensure_user_dir(uint32_t local_user_id, char *user_dir, size_t capacity) {
    const int length = snprintf(user_dir, capacity,
                                "/download0/freedom/users/%x", local_user_id);
    if (length <= 0 || (size_t)length >= capacity) { errno = ENAMETOOLONG; return -1; }
    if (mkdir("/download0/freedom", 0700) != 0 && errno != EEXIST) return -1;
    if (mkdir("/download0/freedom/users", 0700) != 0 && errno != EEXIST) return -1;
    if (mkdir(user_dir, 0700) != 0 && errno != EEXIST) return -1;
    return 0;
}

int freedom_native_storage_probe(uint32_t local_user_id) {
    char user_dir[80], probe_path[112];
    if (ensure_user_dir(local_user_id, user_dir, sizeof(user_dir)) != 0) return errno;
    if (snprintf(probe_path, sizeof(probe_path), "%s/.probe", user_dir) >=
        (int)sizeof(probe_path)) return ENAMETOOLONG;
    if (save_secret(probe_path, "ok\n", 3) != 0) return errno;
    if (unlink(probe_path) != 0) return errno;
    return 0;
}

int freedom_native_auth_submit(uint32_t local_user_id, int register_account, const char *online_id,
                               const char *password, const char *invitation,
                               char *message, size_t message_capacity) {
    if (!message || !message_capacity || !online_id || !password || !invitation) return -1;
    say(message, message_capacity, "SIGN IN FAILED");
    if (!valid_online_id(online_id, register_account ? 16 : 24)) {
        say(message, message_capacity, "ID MUST BE 3-16 LETTERS OR NUMBERS");
        return -1;
    }
    const size_t password_length = strlen(password);
    if (password_length < 10 || password_length > 128) {
        say(message, message_capacity, "PASSWORD MUST BE 10-128 CHARACTERS");
        return -1;
    }
    if (register_account && !*invitation) {
        say(message, message_capacity, "ENTER AN INVITATION CODE");
        return -1;
    }

    char post[512] = {0}, response[4096] = {0};
    char token[64] = {0}, np_token[32] = {0};
    char account_id[24] = {0}, returned_id[25] = {0}, native_cfg[192] = {0};
    char chosen_origin[96] = {0};
    int used_saved_origin = 0;
    size_t used = 0;
    int success = -1;
    FreedomPushHttp client;
    FreedomPushHttpResult result = {0};
    int opened = 0;
    if (append_literal(post, sizeof(post), &used, "{\"onlineId\":") != 0 ||
        append_json_string(post, sizeof(post), &used, online_id) != 0 ||
        append_literal(post, sizeof(post), &used, ",\"password\":") != 0 ||
        append_json_string(post, sizeof(post), &used, password) != 0 ||
        (register_account &&
          (append_literal(post, sizeof(post), &used, ",\"inviteCode\":") != 0 ||
           append_json_string(post, sizeof(post), &used, invitation) != 0)) ||
        append_literal(post, sizeof(post), &used, "}") != 0) {
        say(message, message_capacity, "INPUT IS TOO LONG");
        goto done;
    }
    if (freedom_setup_http_open(&client) != 0) {
        say(message, message_capacity, "HTTPS COULD NOT START");
        goto done;
    }
    opened = 1;
    const char *path = register_account ? "/freedom/api/console/register" :
                                          "/freedom/api/console/login";
    /* myPSN2 server selection, in order: the origin saved in account.cfg
     * (previous discovery), LAN auto-discovery for placeholder builds, or
     * the baked HTTPS origin of a branded deployment. */
    if (freedom_native_saved_server(local_user_id, chosen_origin,
                                    sizeof(chosen_origin)) == 0 &&
        freedom_http_set_origin(chosen_origin) == 0) {
        used_saved_origin = 1;
    } else if (strcmp(FREEDOM_PUSH_HTTP_ORIGIN, "https://server.example.invalid") == 0) {
        if (freedom_http_discover(&client, chosen_origin, sizeof(chosen_origin)) != 0) {
            say(message, message_capacity, "SERVER NOT FOUND ON LAN");
            goto done;
        }
    } else {
        snprintf(chosen_origin, sizeof(chosen_origin), "%s", FREEDOM_PUSH_HTTP_ORIGIN);
    }
    int posted = freedom_setup_http_post_json(&client, path, post, used,
                                              response, sizeof(response), &result);
    if (posted != 0 && result.http_status == 0 && used_saved_origin &&
        freedom_http_discover(&client, chosen_origin, sizeof(chosen_origin)) == 0) {
        /* Saved LAN address went stale (DHCP); rediscover and retry once. */
        posted = freedom_setup_http_post_json(&client, path, post, used,
                                              response, sizeof(response), &result);
    }
    if (posted != 0) {
        switch (result.http_status) {
        case 400: say(message, message_capacity, "CHECK ID AND PASSWORD"); break;
        case 401: say(message, message_capacity, "INCORRECT ID OR PASSWORD"); break;
        case 403: say(message, message_capacity, "INVALID INVITATION CODE"); break;
        case 409: say(message, message_capacity, "ONLINE ID ALREADY IN USE"); break;
        case 429: say(message, message_capacity, "TRY AGAIN IN A MINUTE"); break;
        default: say(message, message_capacity, "SERVER OR HTTPS ERROR"); break;
        }
        goto done;
    }
    if (result.http_status != (register_account ? 201 : 200) ||
        json_string(response, "token", token, sizeof(token)) != 0 ||
        json_string(response, "npToken", np_token, sizeof(np_token)) != 0 ||
        json_string(response, "accountId", account_id, sizeof(account_id)) != 0 ||
        json_string(response, "onlineId", returned_id, sizeof(returned_id)) != 0 ||
        !valid_token(token, 43) || !valid_token(np_token, 15) ||
        !valid_account_id(account_id) ||
        !valid_online_id(returned_id, 16) || strcmp(returned_id, online_id) != 0) {
        say(message, message_capacity, "INVALID SERVER RESPONSE");
        goto done;
    }
    char user_dir[80] = {0}, session_path[112] = {0}, account_path[112] = {0};
    snprintf(user_dir, sizeof(user_dir), "/download0/freedom/users/%x", local_user_id);
    snprintf(session_path, sizeof(session_path), "%s/session.cfg", user_dir);
    snprintf(account_path, sizeof(account_path), "%s/account.cfg", user_dir);
    /* myPSN2: field 4 persists the server origin for the resident payload;
     * older three-field records remain valid everywhere. */
    const int native_length = snprintf(native_cfg, sizeof(native_cfg), "%s %s %s %s\n",
                                       account_id, returned_id, np_token, chosen_origin);
    if (native_length <= 0 || native_length >= (int)sizeof(native_cfg)) {
        say(message, message_capacity, "INVALID ACCOUNT RECORD");
        goto done;
    }
    if (ensure_user_dir(local_user_id, user_dir, sizeof(user_dir)) != 0) {
        snprintf(message, message_capacity, "SAVE STORAGE ERROR %d", errno);
        goto done;
    }
    if (save_secret(session_path, token, strlen(token)) != 0) {
        snprintf(message, message_capacity, "SAVE SESSION ERROR %d", errno);
        goto done;
    }
    if (save_secret(account_path, native_cfg, (size_t)native_length) != 0) {
        snprintf(message, message_capacity, "SAVE ACCOUNT ERROR %d", errno);
        goto done;
    }
    say(message, message_capacity, "LINKED - RUN FREEDOM TO ACTIVATE");
    success = 0;
done:
    if (opened) freedom_push_http_close(&client);
    wipe(post, sizeof(post));
    wipe(response, sizeof(response));
    wipe(token, sizeof(token));
    wipe(np_token, sizeof(np_token));
    wipe(native_cfg, sizeof(native_cfg));
    return success;
}

int freedom_native_saved_identity(uint32_t local_user_id, char *online_id, size_t capacity) {
    if (!online_id || capacity < 17) return -1;
    online_id[0] = 0;
    char account_path[112];
    snprintf(account_path, sizeof(account_path),
             "/download0/freedom/users/%x/account.cfg", local_user_id);
    FILE *file = fopen(account_path, "r");
    if (!file) return -1;
    char line[192] = {0}, account_id[24] = {0};
    char found_id[25] = {0}, token[32] = {0}, server[96] = {0};
    const int read_ok = fgets(line, sizeof(line), file) != NULL &&
        fgetc(file) == EOF;
    fclose(file);
    const int fields = read_ok
        ? sscanf(line, "%23s %24s %31s %95s", account_id, found_id, token, server)
        : 0;
    const int valid = (fields == 3 || fields == 4) &&
        valid_account_id(account_id) && valid_online_id(found_id, 16) &&
        valid_token(token, 15);
    if (valid) snprintf(online_id, capacity, "%s", found_id);
    wipe(line, sizeof(line));
    wipe(token, sizeof(token));
    return valid ? 0 : -1;
}

int freedom_native_saved_server(uint32_t local_user_id, char *origin, size_t capacity) {
    if (!origin || capacity < 96) return -1;
    origin[0] = 0;
    char account_path[112];
    snprintf(account_path, sizeof(account_path),
             "/download0/freedom/users/%x/account.cfg", local_user_id);
    FILE *file = fopen(account_path, "r");
    if (!file) return -1;
    char line[192] = {0}, account_id[24] = {0}, found_id[25] = {0}, token[32] = {0};
    const int read_ok = fgets(line, sizeof(line), file) != NULL && fgetc(file) == EOF;
    fclose(file);
    const int valid = read_ok &&
        sscanf(line, "%23s %24s %31s %95s", account_id, found_id, token, origin) == 4 &&
        (strncmp(origin, "http://", 7) == 0 || strncmp(origin, "https://", 8) == 0);
    wipe(line, sizeof(line));
    wipe(token, sizeof(token));
    if (!valid) origin[0] = 0;
    return valid ? 0 : -1;
}
