import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  lstatSync,
  readSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseNote, type Note } from './markdown.ts';

export class Unavailable extends Error {
  constructor() {
    super('Note unavailable');
  }
}
export const MAX_FILE_BYTES = 262144;
const denied = new Set(['secrets', 'credentials', 'node_modules']);
export function safePath(path: string) {
  return (
    path.length <= 1024 &&
    !isAbsolute(path) &&
    !/[\\%\x00-\x1f]/.test(path) &&
    path
      .split('/')
      .every((p) => p && p !== '..' && !p.startsWith('.') && !denied.has(p.toLowerCase())) &&
    /\.md$/i.test(path)
  );
}
export class Vault {
  readonly root: string;
  readonly maxFileBytes = MAX_FILE_BYTES;
  readonly maxNotes = 2000;
  readonly maxTotalBytes = 16 * 1024 * 1024;
  constructor(root: string) {
    const absolute = resolve(root);
    if (lstatSync(absolute).isSymbolicLink() || !lstatSync(absolute).isDirectory())
      throw new Unavailable();
    this.root = realpathSync(absolute);
  }
  read(path: string): Note {
    return this.snapshot(path).note;
  }
  snapshot(path: string): { note: Note; bytes: Buffer } {
    let fd: number | undefined;
    try {
      if (!safePath(path)) throw new Unavailable();
      const full = join(this.root, path);
      const parents = [this.root];
      let current = this.root;
      for (const part of path.split('/').slice(0, -1)) {
        current = join(current, part);
        parents.push(current);
      }
      const before = parents.map((p) => {
        const s = lstatSync(p);
        if (s.isSymbolicLink() || !s.isDirectory()) throw new Unavailable();
        return s;
      });
      const actual = realpathSync(full);
      const rel = relative(this.root, actual);
      if (rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel) || actual !== full)
        throw new Unavailable();
      fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > this.maxFileBytes)
        throw new Unavailable();
      const buffer = Buffer.alloc(this.maxFileBytes + 1);
      let count = 0;
      let n: number;
      while (
        count < buffer.length &&
        (n = readSync(fd, buffer, count, buffer.length - count, null)) > 0
      )
        count += n;
      const after = fstatSync(fd);
      const atPath = lstatSync(full);
      if (
        count > this.maxFileBytes ||
        after.size !== stat.size ||
        after.mtimeMs !== stat.mtimeMs ||
        after.ctimeMs !== stat.ctimeMs ||
        after.ino !== atPath.ino ||
        after.dev !== atPath.dev ||
        atPath.isSymbolicLink() ||
        realpathSync(full) !== full
      )
        throw new Unavailable();
      parents.forEach((p, i) => {
        const s = lstatSync(p);
        if (s.isSymbolicLink() || s.ino !== before[i].ino || s.dev !== before[i].dev)
          throw new Unavailable();
      });
      const bytes = buffer.subarray(0, count);
      return { note: parseNote(path, bytes, stat.mtime.toISOString()), bytes };
    } catch {
      throw new Unavailable();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  scan(): Note[] {
    const notes: Note[] = [];
    let bytes = 0;
    let entries = 0;
    const visit = (directory: string, depth: number) => {
      if (depth > 16) return;
      for (const entry of readdirSync(join(this.root, directory), { withFileTypes: true }).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        if (++entries > 10000) throw new Error('Vault limits exceeded');
        if (
          entry.name.startsWith('.') ||
          denied.has(entry.name.toLowerCase()) ||
          entry.isSymbolicLink()
        )
          continue;
        const path = directory ? `${directory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) visit(path, depth + 1);
        else if (entry.isFile() && /\.md$/i.test(path)) {
          let note: Note;
          try {
            note = this.read(path);
          } catch {
            continue;
          }
          bytes += note.byteLength;
          if (notes.length >= this.maxNotes || bytes > this.maxTotalBytes)
            throw new Error('Vault limits exceeded');
          notes.push(note);
        }
      }
    };
    visit('', 0);
    return notes;
  }
}
