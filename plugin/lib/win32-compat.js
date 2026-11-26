/** Windows compatibility shim: POSIX ownership/permission bits do not exist on win32. */
export const WIN = process.platform === 'win32'
if (WIN && typeof process.getuid !== 'function') {
  process.getuid = () => 0
  process.getgid = () => 0
}
// On win32 stat.uid/gid are always 0 and mode has no owner/other bits, so the group/other
// permission check is meaningless and would falsely fail; skip it there.
export const privateMode = stat => WIN ? false : Boolean(stat.mode & 0o077)
