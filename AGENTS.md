# Agent Guardrails

## Workspace
- Use any local working directory; the project does not assume a fixed path.
- If your working directory sits inside a cloud-synced folder (OneDrive / Dropbox / etc.), prefer small patches and verify file integrity after edits — concurrent sync can truncate files mid-write.

## Completion Gate
- A generated `dist/` directory is not proof of success.
- TypeScript must keep `"noEmitOnError": true` so compile errors cannot produce misleading output.
- For gate/eval work, "done" means `npm run eval:gate` has run successfully and produced passing metrics.
- For repository work, "done" means the relevant test command has run successfully.
- Do not claim completion from edited files, emitted artifacts, or partial checks.

## Reporting
- Report the exact verification command and key result.
- If verification did not run, state that the work is unverified.
