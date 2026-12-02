#define _DARWIN_C_SOURCE
#include <stdio.h>
#include <fcntl.h>


// Both bundles live on the same volume. A failed swap leaves both untouched.
int main(int argc, char **argv) {
    if (argc != 3) return 2;
    if (renameatx_np(AT_FDCWD, argv[1], AT_FDCWD, argv[2], RENAME_SWAP) == 0) return 0;
    perror("swap application bundles");
    return 1;
}
