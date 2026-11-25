# Rules for AI coding agents and contributors

- Run `pnpm check` (format check, typecheck, tests) before calling work done. Run `pnpm format` first if Prettier complains.
- Style: one statement per line, descriptive names, small functions with one job, a typed options object instead of positional placeholders. Prettier 3.10.1, single quotes, print width 100. No unrelated repository-wide formatting churn.
- Never log secrets, tokens or note bodies. Log fixed reason codes only.
- Keep security checks explicit (token audience, owner subject, path safety, size limits). Do not hide them behind abstractions to shorten a function.
- Preserve literal note bytes; the server never rewrites notes.
- Tests use `example-vault/` and synthetic tokens. Never put real notes, real domains or real credentials in tests, docs or fixtures.
- Do not run git write commands (commit, push) unless the owner asks.
