/* Register only the staged Freedom native title on firmware 13.60.
 * The AppInstallAll fallback follows the locally tested etaHEN card method
 * (GPL-3.0-or-later). The PS5 may scan other staged titles as well. */
#include <ps5/kernel.h>
#include <sys/sysctl.h>
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static const char *const root = "/user/app/PPSA93939";
static const char marker[] = "Freedom Network native title v1\n";

static int owned(void) {
    char found[sizeof(marker)] = {0};
    FILE *file = fopen("/user/app/PPSA93939/.freedom-native-title", "rb");
    if (!file) return 0;
    size_t count = fread(found, 1, sizeof(found), file);
    fclose(file);
    return count == sizeof(marker) - 1 && memcmp(found, marker, sizeof(marker) - 1) == 0;
}

static int set_auth(uint64_t authid) {
    return kernel_set_ucred_authid(getpid(), authid) == 0 &&
           kernel_get_ucred_authid(getpid()) == authid;
}

int main(void) {
    const char *stage = "start";
    int result = -1;
    int restored = 1;
    uint32_t firmware = 0;
    size_t length = sizeof(firmware);
    uint64_t original = 0;
    int changed = 0;
    if (sysctlbyname("kern.sdk_version", &firmware, &length, NULL, 0) ||
        (firmware >> 16) != 0x1360) { stage = "firmware"; goto done; }
    if (!owned()) { stage = "ownership"; goto done; }
    stage = "symbols";
    int (*initialize)(void) = (int (*)(void))dlsym(RTLD_DEFAULT, "sceAppInstUtilInitialize");
    int (*install_all)(void *) = (int (*)(void *))dlsym(RTLD_DEFAULT, "sceAppInstUtilAppInstallAll");
    int (*install_one)(const char *, const char *, void *) =
        (int (*)(const char *, const char *, void *))dlsym(RTLD_DEFAULT, "sceAppInstUtilAppInstallTitleDir");
    uint32_t handle = 0;
    if (!kernel_dynlib_handle(getpid(), "libSceAppInstUtil.sprx", &handle)) {
        if (!initialize)
            initialize = (int (*)(void))kernel_dynlib_dlsym(getpid(), handle, "sceAppInstUtilInitialize");
        if (!install_one)
            install_one = (int (*)(const char *, const char *, void *))
                kernel_dynlib_dlsym(getpid(), handle, "sceAppInstUtilAppInstallTitleDir");
        if (!install_all)
            install_all = (int (*)(void *))
                kernel_dynlib_dlsym(getpid(), handle, "sceAppInstUtilAppInstallAll");
    }
    {
        FILE *diagnostic = fopen("/data/freedom/native-register-detail.txt", "w");
        if (diagnostic) {
            fprintf(diagnostic, "init=%d one=%d all=%d handle=%u\n",
                    !!initialize, !!install_one, !!install_all, handle);
            fclose(diagnostic);
        }
    }
    if (!initialize || (!install_one && !install_all)) goto done;
    original = kernel_get_ucred_authid(getpid());
    if (!original || original == UINT64_MAX) { stage = "auth-read"; goto done; }
    stage = "auth";
    changed = 1;
    if (!set_auth(UINT64_C(0x4801000000000013))) goto done;
    stage = "initialize";
    result = initialize();
    if (result) goto done;
    stage = install_one ? "register-title" : "register-scan";
    result = install_one ? install_one("PPSA93939", "/user/app/", NULL) : install_all(NULL);
done:
    if (changed) {
        restored = 0;
        for (int attempt = 0; attempt < 3 && !restored; ++attempt)
            restored = set_auth(original);
    }
    FILE *file = fopen("/data/freedom/native-register.json", "w");
    if (file) {
        fprintf(file,
                "{\"titleId\":\"PPSA93939\",\"stage\":\"%s\",\"result\":%d,\"authRestored\":%s}\n",
                stage, result, restored ? "true" : "false");
        fclose(file);
    }
    (void)root;
    return result || !restored ? 1 : 0;
}
