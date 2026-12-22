import { chmodSync, constants, copyFileSync, symlinkSync } from 'node:fs';

// The destination must be in a fresh, gateway-owned directory. macOS may
// report the same path for every hard link to one inode. APFS clones keep
// the executable names independent without copying all the data blocks.
export function createExecutable(source: string, file: string) {
  if (process.platform === 'linux') {
    symlinkSync(source, file);
  } else {
    copyFileSync(source, file, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    chmodSync(file, 0o500);
  }
}
