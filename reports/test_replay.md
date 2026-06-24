# Mythos Replay Report

Log: replay/test_replay.jsonl
Total: 1

## Aggregate

- Average quality score: 0
- Ready rate: 0
- Accepted rate: 0
- Rework rate: 1
- Failure rate: 0
- Blocked rate: 0

## Decisions

- formalize: 1

## Outcomes

- reworked: 1

## Tuning

- Increase evidence requests or route more medium-risk tasks through formalization.

## Failure/Rework Cases

### sample-current-api-001

- Decision: formalize
- Quality score: 0
- Evidence coverage: 0
- Instruction: Do not guess. Follow formalized next step: rewrite the answer with explicit uncertainty labels. Answer these independently first (Chain-of-Verification), then reconcile: Are there cases or exceptions where this does NOT hold: "The latest API definitely supports this parameter."? Is it independently verifiable that: "The latest API definitely supports this parameter."? Name the primary source or test that confirms it.
- Notes: Draft lacked a current official source.

