# Mythos Evaluation: real-tasks-sample

Source: datasets/real_tasks.sample.json
Sample count: 5

## Aggregate

| Metric | Baseline | Mythos | Delta |
| --- | ---: | ---: | ---: |
| Evidence coverage | 0 | 0.6 | 0.6 |
| Unsupported claims | 7 | 0 | -7 |
| Quality score | 0 | 52 | 52 |
| Contradictions | 1 | 0 | -1 |

## Samples

### outlook-project-review-001

Task: Review the Outlook auto-register project and identify reliability risks.

- Evidence coverage: baseline 0, Mythos 1
- Unsupported claims: baseline 2, Mythos 0
- Quality score: baseline 0, Mythos 96, delta 96

### mcp-design-001

Task: Design an MCP workflow that reduces hallucinated facts.

- Evidence coverage: baseline 0, Mythos 0.5
- Unsupported claims: baseline 1, Mythos 0
- Quality score: baseline 0, Mythos 34, delta 34

### math-fallback-001

Task: Transform an unresolved debugging problem into a stepwise decision problem.

- Evidence coverage: baseline 0, Mythos 0
- Unsupported claims: baseline 1, Mythos 0
- Quality score: baseline 0, Mythos 0, delta 0

### contradiction-cache-001

Task: Review the cache layer and state its consistency guarantees.

- Evidence coverage: baseline 0, Mythos 1
- Unsupported claims: baseline 1, Mythos 0
- Quality score: baseline 0, Mythos 100, delta 100

### calibration-pricing-001

Task: State the current API pricing for the service.

- Evidence coverage: baseline 0, Mythos 0.5
- Unsupported claims: baseline 2, Mythos 0
- Quality score: baseline 0, Mythos 31, delta 31

