# Writing notes

Notes are Markdown files in your private GitHub repo, edited in Obsidian. The server reads them from the checkout; it never rewrites them.

## Frontmatter

`id` and `type` are required. If either is missing or invalid, all other fields (visibility, tags, aliases) are ignored, the note is treated as `general`/`private`, and the server reports an `invalid_metadata` warning. Notes without a valid `id` get a provisional ID derived from the file path (flagged `provisional_id`), which changes if you move the file. Unknown extra fields are allowed.

| Field         | Type                                                                            | Default   |
| ------------- | ------------------------------------------------------------------------------- | --------- |
| `id`          | string, starts with a letter or digit, then letters, digits, `. _ : -`, max 128 | required  |
| `type`        | `profile`, `experience`, `project`, `research`, `decision`, `job`, `general`    | required  |
| `visibility`  | `private`, `public-candidate`, `approved-public`                                | `private` |
| `status`      | free string                                                                     | none      |
| `verified_at` | date `YYYY-MM-DD`                                                               | none      |
| `source_type` | `owner-provided`, `primary-source`, `external-research`, `inferred`, `unknown`  | `unknown` |
| `source_refs` | list of strings                                                                 | `[]`      |
| `tags`        | list of strings                                                                 | `[]`      |
| `aliases`     | list of strings (up to 32, 200 characters each)                                 | `[]`      |

Example:

```markdown
---
id: experience-example-works
type: experience
visibility: public-candidate
source_type: owner-provided
tags: [backend, typescript]
---

# Example Works

Backend engineer, 2022 to 2025. Built the sync service. See [[Projects/Paper Kite]].
```

Invalid frontmatter does not hide the note; it is served as `general`/`private` with a warning.

`[[wikilinks]]` and relative Markdown links feed `get_related_notes`. `example-vault/` has working samples.

## Visibility

All connected apps can read every note; the only person who can sign in is you. `visibility` tells the agent what may appear in its output:

- `private`: background context only. Never in CVs or public text.
- `public-candidate`: fine in drafts you will review.
- `approved-public`: verified; use freely.

This is a convention that agents follow (the bundled skill and the ChatGPT instructions state it), not an access control. Do not store anything in the repo you would not accept an AI provider seeing.

## Suggested layout for CV work

```text
Career/Profile.md
Career/Skills.md
Career/Education.md
Career/Experience/<Company>.md
Projects/<Project>.md
Agent Context/Know Me.md
Agent Context/Preferences.md
Agent Context/Gaps.md
```

`Agent Context/` holds how you like agents to work with you and what facts are still missing (`Gaps.md`). `get_profile_context` uses up to five notes with `type: profile` (alphabetical by path) plus their direct links, so give `Career/Profile.md` and similar notes `type: profile`.

## Limits

2000 notes, 256 KiB per file, 16 MiB total. Only `.md` files are read. Dot-folders (`.git`, `.obsidian`) and symlinks are ignored. `read_note` returns note bodies up to about 48 KB and each tool result is capped at 64 KB; split longer notes. Silently skipped: notes sharing a duplicate `id` are all excluded from the index; folders named `secrets`, `credentials` or `node_modules`, hidden files/folders, symlinks, and paths containing `%`.

## How proposals work

Requires `NOTES_WRITE_TOKEN` and a client that exposes `propose_note_change`.

1. The agent reads the note with `read_note` and gets its `revision`.
2. It calls `propose_note_change` with `path`, the full new body, a short `reason`, and for updates `baseRevision`.
3. The server creates branch `agent/<timestamp>-<random>`, commits the file and opens a PR titled `Agent: create|update <path>`. The body says an AI agent proposed it, names the client, and shows the agent's reason in a code block (untrusted text).
4. You review and merge, or close it. Nothing changes until you merge. After the merge your notes sync within about 90 seconds.

For an update the existing frontmatter is kept unless the new content starts with its own `---` block. A wrong `baseRevision`, or a note that changed since the agent read it, gives `stale`; the agent should re-read and retry. Other errors: `exists` (create over an existing note, or update without `baseRevision`), `unchanged`, `invalid_path`, `too_large`, `rate_limited` (20 per hour) and `proposal_failed`. There is no delete.

## Export what ChatGPT knows about you

Paste this into ChatGPT, then save each file it outputs into your notes repo (review everything before committing):

```text
Export everything you know about me from memory and past chats as Markdown notes for my personal knowledge base. Output one fenced code block per note, each preceded by its file path, using this layout: Career/Profile.md, Career/Skills.md, Career/Education.md, Career/Experience/<Company>.md, Projects/<Project>.md, Agent Context/Know Me.md, Agent Context/Preferences.md.

Each note starts with frontmatter:
---
id: <short-kebab-case-unique-id>
type: profile | experience | project | general
visibility: private
source_type: inferred
source_refs: [chatgpt-memory]
tags: [...]
---

Rules:
- Visibility is private by default. Use public-candidate only for facts that are plainly fine on a CV (employers, titles, skills, public projects). Never use approved-public.
- Link related notes with [[wikilinks]] using their path without .md, for example [[Projects/Some Project]].
- Mark anything you are not sure about with "(unverified)". Do not invent facts or dates.
- Exclude sensitive data: passwords, IDs, health, finances, addresses, phone numbers, and private details about other people.
- Write plain facts, no flattery or marketing language.
- Finish with Agent Context/Gaps.md: a list of important things you could not find (for example missing dates, results, or education details) that I should fill in.
```
