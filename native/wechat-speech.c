/* Only the system on-device recognizer is allowed. No microphone is opened. */
#include <dlfcn.h>
#include <objc/runtime.h>
#include <objc/message.h>
#include <dispatch/dispatch.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define SEL_(s) sel_registerName(s)
#define CLS(s) ((id)objc_getClass(s))
#define SEND(t, ...) ((t (*)(id,SEL, ##__VA_ARGS__))objc_msgSend)
static void result(const char *s, int status){
  if(s) fprintf(stdout,"%s",s);
  fflush(stdout);exit(status);
}
static void recognize(const char *file){
  id pool=SEND(id)(SEND(id)(CLS("NSAutoreleasePool"),SEL_("alloc")),SEL_("init"));
  id locale=SEND(id)(CLS("NSLocale"),SEL_("alloc"));
  id language=SEND(id,const char *)(CLS("NSString"),SEL_("stringWithUTF8String:"),"zh-CN");
  if(!language)result(NULL,5);
  locale=SEND(id,id)(locale,SEL_("initWithLocaleIdentifier:"),language);
  id recognizer=SEND(id)(CLS("SFSpeechRecognizer"),SEL_("alloc"));
  recognizer=SEND(id,id)(recognizer,SEL_("initWithLocale:"),locale);
  if(!recognizer || !SEND(bool,SEL)(recognizer,SEL_("respondsToSelector:"),SEL_("supportsOnDeviceRecognition")) ||
     !SEND(bool)(recognizer,SEL_("supportsOnDeviceRecognition")))result(NULL,4);
  id string=SEND(id,const char *)(CLS("NSString"),SEL_("stringWithUTF8String:"),file);
  if(!string)result(NULL,2);
  id url=SEND(id,id)(CLS("NSURL"),SEL_("fileURLWithPath:"),string);
  if(!url)result(NULL,2);
  id request=SEND(id)(CLS("SFSpeechURLRecognitionRequest"),SEL_("alloc"));
  request=SEND(id,id)(request,SEL_("initWithURL:"),url);
  if(!request || !SEND(bool,SEL)(request,SEL_("respondsToSelector:"),SEL_("setRequiresOnDeviceRecognition:")))result(NULL,4);
  SEND(void,bool)(request,SEL_("setRequiresOnDeviceRecognition:"),true);
  SEND(void,bool)(request,SEL_("setShouldReportPartialResults:"),false);
  id task=SEND(id,id,void (^)(id,id))(recognizer,SEL_("recognitionTaskWithRequest:resultHandler:"),request,^(id r,id err){
    if(r && SEND(bool)(r,SEL_("isFinal"))){
      id best=SEND(id)(r,SEL_("bestTranscription"));
      id text=SEND(id)(best,SEL_("formattedString"));
      const char *value=text?SEND(const char *)(text,SEL_("UTF8String")):NULL;
      result(value&&strlen(value)<=16000?value:NULL,value&&*value&&strlen(value)<=16000?0:5);
    }
    if(err)result(NULL,5);
  });
  SEND(void)(pool,SEL_("drain"));
  if(!task)result(NULL,5);
}
int main(int argc,char **argv){
  if(argc!=2 || argv[1][0]!='/')return 2;
  if(!dlopen("/System/Library/Frameworks/Speech.framework/Speech",RTLD_NOW|RTLD_LOCAL)||!CLS("SFSpeechRecognizer"))return 4;
  id pool=SEND(id)(SEND(id)(CLS("NSAutoreleasePool"),SEL_("alloc")),SEL_("init"));
  long state=SEND(long)(CLS("SFSpeechRecognizer"),SEL_("authorizationStatus"));
  const char *file=argv[1];
  if(state==3)dispatch_async(dispatch_get_main_queue(),^{recognize(file);});
  else if(state==0)SEND(void,void (^)(long))(CLS("SFSpeechRecognizer"),SEL_("requestAuthorization:"),^(long granted){
    if(granted!=3)result(NULL,3);
    dispatch_async(dispatch_get_main_queue(),^{recognize(file);});
  });
  else{SEND(void)(pool,SEL_("drain"));return 3;}
  SEND(void)(pool,SEL_("drain"));
  dispatch_main();
  return 5;
}
