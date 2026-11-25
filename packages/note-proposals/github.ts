import { randomBytes } from 'node:crypto';
import { WindowLimit } from '../operations/runtime.ts';
import { FRONTMATTER_BLOCK, sha256 } from '../vault-core/markdown.ts';
import { MAX_FILE_BYTES, safePath } from '../vault-core/vault.ts';

export type ProposalErrorCode =
  | 'proposal_failed'
  | 'invalid_path'
  | 'too_large'
  | 'unchanged'
  | 'rate_limited'
  | 'stale'
  | 'exists';

/** Only the code reaches the agent. Never put tokens or GitHub response text in here. */
export class ProposalError extends Error {
  readonly code: ProposalErrorCode;
  constructor(code: ProposalErrorCode) {
    super(code);
    this.code = code;
  }
}

export interface NoteProposerOptions {
  repo: string;
  token: string;
  branch: string;
  /** Tests only. Production always uses api.github.com. */
  apiBaseUrl?: string;
  now?: () => Date;
}

export interface NoteProposal {
  path: string;
  /** The note body as read_note returns it. Frontmatter is kept from the existing file. */
  content: string;
  /** Revision from read_note. Required to update an existing note, absent to create one. */
  baseRevision?: string;
  reason: string;
  actor: string;
}

export interface NoteProposalResult {
  pullRequestUrl: string;
  branch: string;
  path: string;
  action: 'create' | 'update';
}

const GITHUB_API = 'https://api.github.com';
const GITHUB_REPO_URL =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,100}$/;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_PROPOSALS_PER_HOUR = 20;
const ONE_HOUR_MS = 60 * 60 * 1000;

/** Returns "owner/repo" for https://github.com/<owner>/<repo>(.git), or undefined for anything else. */
export function repoFromGithubUrl(url: string): string | undefined {
  const match = GITHUB_REPO_URL.exec(url);
  if (!match) return undefined;
  const [, owner, repo] = match;
  const isDotSegment = [owner, repo].some((segment) => segment === '.' || segment === '..');
  return isDotSegment ? undefined : `${owner}/${repo}`;
}

export function isValidBranchName(branch: string): boolean {
  return BRANCH_PATTERN.test(branch) && !branch.includes('..');
}

interface GithubReply {
  status: number;
  body: Record<string, unknown>;
}

export class NoteProposer {
  private readonly options: Required<NoteProposerOptions>;
  private readonly limit = new WindowLimit(MAX_PROPOSALS_PER_HOUR, ONE_HOUR_MS);

  constructor(options: NoteProposerOptions) {
    this.options = {
      apiBaseUrl: GITHUB_API,
      now: () => new Date(),
      ...options,
    };
  }

  async propose(proposal: NoteProposal): Promise<NoteProposalResult> {
    if (!isProposablePath(proposal.path)) throw new ProposalError('invalid_path');
    const bodyBytes = Buffer.from(proposal.content, 'utf8');
    if (bodyBytes.length > MAX_FILE_BYTES) throw new ProposalError('too_large');
    // ponytail: fixed window, not sliding. Upgrade only if bursts at window edges matter.
    if (!this.limit.take().allowed) throw new ProposalError('rate_limited');

    const headSha = await this.baseBranchSha();
    const existing = await this.existingFile(proposal.path, headSha);
    const bytes = this.newFileBytes(proposal, existing?.content);
    if (bytes.length > MAX_FILE_BYTES) throw new ProposalError('too_large');
    if (existing && existing.content.equals(bytes)) throw new ProposalError('unchanged');

    const action = existing ? 'update' : 'create';
    const branch = this.newBranchName();
    try {
      await this.createBranch(branch, headSha);
      await this.commitFile({
        proposal,
        bytes,
        branch,
        action,
        existingSha: existing?.sha,
      });
      const pullRequestUrl = await this.openPullRequest({
        proposal,
        branch,
        action,
      });
      return { pullRequestUrl, branch, path: proposal.path, action };
    } catch {
      await this.deleteBranchQuietly(branch);
      throw new ProposalError('proposal_failed');
    }
  }

  /** Enforces create-versus-update rules, then builds the exact bytes to commit. */
  private newFileBytes(proposal: NoteProposal, existingBytes?: Buffer) {
    if (!existingBytes) {
      if (proposal.baseRevision) throw new ProposalError('stale');
      return Buffer.from(proposal.content, 'utf8');
    }
    if (!proposal.baseRevision) throw new ProposalError('exists');
    if (proposal.baseRevision !== sha256(existingBytes)) throw new ProposalError('stale');
    const existingText = decodeUtf8(existingBytes);
    const hasOwnFrontmatter = FRONTMATTER_BLOCK.test(proposal.content);
    if (hasOwnFrontmatter) return Buffer.from(proposal.content, 'utf8');
    return Buffer.from(rawFrontmatter(existingText) + proposal.content, 'utf8');
  }

  private repoUrl(suffix: string) {
    return `${this.options.apiBaseUrl}/repos/${this.options.repo}/${suffix}`;
  }

  private encodePath(path: string) {
    return path.split('/').map(encodeURIComponent).join('/');
  }

  private newBranchName() {
    const stamp = this.options
      .now()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, '');
    const compact = stamp.replace('T', '-');
    return `agent/${compact}-${randomBytes(3).toString('hex')}`;
  }

  private async baseBranchSha() {
    const reply = await this.github(
      'GET',
      this.repoUrl(`git/ref/heads/${this.encodePath(this.options.branch)}`),
    );
    const object = reply.body.object as { sha?: unknown } | undefined;
    if (reply.status !== 200 || typeof object?.sha !== 'string') {
      throw new ProposalError('proposal_failed');
    }
    return object.sha;
  }

  private async existingFile(path: string, headSha: string) {
    const url = this.repoUrl(`contents/${this.encodePath(path)}?ref=${headSha}`);
    const reply = await this.github('GET', url);
    if (reply.status === 404) return undefined;
    const { sha, content, type } = reply.body;
    const isFile = type === 'file' && typeof sha === 'string' && typeof content === 'string';
    if (reply.status !== 200 || !isFile) throw new ProposalError('proposal_failed');
    return { sha, content: Buffer.from(content, 'base64') };
  }

  private async createBranch(branch: string, sha: string) {
    const reply = await this.github('POST', this.repoUrl('git/refs'), {
      ref: `refs/heads/${branch}`,
      sha,
    });
    if (reply.status !== 201) throw new ProposalError('proposal_failed');
  }

  private async commitFile(commit: {
    proposal: NoteProposal;
    bytes: Buffer;
    branch: string;
    action: 'create' | 'update';
    existingSha?: string;
  }) {
    const verb = commit.action === 'create' ? 'Create' : 'Update';
    const reply = await this.github(
      'PUT',
      this.repoUrl(`contents/${this.encodePath(commit.proposal.path)}`),
      {
        message: `${verb} ${commit.proposal.path}`,
        content: commit.bytes.toString('base64'),
        branch: commit.branch,
        ...(commit.existingSha ? { sha: commit.existingSha } : {}),
      },
    );
    if (reply.status !== 200 && reply.status !== 201) throw new ProposalError('proposal_failed');
  }

  private async deleteBranchQuietly(branch: string) {
    try {
      await this.github('DELETE', this.repoUrl(`git/refs/heads/${this.encodePath(branch)}`));
    } catch {
      // Best effort: the owner can delete a leftover agent/* branch by hand.
    }
  }

  private async openPullRequest(pull: {
    proposal: NoteProposal;
    branch: string;
    action: 'create' | 'update';
  }) {
    const reply = await this.github('POST', this.repoUrl('pulls'), {
      title: `Agent: ${pull.action} ${pull.proposal.path}`,
      head: pull.branch,
      base: this.options.branch,
      body: pullRequestBody(pull.proposal),
    });
    const url = reply.body.html_url;
    if (reply.status !== 201 || typeof url !== 'string') throw new ProposalError('proposal_failed');
    return url;
  }

  /** The only place the token is used, and only toward the configured API base URL. */
  private async github(method: string, url: string, payload?: unknown): Promise<GithubReply> {
    try {
      const response = await fetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${this.options.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'personal-knowledge-mcp',
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      const parsed: unknown = await response.json().catch(() => ({}));
      const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      return { status: response.status, body: body as Record<string, unknown> };
    } catch {
      throw new ProposalError('proposal_failed');
    }
  }
}

const BIDI_AND_INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const WINDOWS_RESERVED = /[:*?"<>|]/;

/** Proposal-only path policy: the vault rules plus names that are unsafe to review or check out. */
function isProposablePath(path: string) {
  if (!safePath(path)) return false;
  return ![BIDI_AND_INVISIBLE, CONTROL_CHARACTERS, WINDOWS_RESERVED].some((bad) => bad.test(path));
}

function decodeUtf8(bytes: Buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ProposalError('proposal_failed');
  }
}

/** The existing file's leading BOM and frontmatter block, byte-for-byte; empty if it has none. */
function rawFrontmatter(text: string) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const block = text.slice(bom.length).match(FRONTMATTER_BLOCK);
  return bom + (block ? block[0] : '');
}

function fenceFor(text: string) {
  const longestRun = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
  return '`'.repeat(Math.max(3, longestRun + 1));
}

function pullRequestBody(proposal: NoteProposal) {
  // Trusted lines come first; the agent's text is confined to a code block, which also stops
  // mentions and Markdown or HTML from rendering as if the server wrote them.
  const fence = fenceFor(proposal.reason);
  return [
    'This change was proposed by an AI agent through the knowledge MCP server. Review it before merging.',
    '',
    `Proposed by client: \`${proposal.actor}\``,
    '',
    'Reason given by the agent (untrusted text):',
    '',
    fence,
    proposal.reason,
    fence,
  ].join('\n');
}
