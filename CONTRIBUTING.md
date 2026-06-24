# Contributing to Mythos Reasoning MCP

Thanks for considering a contribution. This project is a small, deterministic verification layer — keep changes focused and reversible.

## Ground rules

1. **Correctness over speed.** If you are not sure, ask first; never fabricate APIs, fields, or behavior.
2. **Minimal change.** Touch only what your task requires. No drive-by refactors or formatting churn.
3. **No new dependencies without discussion.** Open an issue first if you think one is needed.
4. **Tier 0 stays zero-network.** Any change that introduces an implicit network call on the default path will be rejected.
5. **Never request, leak, or store private chain-of-thought.** This is checked by `npm run compliance`.

## Local setup

```bash
npm install
npm run build
npm test
```

The `test` script runs build, smoke, unit, compliance audit, dataset eval, gate eval, and a replay round-trip. CI must stay green.

## Pull request checklist

- [ ] `npm test` passes locally (paste the last line of output in the PR description).
- [ ] New / changed logic has accompanying tests.
- [ ] No new dependencies added without a separate discussion.
- [ ] No private paths, secrets, or API keys committed.
- [ ] README / CHANGELOG updated when public behavior changes.

## Reporting bugs

Open an issue with:

- A minimal reproduction (tool call payload + expected vs. actual response).
- The output of `node -v` and `npm -v`.
- Any relevant log lines from `reports/`.

## Security

Do not file public issues for security reports. See `SECURITY.md` (if present) or contact the maintainer privately.
