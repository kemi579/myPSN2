/* Freedom network ground-truth probe.
 * Tests from inside a console process, logging each result:
 *   1. getaddrinfo("server.example.invalid")
 *   2. connect() to resolved addr :443
 *   3. getaddrinfo("urlconfig.api.playstation.com")  (must FAIL)
 *   4. connect() to literal 192.0.2.100:443 (bypasses DNS)
 * Log: /data/freedom/probe.log ; also show notify via stdout (etaHEN).
 */
#include <stdio.h>
#include <stdarg.h>
#include <errno.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <netdb.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sys/syslog.h>

static FILE *lg;

static void report(const char *tag, const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    fprintf(lg, "[%s] ", tag);
    vfprintf(lg, fmt, ap);
    fputc('\n', lg);
    fflush(lg);
    va_end(ap);
}

static int try_dns(const char *host, char *out, size_t outsz) {
    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    int rc = getaddrinfo(host, NULL, &hints, &res);
    if (rc != 0 || !res) {
        report("DNS", "%s -> FAIL rc=%d", host, rc);
        return -1;
    }
    struct sockaddr_in *sa = (struct sockaddr_in *)res->ai_addr;
    const char *ip = inet_ntoa(sa->sin_addr);
    snprintf(out, outsz, "%s", ip);
    report("DNS", "%s -> %s (ai_next=%p)", host, ip, (void *)res->ai_next);
    freeaddrinfo(res);
    return 0;
}

static int try_connect(const char *label, const char *ip, int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        report("TCP", "%s socket() failed", label);
        return -1;
    }
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons(port);
    sa.sin_addr.s_addr = inet_addr(ip);
    int rc = connect(fd, (struct sockaddr *)&sa, sizeof(sa));
    if (rc != 0)
        report("TCP", "%s %s:%d connect FAIL (errno=%d)", label, ip, port, errno);
    else
        report("TCP", "%s %s:%d connect OK", label, ip, port);
    close(fd);
    return rc;
}

int main(void) {
    lg = fopen("/data/freedom/probe.log", "w");
    if (!lg) lg = fopen("/data/freedom/probe.log", "a");
    if (!lg) return 1;
    fprintf(lg, "=== Freedom net probe ===\n");
    fflush(lg);

    char ip[64];
    if (try_dns("server.example.invalid", ip, sizeof(ip)) == 0)
        try_connect("freedom-dns", ip, 443);
    else {
        /* still test raw IP path */
        try_connect("freedom-literal", "192.0.2.100", 443);
    }

    char ip2[64];
    int rc = try_dns("urlconfig.api.playstation.com", ip2, sizeof(ip2));
    if (rc == 0) try_connect("sony", ip2, 443);

    char ip3[64];
    try_dns("google.com", ip3, sizeof(ip3));

    fprintf(lg, "=== probe done ===\n");
    fflush(lg);
    fclose(lg);
    return 0;
}
