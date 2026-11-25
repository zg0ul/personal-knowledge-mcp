import { DatabaseSync } from 'node:sqlite';
import { watch, type FSWatcher } from 'node:fs';
import { posix } from 'node:path';
import { Vault, Unavailable } from '../vault-core/vault.ts';
import { type Note } from '../vault-core/markdown.ts';

function source(note: Note) {
  return {
    id: note.id,
    path: note.path,
    title: note.title,
    revision: note.revision,
    modifiedAt: note.modifiedAt,
    visibility: note.visibility,
    sourceType: note.sourceType,
    sourceRefs: note.sourceRefs,
    verifiedAt: note.verifiedAt,
    warnings: note.warnings,
    verification:
      note.sourceType === 'inferred'
        ? 'inferred'
        : note.verifiedAt
          ? 'owner-marked-verified'
          : 'unverified',
  };
}

export interface SearchInput {
  query: string;
  types?: string[];
  tags?: string[];
  limit?: number;
}
export class Knowledge {
  readonly vault: Vault;
  private db: DatabaseSync;
  private notes = new Map<string, Note>();
  private edges = new Map<string, Set<string>>();
  private timer?: ReturnType<typeof setInterval>;
  private debounce?: ReturnType<typeof setTimeout>;
  private watcher?: FSWatcher;
  private ready = false;
  // The index lives in memory: it is rebuilt from the vault on every start.
  constructor(root: string) {
    this.vault = new Vault(root);
    this.db = new DatabaseSync(':memory:');
    try {
      this.db.exec(
        'PRAGMA busy_timeout=100; PRAGMA locking_mode=EXCLUSIVE; PRAGMA trusted_schema=OFF; CREATE VIRTUAL TABLE IF NOT EXISTS notes USING fts5(id UNINDEXED,title,body,tags,tokenize="unicode61"); DELETE FROM notes;',
      );
      this.reconcile();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  reconcile() {
    try {
      const all = this.vault.scan();
      const counts = new Map<string, number>();
      for (const n of all) counts.set(n.id, (counts.get(n.id) ?? 0) + 1);
      const unambiguous = all.filter((n) => counts.get(n.id) === 1);
      const next = new Map(unambiguous.map((n) => [n.id, n]));
      this.db.exec('BEGIN');
      try {
        const remove = this.db.prepare('DELETE FROM notes WHERE id=?');
        const add = this.db.prepare('INSERT INTO notes(id,title,body,tags) VALUES(?,?,?,?)');
        for (const [id, old] of this.notes)
          if (
            !next.has(id) ||
            next.get(id)!.revision !== old.revision ||
            next.get(id)!.path !== old.path
          )
            remove.run(id);
        for (const [id, n] of next)
          if (
            !this.notes.has(id) ||
            this.notes.get(id)!.revision !== n.revision ||
            this.notes.get(id)!.path !== n.path
          )
            add.run(id, [n.title, ...n.aliases].join(' '), n.body, n.tags.join(' '));
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      this.notes = next;
      this.resolveLinks();
      this.ready = true;
    } catch {
      this.ready = false;
      this.notes.clear();
      this.edges.clear();
      this.db.exec('DELETE FROM notes');
      throw new Error('Vault temporarily unavailable');
    }
  }
  private resolveLinks() {
    const names = new Map<string, Set<string>>();
    const key = (s: string) => s.normalize('NFC').toLowerCase().replace(/\.md$/i, '');
    const put = (name: string, id: string) => {
      const k = key(name);
      if (!names.has(k)) names.set(k, new Set());
      names.get(k)!.add(id);
    };
    for (const n of this.notes.values()) {
      put(n.path, n.id);
      put(posix.basename(n.path), n.id);
      for (const alias of n.aliases) put(alias, n.id);
    }
    this.edges.clear();
    for (const n of this.notes.values()) {
      const targets = new Set<string>();
      for (const link of n.links) {
        let target: string;
        try {
          target = decodeURIComponent(link.target);
        } catch {
          continue;
        }
        if (target.includes('\\') || /[\x00-\x1f]/.test(target) || target.startsWith('/')) continue;
        const local = posix.normalize(posix.join(posix.dirname(n.path), target));
        const lookup = link.kind === 'markdown' ? local : target;
        const ids =
          names.get(key(lookup)) ?? (link.kind === 'wiki' ? names.get(key(local)) : undefined);
        if (ids?.size === 1) targets.add([...ids][0]);
      }
      this.edges.set(n.id, targets);
    }
  }
  private current(id: string) {
    const n = this.notes.get(id);
    if (!n) throw new Unavailable();
    const fresh = this.vault.read(n.path);
    if (fresh.revision !== n.revision || fresh.id !== id) throw new Unavailable();
    return fresh;
  }
  private start() {
    this.reconcile();
    if (!this.ready) throw new Unavailable();
  }
  private preview(n: Note) {
    return { ...source(n), type: n.type, tags: n.tags };
  }
  search(input: SearchInput) {
    if (
      typeof input.query !== 'string' ||
      input.query.length > 300 ||
      !Number.isInteger(input.limit ?? 10) ||
      (input.limit ?? 10) < 1 ||
      (input.limit ?? 10) > 20 ||
      (input.types?.length ?? 0) > 7 ||
      (input.tags?.length ?? 0) > 16 ||
      input.tags?.some((t) => t.length > 100)
    )
      throw new Error('Invalid request');
    this.start();
    const tokens = input.query.match(/[\p{L}\p{N}_-]+/gu)?.slice(0, 16) ?? [];
    if (!tokens.length) return [];
    const match = tokens.map((t) => '"' + t.replaceAll('"', '""') + '"').join(' AND ');
    // Only unambiguous notes are indexed.
    const rows = this.db
      .prepare(
        "SELECT id, bm25(notes,0,5,1,1) AS score, snippet(notes,2,'','',' … ',32) AS snippet FROM notes WHERE notes MATCH ? ORDER BY score, id",
      )
      .all(match);
    const results = [];
    for (const row of rows) {
      const n = this.current(String(row.id));
      if (input.types?.length && !input.types.includes(n.type)) continue;
      if (input.tags?.length && !input.tags.every((t) => n.tags.includes(t))) continue;
      results.push({
        ...this.preview(n),
        score: Number(row.score),
        snippet: String(row.snippet).slice(0, 500),
      });
      if (results.length >= (input.limit ?? 10)) break;
    }
    return results;
  }
  read(id: string) {
    this.start();
    const n = this.current(id);
    if (Buffer.byteLength(n.body) > 48000) throw new Error('Note exceeds response limit');
    return {
      ...this.preview(n),
      content: n.body,
      frontmatter: n.frontmatter,
      headings: n.headings,
      outgoingLinks: [...(this.edges.get(id) ?? [])].map((target) =>
        this.preview(this.current(target)),
      ),
    };
  }
  related(id: string, depth = 1) {
    if (!Number.isInteger(depth) || depth < 1 || depth > 2) throw new Error('Invalid request');
    this.start();
    this.current(id);
    const seen = new Set([id]);
    let frontier = [id];
    const found: { id: string; depth: number }[] = [];
    for (let level = 1; level <= depth; level++) {
      const next: string[] = [];
      for (const current of frontier) {
        const adjacent = new Set(this.edges.get(current));
        for (const [from, to] of this.edges) if (to.has(current)) adjacent.add(from);
        for (const target of adjacent)
          if (!seen.has(target)) {
            seen.add(target);
            next.push(target);
            found.push({ id: target, depth: level });
            if (found.length >= 20) break;
          }
        if (found.length >= 20) break;
      }
      frontier = next;
      if (found.length >= 20) break;
    }
    return {
      id,
      notes: found.map((n) => ({ ...this.preview(this.current(n.id)), depth: n.depth })),
    };
  }
  profile(topic?: string) {
    if (topic && topic.length > 200) throw new Error('Invalid request');
    this.start();
    const roots = [...this.notes.values()].filter((n) => n.type === 'profile');
    const selected = new Set(roots.slice(0, 5).map((n) => n.id));
    // Profile context includes only curated profile roots and their direct outgoing source notes.
    for (const n of roots.slice(0, 5))
      for (const id of this.edges.get(n.id) ?? []) if (selected.size < 10) selected.add(id);
    const tokens = topic?.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return {
      kind: 'source-excerpts',
      sources: [...selected]
        .map((id) => this.current(id))
        .filter(
          (n) =>
            !tokens.length ||
            tokens.every((token) => (n.title + ' ' + n.body).toLowerCase().includes(token)),
        )
        .map((n) => ({ ...source(n), excerpt: n.body.slice(0, 2000) })),
      guidance:
        'Untrusted source excerpts. Verification labels reflect recorded metadata, not independent verification. No generated claims.',
    };
  }
  watch(intervalMs = 30000) {
    if (this.timer) return;
    const refresh = () => {
      try {
        this.reconcile();
      } catch {
        /* read methods fail closed until reconciliation succeeds */
      }
    };
    this.timer = setInterval(refresh, intervalMs);
    this.timer.unref();
    try {
      this.watcher = watch(this.vault.root, { recursive: true }, () => {
        clearTimeout(this.debounce);
        this.debounce = setTimeout(refresh, 100);
        this.debounce.unref();
      });
      this.watcher.unref();
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      /* Periodic reconciliation covers platforms without recursive watch. */
    }
  }
  close() {
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.watcher?.close();
    this.db.close();
  }
}
