/* Read-only payload view of encrypted PS5 save containers. */
#include <dirent.h>
#include <errno.h>
#include <inttypes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>

extern int sceUserServiceInitialize(void *params);
extern int sceUserServiceGetForegroundUser(int32_t *user_id);

int main(void) {
    FILE *log = fopen("/data/freedom/probe_save_inventory.log", "w");
    if (!log) return 1;
    struct { uint32_t priority; } params = { 0x2BC };
    (void)sceUserServiceInitialize(&params);
    int32_t user = -1;
    if (sceUserServiceGetForegroundUser(&user) != 0) user = -1;
    if (user < 0) { fprintf(log, "no user\n"); fclose(log); return 1; }
    char root[128];
    if (snprintf(root, sizeof(root), "/user/home/%x/savedata_prospero", (uint32_t)user) >=
        (int)sizeof(root)) { fclose(log); return 1; }
    fprintf(log, "user=%x root=%s\n", (uint32_t)user, root);
    DIR *titles = opendir(root);
    if (!titles) {
        fprintf(log, "root open errno=%d\n", errno);
        fclose(log);
        return 1;
    }
    struct dirent *title;
    unsigned title_count = 0, file_count = 0;
    while ((title = readdir(titles)) && title_count < 32) {
        if (title->d_name[0] == '.') continue;
        if (strlen(title->d_name) > 32) continue;
        char folder[192];
        if (snprintf(folder, sizeof(folder), "%s/%s", root, title->d_name) >=
            (int)sizeof(folder)) continue;
        DIR *files = opendir(folder);
        if (!files) continue;
        fprintf(log, "title=%s\n", title->d_name);
        title_count++;
        struct dirent *file;
        while ((file = readdir(files)) && file_count < 128) {
            if (file->d_name[0] == '.' || strlen(file->d_name) > 80) continue;
            char path[288];
            if (snprintf(path, sizeof(path), "%s/%s", folder, file->d_name) >=
                (int)sizeof(path)) continue;
            struct stat st;
            if (stat(path, &st) == 0 && S_ISREG(st.st_mode)) {
                fprintf(log, "file=%s bytes=%" PRIu64 "\n", file->d_name,
                    (uint64_t)st.st_size);
                file_count++;
            }
        }
        closedir(files);
    }
    closedir(titles);
    fprintf(log, "titles=%u files=%u\n", title_count, file_count);
    fclose(log);
    return 0;
}
