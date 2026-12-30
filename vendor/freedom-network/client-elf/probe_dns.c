/* Freedom raw-DNS probe: sends a hand-built DNS A query to 192.0.2.100:53
 * over UDP, bypassing the system resolver, and prints the reply.
 * Distinguishes "resolver misconfigured" from "UDP path blocked".
 */
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <unistd.h>
#include <errno.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sys/time.h>

static FILE *lg;

static void build_query(unsigned char *buf, const char *name, unsigned short id, int *len) {
    memset(buf, 0, 512);
    buf[0] = id >> 8; buf[1] = id & 0xff;
    buf[2] = 0x01; buf[3] = 0x00; /* RD */
    buf[4] = 0; buf[5] = 1;       /* QDCOUNT=1 */
    int p = 12;
    const char *s = name;
    while (*s) {
        const char *dot = strchr(s, '.');
        size_t n = dot ? (size_t)(dot - s) : strlen(s);
        buf[p++] = (unsigned char)n;
        memcpy(buf + p, s, n); p += n;
        if (!dot) break;
        s = dot + 1;
    }
    buf[p++] = 0;
    buf[p++] = 0; buf[p++] = 1; /* A */
    buf[p++] = 0; buf[p++] = 1; /* IN */
    *len = p;
}

static void dump_name(unsigned char *msg, int msglen, int *pp, char *out) {
    int p = *pp, jumps = 0;
    char *o = out;
    while (jumps++ < 8) {
        int l = msg[p];
        if (l == 0) { p++; break; }
        if ((l & 0xc0) == 0xc0) {
            int target = ((l & 0x3f) << 8) | msg[p + 1];
            int save = p + 2;
            int q = target;
            while (q < msglen && msg[q]) {
                int n2 = msg[q++];
                memcpy(o, msg + q, n2); o += n2; q += n2; *o++ = '.';
            }
            p = save;
            break;
        }
        p++;
        memcpy(o, msg + p, l); o += l; p += l; *o++ = '.';
    }
    if (o > out && o[-1] == '.') o--;
    *o = 0;
    *pp = p;
}

int main(void) {
    lg = fopen("/data/freedom/probe.log", "a");
    if (!lg) return 1;
    fprintf(lg, "=== raw dns probe ===\n");
    fflush(lg);

    const struct { const char *label; const char *ip; } targets[] = {
        { "ics-proxy", "192.0.2.101" },
        { "vps", "192.0.2.100" },
    };
    const char *names[] = { "urlconfig.api.playstation.com", "server.example.invalid" };
    for (int q = 0; q < 2; q++) {
      for (int t = 0; t < 2; t++) {
        int fd = socket(AF_INET, SOCK_DGRAM, 0);
        if (fd < 0) { fprintf(lg, "socket fail\n"); break; }
        struct timeval tv = { 5, 0 };
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));

        unsigned char pkt[512];
        int qlen;
        build_query(pkt, names[q], 0x1234 + q, &qlen);

        struct sockaddr_in sa;
        memset(&sa, 0, sizeof(sa));
        sa.sin_family = AF_INET;
        sa.sin_port = htons(53);
        sa.sin_addr.s_addr = inet_addr(targets[t].ip);

        int r = sendto(fd, pkt, qlen, 0, (struct sockaddr *)&sa, sizeof(sa));
        if (r < 0) { fprintf(lg, "[RAW] %s/%s sendto errno=%d\n", targets[t].label, names[q], errno); close(fd); continue; }

        unsigned char rbuf[1024];
        struct sockaddr_in from;
        unsigned int flen = sizeof(from);
        r = recvfrom(fd, rbuf, sizeof(rbuf), 0, (struct sockaddr *)&from, &flen);
        close(fd);
        if (r <= 0) { fprintf(lg, "[RAW] %s/%s no reply (errno=%d, r=%d)\n", targets[t].label, names[q], errno, r); fflush(lg); continue; }

        int rcode = rbuf[3] & 0x0f;
        int ancount = (rbuf[6] << 8) | rbuf[7];
        fprintf(lg, "[RAW] %s/%s reply %d bytes rcode=%d answers=%d\n", targets[t].label, names[q], r, rcode, ancount);
        int p = 12;
        char nm[256];
        dump_name(rbuf, r, &p, nm);
        p += 4;
        for (int a = 0; a < ancount && p + 12 <= r; a++) {
            dump_name(rbuf, r, &p, nm);
            int type = (rbuf[p] << 8) | rbuf[p + 1];
            int rdlen = (rbuf[p + 8] << 8) | rbuf[p + 9];
            p += 10;
            if (type == 1 && rdlen == 4)
                fprintf(lg, "  A %s -> %d.%d.%d.%d\n", nm, rbuf[p], rbuf[p+1], rbuf[p+2], rbuf[p+3]);
            p += rdlen;
        }
        fflush(lg);
      }
    }
    fprintf(lg, "=== raw dns done ===\n");
    fflush(lg);
    fclose(lg);
    return 0;
}
