import { z } from 'zod';

/** Metadata contract only; this is not authorization or publication approval. */
export const frontmatterSchema = z
  .object({
    id: z.string().min(1),
    type: z.enum(['profile', 'experience', 'project', 'research', 'decision', 'job', 'general']),
    visibility: z.enum(['private', 'public-candidate', 'approved-public']).default('private'),
    status: z.string().optional(),
    verified_at: z.iso.date().optional(),
    source_type: z
      .enum(['owner-provided', 'primary-source', 'external-research', 'inferred', 'unknown'])
      .default('unknown'),
    source_refs: z.array(z.string()).default([]),
    tags: z.array(z.string()).default([]),
  })
  .passthrough();
export type Frontmatter = z.infer<typeof frontmatterSchema>;
