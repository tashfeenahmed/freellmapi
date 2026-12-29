import fs from 'node:fs';

// Moving a finished temp file over its target, for folders where a rename does
// not work.
//
// The Microsoft Store build runs in an app container that redirects %APPDATA%:
// the file we just wrote lives in the package's private copy of the folder,
// while its neighbours can live in the real one. Windows then refuses the
// rename with EXDEV even though both paths name the same folder (#2560). The
// same happens on a bind mount or an overlay in a container.

function copyInto(source: string, target: string, flags: 'w' | 'wx'): void {
  const content = fs.readFileSync(source);
  const existed = fs.existsSync(target);
  const fd = fs.openSync(target, flags, 0o600);
  try {
    let written = 0;
    while (written < content.length) {
      written += fs.writeSync(fd, content, written, content.length - written);
    }
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    // Half a file is worse than none, but only when it is ours to remove.
    if (!existed) fs.rmSync(target, { force: true });
    throw err;
  }
  fs.closeSync(fd);
}

/**
 * Rename `tmp` to `target`, or copy it when the two are on different devices.
 *
 * With `keepExisting`, the copy refuses to write over a target that appeared in
 * the meantime (EEXIST). The encryption key needs that: overwriting one makes
 * every stored provider key unreadable.
 */
export function moveIntoPlace(tmp: string, target: string, opts: { keepExisting?: boolean } = {}): void {
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
    copyInto(tmp, target, opts.keepExisting ? 'wx' : 'w');
    fs.rmSync(tmp, { force: true });
  }
}
