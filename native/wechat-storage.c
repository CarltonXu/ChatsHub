#include <sys/stat.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>

static void stamp(const struct stat *s, char *out, size_t len, int full){
  long long m=(long long)s->st_mtimespec.tv_sec*1000000000LL+s->st_mtimespec.tv_nsec;
  long long c=(long long)s->st_ctimespec.tv_sec*1000000000LL+s->st_ctimespec.tv_nsec;
  if(full)snprintf(out,len,"%llu:%llu:%lld:%lld:%lld:%llu",(unsigned long long)s->st_dev,(unsigned long long)s->st_ino,(long long)s->st_size,m,c,(unsigned long long)s->st_nlink);
  else snprintf(out,len,"%llu:%llu:%lld:%lld:%llu",(unsigned long long)s->st_dev,(unsigned long long)s->st_ino,(long long)s->st_size,m,(unsigned long long)s->st_nlink);
}
static int identity_matches(const struct stat *s,const char *expected){
  char key[64];
  int length=snprintf(key,sizeof(key),"%llu:%llu:",(unsigned long long)s->st_dev,(unsigned long long)s->st_ino);
  return length>0 && (size_t)length<sizeof(key) && !strncmp(expected,key,(size_t)length);
}
int main(int argc, const char **argv){
  if(argc!=5) return 2;
  int restore=!strcmp(argv[1],"restore");
  if(!restore && strcmp(argv[1],"stage"))return 2;
  const char *name=argv[2], *dest=name;
  if(!*name||strchr(name,'/')||!strcmp(name,".")||!strcmp(name,".."))return 2;
  /* Electron opens and verifies the directories once and passes the handles.
     Never re-walk user directories from / in the helper. */
  const int folder=3, hold=4;
  struct stat s,h;
  char mark[200],after[200];
  const char *result="path_changed";
  if(fstat(folder,&s)<0||!S_ISDIR(s.st_mode)){result="source_dir_changed";goto end;}
  if(fstat(hold,&h)<0||!S_ISDIR(h.st_mode)){result="temp_dir_changed";goto end;}
  if(h.st_uid!=geteuid()||(h.st_mode&0077)){result="temp_dir_unsafe";goto end;}
  if(s.st_dev!=h.st_dev){result="different_volume";goto end;}
  int from=restore?hold:folder, to=restore?folder:hold;
  if(fstatat(from,name,&s,AT_SYMLINK_NOFOLLOW)<0){
    result=errno==ENOENT?"file_missing":errno==EACCES||errno==EPERM?"stage_access":"path_changed";
    goto end;
  }
  if(!S_ISREG(s.st_mode)){result="file_type_changed";goto end;}
  if(s.st_nlink!=1){result="hardlink";goto end;}
  stamp(&s,mark,sizeof(mark),1);
  /* A writer may finish writing after staging. Return that same inode without
     replacing the original path if WeChat has already created a new file. */
  if(restore?!identity_matches(&s,argv[3]):strcmp(mark,argv[3])){result="file_changed";goto end;}
  if(renameatx_np(from,name,to,dest,RENAME_EXCL)<0){
    result=errno==EXDEV?"different_volume":errno==EEXIST?"destination_exists":errno==ENOENT?"file_missing":
      errno==EACCES||errno==EPERM?"stage_access":errno==EROFS?"stage_readonly":errno==EBUSY||errno==ETXTBSY?"stage_busy":"move_failed";
    goto end;
  }
  if(fstatat(to,dest,&s,AT_SYMLINK_NOFOLLOW)<0 || !S_ISREG(s.st_mode)) { result="recovery_needed";goto end; }
  stamp(&s,after,sizeof(after),0);
  if(s.st_nlink!=1 || (restore?!identity_matches(&s,argv[3]):strcmp(after,argv[4]))){
    result=renameatx_np(to,dest,from,name,RENAME_EXCL)==0?"file_changed":"recovery_needed";
    goto end;
  }
  fsync(from);fsync(to);result="ok";
end:
  puts(result);return 0;
}
