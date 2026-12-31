// SPDX-License-Identifier: GPL-3.0-or-later
// Freedom Network — Offline activation + fake PSN signin (PS5)
// Modeled on ps5-payload-dev/offact + earthonion/np-fake-signin (PS5 path).
// After running: REBOOT the console. SceShellCore then boots with a signed-in
// NP session (state 2), reading config.dat/auth.dat/registry — all local.
#include <ps5/kernel.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#include <sys/stat.h>

#include "auth_dat.h"
#include "freedom_local_user.h"
#include "freedom_fw.h" /* myPSN2: shared firmware gate (MYPSN2-PATCHES.md) */

/* ---------------- notifications ---------------- */
#ifndef FREEDOM_NOTIFICATION_DEFINED
#define FREEDOM_NOTIFICATION_DEFINED
typedef struct {
    int32_t  type; int32_t req_id; int32_t priority; int32_t msg_id;
    int32_t  target_id; int32_t user_id; int32_t unk1; int32_t unk2;
    int32_t  app_id; int32_t error_num; int32_t unk3;
    uint8_t  use_icon_image_uri;
    char     message[1024];
    char     icon_uri[1024];
    uint8_t  unk4[1024];
} SceNotificationRequest;
extern int sceKernelSendNotificationRequest(int, SceNotificationRequest *, size_t, int);
#endif

static void notify(const char *fmt, ...) {
    SceNotificationRequest req; memset(&req, 0, sizeof(req));
    va_list ap; va_start(ap, fmt);
    vsnprintf(req.message, sizeof(req.message), fmt, ap);
    va_end(ap);
    req.target_id = -1;
    sceKernelSendNotificationRequest(0, &req, sizeof(req), 0);
}

/* ---------------- SDK imports ---------------- */
extern int sceUserServiceTerminate(void);
extern int sceUserServiceGetUserName(int32_t, char *, size_t);
extern int sceSystemServiceParamGetInt(int32_t, int32_t *);
extern int sceRegMgrGetInt(uint32_t, int *);
extern int sceRegMgrGetStr(uint32_t, char *, size_t);
extern int sceRegMgrGetBin(uint32_t, void *, size_t);
extern int sceRegMgrSetInt(uint32_t, int);
extern int sceRegMgrSetStr(uint32_t, const char *, size_t);
extern int sceRegMgrSetBin(uint32_t, const void *, size_t);

/* ---------------- registry keys ---------------- */
#define REG_KEY_USERNAME    125829632u /* str 17  */
#define REG_KEY_FLAG_1      125830144u /* int     */
#define REG_KEY_ACCOUNT_ID  125830400u /* bin 8   */
#define REG_KEY_EMAIL       125830656u /* str 65  */
#define REG_KEY_NP_0xA4     125830912u /* int     */
#define REG_KEY_NP_0xB4     125831936u /* int     */
#define REG_KEY_FLAG_3      125831424u /* int     */
#define REG_KEY_FLAG_2      125831168u /* int     */
#define REG_KEY_NP_0xD0     125832704u /* int     */
#define REG_KEY_NP_0xDC     125854723u /* int     */
#define REG_KEY_FLAG_5C     125832960u /* int     */
#define REG_KEY_NP_0xD4     125882625u /* int     */
#define REG_KEY_NP_0xF4     125833216u /* int     */
#define REG_KEY_NP_ENV      125874183u /* str 17  */
#define REG_KEY_ONLINE_ID   125874188u /* str 17  */
#define REG_KEY_EXT_0x1100  125874189u /* str 65  */
#define REG_KEY_EXT_0x1141  125874193u /* str 11  */
#define REG_KEY_COUNTRY     125874190u /* str 3   */
#define REG_KEY_LANGUAGE    125874191u /* str 6   */
#define REG_KEY_LOCALE      125874192u /* str 36  */
#define REG_KEY_EXT_0x114C  125874195u /* str 65  */
#define REG_KEY_SIGNIN_FLAG 125874185u /* int     */
#define REG_KEY_FIELD_1FC   125874186u /* int     */
#define REG_KEY_FIELD_1F4   125874194u /* int     */
#define ACCOUNT_NUMB_MAX    16
#define SLOT_STRIDE         65536u

/* ---------------- logging ---------------- */
static FILE *g_log;
#define LOG(...) do { if (g_log) { fprintf(g_log, __VA_ARGS__); fflush(g_log); } } while (0)

static void patch_str(unsigned char *buf, size_t off, const char *str, size_t max_len) {
    memset(&buf[off], 0, max_len);
    size_t len = strlen(str);
    if (len > max_len - 1) len = max_len - 1;
    memcpy(&buf[off], str, len);
}

static uint32_t cfg_u32(const unsigned char *cfg, size_t off) {
    uint32_t v; memcpy(&v, &cfg[off], 4); return v;
}

static int write_all(int fd, const void *source, size_t length) {
    const unsigned char *p = source;
    while (length) {
        ssize_t n = write(fd, p, length);
        if (n <= 0) return -1;
        p += n;
        length -= (size_t)n;
    }
    return 0;
}

static int backup_once(const char *path) {
    char backup[160];
    if (snprintf(backup, sizeof(backup), "%s.freedom.bak", path) >= (int)sizeof(backup)) return -1;
    if (access(backup, F_OK) == 0) return 0;
    int source = open(path, O_RDONLY);
    if (source < 0) return errno == ENOENT ? 0 : -1;
    int target = open(backup, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (target < 0) { close(source); return errno == EEXIST ? 0 : -1; }
    unsigned char buffer[4096];
    int ok = 0;
    for (;;) {
        ssize_t n = read(source, buffer, sizeof(buffer));
        if (n == 0) break;
        if (n < 0 || write_all(target, buffer, (size_t)n) != 0) { ok = -1; break; }
    }
    if (close(target) != 0) ok = -1;
    close(source);
    if (ok != 0) unlink(backup);
    return ok;
}

static int replace_file(const char *path, const void *value, size_t length) {
    char temporary[160];
    if (snprintf(temporary, sizeof(temporary), "%s.%d.tmp", path, (int)getpid()) >=
        (int)sizeof(temporary)) return -1;
    int fd = open(temporary, O_WRONLY | O_CREAT | O_EXCL, 0644);
    if (fd < 0) return -1;
    int ok = write_all(fd, value, length);
    if (close(fd) != 0) ok = -1;
    if (ok == 0 && rename(temporary, path) == 0) return 0;
    unlink(temporary);
    return -1;
}

int main(void) {
    if (!freedom_fw_supported((kernel_get_fw_version() >> 16) & 0xffffU)) {
        notify(FREEDOM_FW_REQUIRED_TEXT);
        return 1;
    }
    g_log = fopen("/data/freedom/signin.log", "w");
    LOG("freedom-signin start\n");

    const int32_t uid = freedom_current_local_user();
    if (uid < 0) {
        LOG("[ERR] no foreground user\n");
        notify("Freedom: no user found");
        sceUserServiceTerminate();
        if (g_log) fclose(g_log);
        return 1;
    }
    uint32_t userId = (uint32_t)uid;
    char userName[17] = {0};
    sceUserServiceGetUserName(userId, userName, sizeof(userName));
    LOG("user 0x%x name '%s'\n", userId, userName);

    /* ---- identity: require the credential linked to this local PS5 user ---- */
    char user_dir[80], account_path[112];
    if (freedom_user_dir(uid, user_dir, sizeof(user_dir)) != 0) return 1;
    snprintf(account_path, sizeof(account_path), "%s/account.cfg", user_dir);
    char oid[17] = {0};
    uint64_t acct64 = 0;
    {
        uid_t original_euid;
        if (freedom_user_file_begin(&original_euid) != 0) return 1;
        FILE *f = fopen(account_path, "r");
        if (freedom_user_file_end(original_euid) != 0) {
            if (f) fclose(f);
            return 1;
        }
        if (f) {
            unsigned long long tmp_id = 0;
            char tmp_oid[20] = {0};
            char tmp_token[20] = {0}, host_token[96] = {0};
            const int fields = fscanf(f, "%llu %16s %15s %95s", &tmp_id, tmp_oid,
                                      tmp_token, host_token);
            if ((fields == 3 || fields == 4) && tmp_id > 0 && tmp_oid[0] &&
                strlen(tmp_token) == 15) {
                acct64 = (uint64_t)tmp_id;
                strncpy(oid, tmp_oid, 16);
                oid[16] = 0;
            }
            fclose(f);
        }
    }
    if (!acct64) {
        LOG("[ERR] no valid linked account for local user 0x%x\n", userId);
        notify("Freedom: link this PS5 user in Freedom Sign In first");
        sceUserServiceTerminate();
        if (g_log) fclose(g_log);
        return 1;
    }
    LOG("identity: online_id='%s' account_id=0x%016llx\n", oid, (unsigned long long)acct64);

    /* ---- region from system language (1 = LANG) ---- */
    const char *country = "us", *lang = "en", *locale = "en-US";
    int32_t syslang = -1;
    sceSystemServiceParamGetInt(1, &syslang);
    switch (syslang) {
    case 0: country="jp"; lang="ja"; locale="ja-JP"; break;
    case 2: country="fr"; lang="fr"; locale="fr-FR"; break;
    case 3: country="es"; lang="es"; locale="es-ES"; break;
    case 4: country="de"; lang="de"; locale="de-DE"; break;
    case 5: country="it"; lang="it"; locale="it-IT"; break;
    case 6: country="nl"; lang="nl"; locale="nl-NL"; break;
    case 8: country="ru"; lang="ru"; locale="ru-RU"; break;
    case 9: country="kr"; lang="ko"; locale="ko-KR"; break;
    case 18: country="gb"; lang="en"; locale="en-GB"; break;
    case 17: country="br"; lang="pt"; locale="pt-BR"; break;
    default: break;
    }
    LOG("region: lang=%d -> %s/%s/%s\n", syslang, country, lang, locale);

    /* ---- offline activation (offact semantics) ---- */
    int slot = 0, matches = 0;
    for (int n = 1; n <= ACCOUNT_NUMB_MAX; n++) {
        uint32_t off = (uint32_t)(n - 1) * SLOT_STRIDE;
        char name[32] = {0};
        sceRegMgrGetStr(REG_KEY_USERNAME + off, name, sizeof(name));
        if (name[0] && strcmp(name, userName) == 0) { slot = n; matches++; }
    }
    if (matches != 1) {
        LOG("[ERR] local user registry slot is not unique; matches=%d\n", matches);
        notify("Freedom: could not identify this local user's registry slot");
        sceUserServiceTerminate();
        if (g_log) fclose(g_log);
        return 1;
    }
    uint32_t slot_off = (slot > 1) ? (uint32_t)(slot - 1) * SLOT_STRIDE : 0;
    /* ---- build config.dat from the console's existing file ---- */
    char cfgpath[128], authpath[128];
    snprintf(cfgpath, sizeof(cfgpath), "/system_data/priv/home/%x/config.dat", userId);
    snprintf(authpath, sizeof(authpath), "/system_data/priv/home/%x/np/auth.dat", userId);

    static unsigned char cfg[16384];
    size_t cfg_len = 0;
    int fd = open(cfgpath, O_RDONLY);
    if (fd >= 0) {
        ssize_t count = read(fd, cfg, sizeof(cfg));
        if (count > 0) cfg_len = (size_t)count;
        if (count == (ssize_t)sizeof(cfg)) {
            unsigned char extra;
            if (read(fd, &extra, 1) != 0) cfg_len = 0;
        }
        close(fd);
    }
    LOG("config.dat read: %zu bytes\n", cfg_len);
    if (cfg_len < 0x114C + 65) {
        LOG("[ERR] missing, truncated, or oversized config.dat\n");
        notify("Freedom: local user config is unavailable");
        sceUserServiceTerminate();
        if (g_log) fclose(g_log);
        return 1;
    }

    /* fill identity fields (np-fake-signin layout) */
    patch_str(cfg, 0x04,  userName, 17);
    memcpy(&cfg[0x100], &acct64, 8);
    patch_str(cfg, 0x108, oid, 65);
    patch_str(cfg, 0x177, "np", 17);
    patch_str(cfg, 0x1AD, oid, 17);
    patch_str(cfg, 0x1BE, country, 3);
    patch_str(cfg, 0x1C1, lang, 6);
    patch_str(cfg, 0x1C7, locale, 36);
    {
        char np_email[65] = {0};
        snprintf(np_email, sizeof(np_email), "%s@a8.%s.np.playstation.net", oid, country);
        patch_str(cfg, 0x1100, np_email, 65);
    }
    patch_str(cfg, 0x1141, "1990-01-01", 11); /* date of birth */
    /* signin state + flags (from working template) */
    {
        uint32_t v;
        v = 0;        memcpy(&cfg[0x48],  &v, 4);
        v = 943;      memcpy(&cfg[0x4C],  &v, 4);
        v = 6;        memcpy(&cfg[0x50],  &v, 4);
        v = 2;        memcpy(&cfg[0x5C],  &v, 4);
        v = 0xFFFFFFBF; memcpy(&cfg[0xA4], &v, 4);
        v = 136;      memcpy(&cfg[0xB4],  &v, 4);
        v = 0xFFFFFFFF; memcpy(&cfg[0xD0], &v, 4);
        v = 2;        memcpy(&cfg[0xD4],  &v, 4);
        v = 51;       memcpy(&cfg[0xDC],  &v, 4);
        v = 0xFFFFFFFF; memcpy(&cfg[0xF4], &v, 4);
        v = 38;       memcpy(&cfg[0x1F4], &v, 4);
        v = 2;        memcpy(&cfg[0x1F8], &v, 4); /* SIGNIN = signed in */
        v = 0;        memcpy(&cfg[0x1FC], &v, 4);
    }

    mkdir("/system_data/priv/home", 0755);
    {
        char dir[96]; snprintf(dir, sizeof(dir), "/system_data/priv/home/%x/np", userId);
        mkdir(dir, 0755);
    }
#if FREEDOM_AUTH_DAT_FROM_TEMPLATE
    if (backup_once(cfgpath) != 0 || backup_once(authpath) != 0 ||
        replace_file(cfgpath, cfg, cfg_len) != 0 ||
        replace_file(authpath, auth_dat, sizeof(auth_dat)) != 0) {
#else
    /* myPSN2 (MYPSN2-PATCHES.md): externally pre-activated user; never
     * overwrite the activator's auth.dat. */
    LOG("auth.dat write skipped: externally pre-activated (FREEDOM_SKIP_AUTH_DAT)\n");
    if (backup_once(cfgpath) != 0 ||
        replace_file(cfgpath, cfg, cfg_len) != 0) {
#endif
        LOG("[ERR] could not back up or replace local user files\n");
        notify("Freedom: local user activation files could not be saved");
        sceUserServiceTerminate();
        if (g_log) fclose(g_log);
        return 1;
    }
    LOG("config.dat written\n");
#if FREEDOM_AUTH_DAT_FROM_TEMPLATE
    LOG("auth.dat written\n");
#endif

    int registry_errors = 0;
    if (sceRegMgrSetBin(REG_KEY_ACCOUNT_ID + slot_off, &acct64, sizeof(acct64)) != 0)
        registry_errors++;
    if (sceRegMgrSetStr(REG_KEY_NP_ENV + slot_off, "np", 3) != 0)
        registry_errors++;
    if (sceRegMgrSetInt(REG_KEY_FLAG_2 + slot_off, 4098) != 0)
        registry_errors++;
    LOG("activated slot %d (off 0x%x)\n", slot, slot_off);

    /* ---- registry state ---- */
    char np_email[65] = {0};
    snprintf(np_email, sizeof(np_email), "%s@a8.%s.np.playstation.net", oid, country);
#define SETI(key, val) do { int rc = sceRegMgrSetInt((key) + slot_off, (int)(val)); if (rc != 0) registry_errors++; LOG("reg %u = %d (rc %d)\n", (key) + slot_off, (int)(val), rc); } while (0)
#define SETS(key, val, n) do { int rc = sceRegMgrSetStr((key) + slot_off, (val), strlen(val) + 1); if (rc != 0) registry_errors++; LOG("reg %u = '%s' (rc %d)\n", (key) + slot_off, (val), rc); } while (0)
    SETS(REG_KEY_EMAIL, np_email, 65);
    SETS(REG_KEY_ONLINE_ID, oid, 17);
    SETS(REG_KEY_NP_ENV, "np", 17);
    SETS(REG_KEY_COUNTRY, country, 3);
    SETS(REG_KEY_LANGUAGE, lang, 6);
    SETS(REG_KEY_LOCALE, locale, 36);
    /* Some new local-user slots do not have this optional zero-valued key.
     * RegMgr reports 0x800d0203 for an absent key, so do not turn that into
     * an activation failure. Any other read/write failure still fails closed. */
    {
        int existing = 0;
        int get_rc = sceRegMgrGetInt(REG_KEY_FLAG_1 + slot_off, &existing);
        LOG("reg %u preflight rc %d\n", REG_KEY_FLAG_1 + slot_off, get_rc);
        if (get_rc == 0) {
            SETI(REG_KEY_FLAG_1, cfg_u32(cfg, 0x48));
        } else if ((uint32_t)get_rc != 0x800d0203U || cfg_u32(cfg, 0x48) != 0) {
            registry_errors++;
        }
    }
    SETI(REG_KEY_FLAG_3, cfg_u32(cfg, 0x4C));
    SETI(REG_KEY_FLAG_2, cfg_u32(cfg, 0x50));
    SETI(REG_KEY_FLAG_5C, cfg_u32(cfg, 0x5C));
    SETI(REG_KEY_FIELD_1F4, cfg_u32(cfg, 0x1F4));
    SETI(REG_KEY_SIGNIN_FLAG, cfg_u32(cfg, 0x1F8));
    SETI(REG_KEY_FIELD_1FC, cfg_u32(cfg, 0x1FC));
    SETI(REG_KEY_NP_0xA4, cfg_u32(cfg, 0xA4));
    SETI(REG_KEY_NP_0xB4, cfg_u32(cfg, 0xB4));
    SETI(REG_KEY_NP_0xD0, cfg_u32(cfg, 0xD0));
    SETI(REG_KEY_NP_0xD4, cfg_u32(cfg, 0xD4));
    SETI(REG_KEY_NP_0xDC, cfg_u32(cfg, 0xDC));
    SETI(REG_KEY_NP_0xF4, cfg_u32(cfg, 0xF4));
    SETS(REG_KEY_EXT_0x1100, np_email, 65);
    SETS(REG_KEY_EXT_0x1141, "1990-01-01", 11);
    SETS(REG_KEY_EXT_0x114C, np_email, 65);
#undef SETI
#undef SETS

    if (registry_errors) {
        LOG("[ERR] %d registry writes failed\n", registry_errors);
        notify("Freedom: local user activation was incomplete");
        sceUserServiceTerminate();
        if (g_log) fclose(g_log);
        return 1;
    }
    LOG("done\n");
    notify("Freedom: signin state installed. Reboot to apply.");
    sceUserServiceTerminate();
    if (g_log) fclose(g_log);
    return 0;
}
