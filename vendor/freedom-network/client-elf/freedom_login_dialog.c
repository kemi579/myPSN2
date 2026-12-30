// Experimental explicit launch of Sony's genuine NPXS40260 login dialog.
#include <ps5/kernel.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
extern int sceShellCoreUtilLaunchByUri(const char *uri, const char *args);
static void report(int rc) {
    char text[128];
    int len=snprintf(text,sizeof(text),"Freedom native cdlg:loginmgr launch rc=0x%x\n",rc);
    int fd=socket(AF_INET,SOCK_STREAM,0);if(fd<0)return;
    struct sockaddr_in a={0};a.sin_family=AF_INET;a.sin_port=htons(9099);a.sin_addr.s_addr=inet_addr("192.0.2.101");
    if(!connect(fd,(void *)&a,sizeof(a)))(void)send(fd,text,(size_t)len,0);
    close(fd);
}
int main(void) {
    if(((kernel_get_fw_version()>>16)&0xffffU)!=0x1360U){
        static const char msg[]="Freedom: unsupported firmware - 13.60 required\n";
        (void)write(STDERR_FILENO,msg,sizeof(msg)-1);return 1;
    }
    int rc=sceShellCoreUtilLaunchByUri("cdlg:loginmgr","");
    report(rc);
    return rc==0?0:2;
}
