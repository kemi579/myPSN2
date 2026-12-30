// Read-only native dialog launcher symbol discovery.
#include <ps5/kernel.h>
#include <ps5/mdbg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#include <sys/user.h>
static pid_t find_pid(const char *name) {
    int mib[4]={CTL_KERN,KERN_PROC,KERN_PROC_PROC,0}; size_t len=0;
    if(sysctl(mib,4,NULL,&len,NULL,0)||!len)return -1;
    len+=len/4; uint8_t *b=malloc(len); if(!b)return -1; pid_t p=-1;
    if(!sysctl(mib,4,b,&len,NULL,0)) for(size_t o=0;o+sizeof(struct kinfo_proc)<=len;){
        struct kinfo_proc *k=(void *)(b+o); if(k->ki_structsize<=0)break;
        if(!strcmp(k->ki_comm,name)){p=k->ki_pid;break;} o+=k->ki_structsize;
    }
    free(b);
    return p;
}
int main(void) {
    if(((kernel_get_fw_version()>>16)&0xffffU)!=0x1360U)return 1;
    FILE *f=fopen("/data/freedom/native_launch_probe.log","w"); if(!f)return 2;
    static const char *mods[]={"libSceShellCoreUtil.sprx","libSceShellUIUtil.sprx","libSceSystemService.sprx","libSceCdlg.sprx","libSceCommonDialog.sprx",NULL};
    static const char *syms[]={"sceShellCoreUtilLaunchByUri","sceShellCoreUtilLaunchByUri2","sceShellUIUtilLaunchByUri","sceSystemServiceLaunchApp","sceSystemServiceLaunchByUri","sceShellCoreUtilLaunchApp","sceShellUIUtilLaunchApp","sceCdlgLaunch","sceCdlgLaunchDialog","sceCdlgOpen",NULL};
    static const char *procs[]={"SceShellCore","SceShellUI"};
    for(int p=0;p<2;p++){pid_t pid=find_pid(procs[p]);fprintf(f,"%s pid=%d\n",procs[p],pid);
        for(int m=0;mods[m];m++){uint32_t h=0;if(pid<=0||kernel_dynlib_handle(pid,mods[m],&h))continue;fprintf(f," module %s\n",mods[m]);
            for(int s=0;syms[s];s++){
                intptr_t a=kernel_dynlib_dlsym(pid,h,syms[s]);
                if(a>0){
                    fprintf(f,"  %s = 0x%llx\n",syms[s],(unsigned long long)a);
                    uint8_t code[96]={0};
                    if(mdbg_copyout(pid,a,code,sizeof(code))==0){
                        for(int i=0;i<96;i++)fprintf(f,"%02x%s",code[i],i%16==15?"\n":" ");
                    }
                }
            }
        }
    } fclose(f);
    int fd=socket(AF_INET,SOCK_STREAM,0);struct sockaddr_in a={0};a.sin_family=AF_INET;a.sin_port=htons(9099);a.sin_addr.s_addr=inet_addr("192.0.2.101");
    if(fd>=0&&!connect(fd,(void *)&a,sizeof(a))){f=fopen("/data/freedom/native_launch_probe.log","r");char b[512];size_t n;while((n=fread(b,1,sizeof(b),f)))send(fd,b,n,0);fclose(f);}if(fd>=0)close(fd);return 0;
}
