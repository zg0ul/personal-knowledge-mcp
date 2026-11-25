import { createHash } from 'node:crypto';
import { parseDocument } from 'yaml';
import { frontmatterSchema } from '../schemas/frontmatter.ts';

export type Visibility = 'private' | 'public-candidate' | 'approved-public';
export interface Note {
  id: string;
  path: string;
  title: string;
  body: string;
  revision: string;
  modifiedAt: string;
  byteLength: number;
  type: string;
  visibility: Visibility;
  tags: string[];
  aliases: string[];
  headings: string[];
  links: { target: string; kind: 'wiki' | 'markdown' }[];
  sourceType: string;
  sourceRefs: string[];
  verifiedAt?: string;
  frontmatter: Record<string, unknown>;
  warnings: string[];
}
export const FRONTMATTER_BLOCK = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function parseNote(path: string, bytes: Buffer, modifiedAt: string): Note {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  let body = text;
  let raw: unknown;
  const warnings: string[] = [];
  if (/^---\r?\n/.test(text)) {
    const match = text.match(FRONTMATTER_BLOCK);
    if (!match) warnings.push('invalid_frontmatter');
    else {
      body = text.slice(match[0].length);
      try {
        const doc = parseDocument(match[1], { uniqueKeys: true, strict: true });
        if (doc.errors.length) throw new Error();
        raw = doc.toJS({ maxAliasCount: 20 });
      } catch {
        warnings.push('invalid_frontmatter');
      }
    }
  } else warnings.push('missing_frontmatter');
  const object =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const result = frontmatterSchema.safeParse(object);
  const metadata = result.success ? result.data : undefined;
  if (!metadata && !warnings.length) warnings.push('invalid_metadata');
  const id =
    typeof object.id === 'string' &&
    /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,127}$/u.test(object.id) &&
    !object.id.startsWith('unassigned:')
      ? object.id
      : `unassigned:${sha256(path).slice(0, 24)}`;
  if (id.startsWith('unassigned:')) warnings.push('provisional_id');
  const headings = [...body.matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((m) => m[1]);
  const links: Note['links'] = [];
  for (const m of body.matchAll(/!?\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g))
    links.push({ target: m[1].split('#')[0].trim(), kind: 'wiki' });
  for (const m of body.matchAll(/!?\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) {
    if (!/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(m[1]))
      links.push({ target: m[1].split('#')[0], kind: 'markdown' });
  }
  return {
    id,
    path,
    title: headings[0] ?? path.split('/').at(-1)!.replace(/\.md$/i, ''),
    body,
    revision: sha256(bytes),
    modifiedAt,
    byteLength: bytes.length,
    type: metadata?.type ?? 'general',
    visibility: metadata?.visibility ?? 'private',
    tags: metadata?.tags ?? [],
    aliases:
      metadata && Array.isArray(object.aliases)
        ? object.aliases
            .filter((a): a is string => typeof a === 'string' && a.length <= 200)
            .slice(0, 32)
        : [],
    headings: headings.slice(0, 256),
    links: links.filter((l) => l.target).slice(0, 256),
    sourceType: metadata?.source_type ?? 'unknown',
    sourceRefs: metadata?.source_refs ?? [],
    verifiedAt: metadata?.verified_at,
    frontmatter: metadata ? { ...metadata, id } : {},
    warnings,
  };
}
