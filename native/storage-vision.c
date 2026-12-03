/* Apple Vision, loaded at runtime so the minimal command-line SDK can build it. */
#include <dlfcn.h>
#include <objc/runtime.h>
#include <objc/message.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#define S(s) sel_registerName(s)
#define C(s) ((id)objc_getClass(s))
#define M(t, ...) ((t (*)(id,SEL, ##__VA_ARGS__))objc_msgSend)
static id request(const char *kind,const char *file) {
  id str=M(id,const char *)(C("NSString"),S("stringWithUTF8String:"),file);
  if(!str)return NULL;
  id url=M(id,id)(C("NSURL"),S("fileURLWithPath:"),str);
  if(!url)return NULL;
  id opts=M(id)(C("NSDictionary"),S("dictionary"));
  id handler=M(id,id,id)(M(id)(C("VNImageRequestHandler"),S("alloc")),S("initWithURL:options:"),url,opts);
  id req=M(id)(M(id)(C(kind),S("alloc")),S("init"));
  if(!req||!handler){
    if(handler)M(void)(handler,S("release"));
    if(req)M(void)(req,S("release"));
    return NULL;
  }
  if(M(bool,SEL)(req,S("respondsToSelector:"),S("setUsesCPUOnly:")))M(void,bool)(req,S("setUsesCPUOnly:"),true);
  if(!strcmp(kind,"VNRecognizeTextRequest")){
    id zh=M(id,const char *)(C("NSString"),S("stringWithUTF8String:"),"zh-Hans");
    id en=M(id,const char *)(C("NSString"),S("stringWithUTF8String:"),"en-US");
    id langs[]={zh,en};
    M(void,id)(req,S("setRecognitionLanguages:"),M(id,id *,size_t)(C("NSArray"),S("arrayWithObjects:count:"),langs,2));
  }
  id arr=M(id,id)(C("NSArray"),S("arrayWithObject:"),req);
  id results=M(bool,id,id *)(handler,S("performRequests:error:"),arr,NULL)?M(id)(req,S("results")):NULL;
  if(results){M(id)(results,S("retain"));M(void)(results,S("autorelease"));}
  M(void)(handler,S("release"));
  M(void)(req,S("release"));
  return results;
}
static size_t utf8_prefix_len(const char *s, size_t max_bytes){
  size_t len=strlen(s);
  if(len<=max_bytes)return len;
  size_t cut=max_bytes;
  while(cut>0 && (((unsigned char)s[cut] & 0xC0) == 0x80))cut--;
  return cut;
}
static id feature(const char *p) { id r=request("VNGenerateImageFeaturePrintRequest",p);return r?M(id)(r,S("firstObject")):NULL; }
int main(int argc,char **argv){
  if(argc<3||argc>27)return 2;
  if(!dlopen("/System/Library/Frameworks/Vision.framework/Vision",RTLD_NOW|RTLD_LOCAL)||!C("VNImageRequestHandler"))return 4;
  id pool=M(id)(M(id)(C("NSAutoreleasePool"),S("alloc")),S("init"));
  if(!strcmp(argv[1],"ocr")&&argc==3){
    id rows=request("VNRecognizeTextRequest",argv[2]);if(!rows){M(void)(pool,S("drain"));return 5;}
    size_t count=M(size_t)(rows,S("count"));
    for(size_t i=0;i<count&&i<120;i++){
      id row=M(id,size_t)(rows,S("objectAtIndex:"),i);
      id first=M(id)(M(id,size_t)(row,S("topCandidates:"),1),S("firstObject"));
      id str=M(id)(first,S("string"));const char *txt=str?M(const char *)(str,S("UTF8String")):NULL;
      if(txt){size_t n=utf8_prefix_len(txt,512);fwrite(txt,1,n,stdout);putchar('\n');}
    }
  }else if(!strcmp(argv[1],"compare")&&argc>=4){
    id reference=feature(argv[2]);if(!reference){M(void)(pool,S("drain"));return 5;}
    for(int i=3;i<argc;i++){
      id scratch=M(id)(M(id)(C("NSAutoreleasePool"),S("alloc")),S("init"));
      id other=feature(argv[i]);float distance=0;
      if(other&&M(bool,float *,id,id *)(reference,S("computeDistance:toFeaturePrintObservation:error:"),&distance,other,NULL))printf("%.8f\n",distance);
      else puts("unknown");
      M(void)(scratch,S("drain"));
    }
  }else return 2;
  M(void)(pool,S("drain"));return 0;
}
