# Changelog

## v0.6.0

- Added `mythos_check_provenance` and `mythos_route`, expanding the public verification surface from 17 tools to 19.
- Added labeled gate evaluation with precision, recall, false-block rate, F1, claim-level recall, and Tier 1 mock delta reports.
- Fixed judge verdict alignment by claim id/text and added projected cost ceilings before Anthropic judge calls.

## v0.5.0

- Focused Mythos on the verification gate: removed 8 agent-runtime modules and 9 public tools, reducing the public surface from 26 tools to 17.
