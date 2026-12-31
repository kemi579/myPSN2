/* Unified 13.60 community entry point. Experimental: do not replace freedom.elf.
 * The same ELF activates the currently selected local user after Freedom login,
 * requires a reboot, then starts that user's resident client. */
#include <stddef.h>
#include <sys/sysctl.h>
#include <sys/time.h>
#define main freedom_resident_main
#include "freedom.c"
#undef main
#define main freedom_activation_main
#define notify freedom_activation_notify
#include "freedom-signin.c"
#undef notify
#undef main
#define main freedom_setup_main
#define notify freedom_setup_notify
#include "freedom_setup.c"
#undef notify
#undef main

static int read_native_file(int directory, const char *name, char *out, size_t capacity) {
    int fd = openat(directory, name, O_RDONLY | O_NOFOLLOW);
    if (fd < 0) return -1;
    size_t used = 0;
    for (;;) {
        if (used >= capacity - 1) { close(fd); errno = EFBIG; return -1; }
        ssize_t count = read(fd, out + used, capacity - 1 - used);
        if (count < 0) { int error = errno; close(fd); errno = error; return -1; }
        if (count == 0) break;
        used += (size_t)count;
    }
    close(fd);
    out[used] = 0;
    return (int)used;
}

/* The native title's /download0 is mounted under this sandbox path only while
 * the title is running. Import its validated handoff into payload-owned storage
 * so reboot and resident startup no longer depend on the title mount. */
static int import_native_account(int32_t local_user, const char *user_dir,
                                 const char *account_path) {
    int base = open("/mnt/sandbox/PPSA93939_000/download0", O_RDONLY | O_DIRECTORY);
    if (base < 0) return errno == ENOENT ? 0 : -1;
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) { close(base); return -1; }
    char account_name[80], session_name[80], session_path[112];
    snprintf(account_name, sizeof(account_name), "freedom/users/%x/account.cfg", (unsigned)local_user);
    snprintf(session_name, sizeof(session_name), "freedom/users/%x/session.cfg", (unsigned)local_user);
    snprintf(session_path, sizeof(session_path), "%s/session.cfg", user_dir);
    char account[192] = {0}, session[64] = {0}, parsed[192] = {0};
    int account_length = read_native_file(base, account_name, account, sizeof(account));
    if (account_length < 0 && errno == ENOENT) {
        close(base);
        return freedom_user_file_end(original_euid) == 0 ? 0 : -1;
    }
    int session_length = read_native_file(base, session_name, session, sizeof(session));
    close(base);
    int result = -1;
    if (account_length > 0 && account_length < (int)sizeof(account) &&
        account[account_length - 1] == '\n' &&
        session_length == 43) {
        memcpy(parsed, account, (size_t)account_length + 1);
        FreedomIdentity identity;
        bool valid = parse_account_cfg(&identity, parsed);
        for (int i = 0; i < session_length; ++i) {
            const char c = session[i];
            if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                  (c >= '0' && c <= '9') || c == '-' || c == '_')) valid = false;
        }
        if (valid &&
            (mkdir("/data/freedom/users", 0700) == 0 || errno == EEXIST) &&
            (mkdir(user_dir, 0700) == 0 || errno == EEXIST) &&
            save_secret(session_path, session, (size_t)session_length) == 0 &&
            save_secret(account_path, account, (size_t)account_length) == 0)
            result = 1;
    }
    wipe(account, sizeof(account));
    wipe(session, sizeof(session));
    wipe(parsed, sizeof(parsed));
    if (freedom_user_file_end(original_euid) != 0) result = -1;
    return result;
}

int main(void) {
    /* myPSN2: shared firmware gate from freedom_fw.h (included via freedom.c
     * above); default build remains 13.60-only, see build_community.sh. */
    if (!freedom_fw_supported((kernel_get_fw_version() >> 16) & 0xffffU)) {
        ps5_notify(FREEDOM_FW_REQUIRED_TEXT);
        return 1;
    }
    FILE *entry_log = fopen("/data/freedom/community.log", "a");
    const int32_t local_user = freedom_current_local_user();
    if (entry_log) { fprintf(entry_log, "entry local_user=%x\n", (unsigned)local_user); fflush(entry_log); }
    char user_dir[80], account_path[112], marker_path[112];
    if (freedom_user_dir(local_user, user_dir, sizeof(user_dir)) != 0) {
        ps5_notify("Freedom: sign in to a local PS5 user first");
        return 1;
    }
    snprintf(account_path, sizeof(account_path), "%s/account.cfg", user_dir);
    snprintf(marker_path, sizeof(marker_path), "%s/activation.state", user_dir);
    int import_result = import_native_account(local_user, user_dir, account_path);
    if (entry_log) { fprintf(entry_log, "native account import=%d\n", import_result); fflush(entry_log); }
    if (import_result < 0) {
        ps5_notify("Freedom: could not import the Sign In app account");
        return 1;
    }
    FreedomIdentity identity;
    if (!load_account_cfg(&identity, account_path)) {
        if (entry_log) { fprintf(entry_log, "account missing or invalid for local user\n"); fclose(entry_log); }
        ps5_notify("Freedom: link this PS5 user in Freedom Sign In first");
        return 1;
    }
    if (entry_log) { fprintf(entry_log, "account valid\n"); fflush(entry_log); }
    int boot_mib[2] = { CTL_KERN, KERN_BOOTTIME };
    struct timeval boot_time = {0};
    size_t boot_size = sizeof(boot_time);
    if (sysctl(boot_mib, 2, &boot_time, &boot_size, NULL, 0) != 0 ||
        boot_size != sizeof(boot_time) || boot_time.tv_sec <= 0) {
        ps5_notify("Freedom: could not check reboot state");
        return 1;
    }
    unsigned long long activated_id = 0, activation_boot = 0;
    uid_t original_euid;
    if (freedom_user_file_begin(&original_euid) != 0) return 1;
    FILE *marker = fopen(marker_path, "r");
    if (freedom_user_file_end(original_euid) != 0) {
        if (marker) fclose(marker);
        return 1;
    }
    if (marker) {
        char version[4] = {0};
        if (fscanf(marker, "%3s %llu %llu", version, &activated_id,
                   &activation_boot) != 3 || strcmp(version, "v2") != 0) {
            activated_id = 0;
            activation_boot = 0;
        }
        fclose(marker);
    }
    if (activated_id != identity.account_id || activation_boot == 0) {
        const int result = freedom_activation_main();
        if (entry_log) { fprintf(entry_log, "activation result=%d\n", result); fflush(entry_log); }
        if (result != 0) return result;
        char state[80];
        const int length = snprintf(state, sizeof(state), "v2 %llu %llu\n",
                                    (unsigned long long)identity.account_id,
                                    (unsigned long long)boot_time.tv_sec);
        int saved = -1;
        if (length > 0 && length < (int)sizeof(state) &&
            freedom_user_file_begin(&original_euid) == 0) {
            saved = save_secret(marker_path, state, (size_t)length);
            if (freedom_user_file_end(original_euid) != 0) saved = -1;
        }
        if (saved != 0) {
            ps5_notify("Freedom activation ran but its reboot record could not be saved");
            return 1;
        }
        ps5_notify("Freedom activated this PS5 user. Reboot, then run the same ELF.");
        if (entry_log) fclose(entry_log);
        return 0;
    }
    if ((unsigned long long)boot_time.tv_sec == activation_boot) {
        ps5_notify("Freedom: reboot before starting this user's client");
        return 1;
    }
    if (entry_log) fclose(entry_log);
    return freedom_resident_main();
}
