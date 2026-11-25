import { AsyncLocalStorage } from 'node:async_hooks';
import { writeSync } from 'node:fs';
import { z } from 'zod';

/** The single identity of a local (stdio) owner and of the instance before a token is verified. */
export const OWNER_CLIENT_ID = 'local-owner';

const tools = [
  'search_notes',
  'read_note',
  'get_related_notes',
  'get_profile_context',
  'propose_note_change',
] as const;
export type ToolName = (typeof tools)[number];
const eventSchema = z.object({
  kind: z.enum(['tool', 'http']),
  action: z.enum([...tools, 'request', 'health', 'auth_rejected']),
  clientId: z.string().min(1).max(100),
  status: z.enum(['started', 'success', 'rejected', 'limited']),
  durationMs: z.number().int().nonnegative().optional(),
  // A short code such as wrong_owner. Never a token, subject or claim value.
  reason: z
    .string()
    .regex(/^[a-z_]{1,32}$/)
    .optional(),
  noteId: z
    .string()
    .regex(/^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,127}$/u)
    .optional(),
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export class Audit {
  healthy = true;
  private sink: (event: Record<string, unknown>) => void;
  constructor(
    sink: (event: Record<string, unknown>) => void = (event) => {
      writeSync(2, JSON.stringify(event) + '\n');
    },
  ) {
    this.sink = sink;
  }
  record(input: unknown) {
    if (!this.healthy) return false;
    try {
      const event = eventSchema.parse(input);
      this.sink({ at: new Date().toISOString(), ...event });
      return true;
    } catch {
      this.healthy = false;
      return false;
    }
  }
}
export class WindowLimit {
  private count = 0;
  private since: number;
  private notified = false;
  private max: number;
  private windowMs: number;
  private now: () => number;
  constructor(max = 120, windowMs = 60000, now = () => performance.now()) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
    this.since = now();
  }
  take() {
    const now = this.now();
    if (now - this.since >= this.windowMs) {
      this.since = now;
      this.count = 0;
      this.notified = false;
    }
    if (this.count < this.max) {
      this.count++;
      return { allowed: true, retryAfter: 0, notice: false };
    }
    const notice = !this.notified;
    this.notified = true;
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((this.windowMs - (now - this.since)) / 1000)),
      notice,
    };
  }
}
export interface Outcome<T> {
  value?: T;
  error?: unknown;
  failed?: boolean;
  limited?: boolean;
  auditUnavailable?: boolean;
}
export class ToolRuntime {
  readonly audit: Audit;
  private readonly instanceId: string;
  private readonly actor = new AsyncLocalStorage<string>();
  private readonly limit: WindowLimit;
  private active = 0;
  private readonly concurrency: number;
  constructor(
    clientId: string,
    audit = new Audit(),
    options: { limit?: number; concurrency?: number; windowMs?: number } = {},
  ) {
    this.instanceId = clientId;
    this.audit = audit;
    this.limit = new WindowLimit(options.limit ?? 60, options.windowMs ?? 60000);
    this.concurrency = options.concurrency ?? 4;
  }
  get clientId() {
    return this.actor.getStore() ?? this.instanceId;
  }
  withClient<T>(clientId: string, action: () => T): T {
    if (!/^oauth:[a-f0-9]{64}$/.test(clientId)) throw new Error('Invalid authenticated actor');
    return this.actor.run(clientId, action);
  }
  get healthy() {
    return this.audit.healthy;
  }
  async run<T>(tool: ToolName, action: () => T | Promise<T>): Promise<Outcome<T>> {
    if (!this.healthy)
      return { error: new Error('Audit unavailable'), failed: true, auditUnavailable: true };
    const admission = this.limit.take();
    if (!admission.allowed || this.active >= this.concurrency) {
      if (admission.allowed || admission.notice)
        this.audit.record({
          kind: 'tool',
          action: tool,
          clientId: this.clientId,
          status: 'limited',
        });
      return { limited: true };
    }
    if (
      !this.audit.record({ kind: 'tool', action: tool, clientId: this.clientId, status: 'started' })
    )
      return { error: new Error('Audit unavailable'), failed: true, auditUnavailable: true };
    this.active++;
    const start = performance.now();
    let value: T | undefined,
      error: unknown,
      failed = false;
    try {
      value = await action();
    } catch (caught) {
      error = caught;
      failed = true;
    } finally {
      this.active--;
    }
    const record: Record<string, unknown> = {
      kind: 'tool',
      action: tool,
      clientId: this.clientId,
      status: failed ? 'rejected' : 'success',
      durationMs: Math.max(0, Math.round(performance.now() - start)),
    };
    if (!failed && value && typeof value === 'object') {
      const result = value as Record<string, unknown>;
      const note = result.noteId ?? result.id;
      if (typeof note === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,127}$/u.test(note))
        record.noteId = note;
      if (typeof result.revision === 'string' && /^[a-f0-9]{64}$/.test(result.revision))
        record.revision = result.revision;
    }
    const recorded = this.audit.record(record);
    return { value, error, failed, ...(!recorded ? { auditUnavailable: true } : {}) };
  }
}
