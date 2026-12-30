#ifndef FREEDOM_LOCAL_USER_H
#define FREEDOM_LOCAL_USER_H
#include <stdint.h>
#include <stdio.h>
#include <sys/types.h>
#include <unistd.h>

extern int sceUserServiceInitialize(void *params);
extern int sceUserServiceGetForegroundUser(int32_t *user_id);

static int32_t freedom_current_local_user(void) {
    struct { uint32_t priority; } params = { 0x2BC };
    (void)sceUserServiceInitialize(&params);
    int32_t user_id = -1;
    if (sceUserServiceGetForegroundUser(&user_id) != 0 || user_id < 0) return -1;
    return user_id;
}

static int freedom_user_dir(int32_t user_id, char *out, size_t capacity) {
    if (user_id < 0 || !out || !capacity) return -1;
    const int length = snprintf(out, capacity, "/data/freedom/users/%x", (uint32_t)user_id);
    return length > 0 && (size_t)length < capacity ? 0 : -1;
}

/* Native titles create private user directories as the loader's real UID.
 * The payload runs with a different effective UID, which cannot traverse
 * those directories on this firmware. Scope the switch to user-file I/O. */
static int freedom_user_file_begin(uid_t *original_euid) {
    if (!original_euid) return -1;
    *original_euid = geteuid();
    return seteuid(getuid());
}

static int freedom_user_file_end(uid_t original_euid) {
    return seteuid(original_euid);
}
#endif
