# challenge-api-v6 — Service flow

## Processing sequence

1. Resolve the route and caller, validate the challenge mutation and apply its domain constraints. Persist the challenge with affected phase or associated records.
2. Following a change, downstream scheduling and discovery consume lifecycle events. Compare the current challenge revision and phase state with consumer observations when tracing propagation.

## Failure at the boundary

A saved schedule can diverge from the scheduler's view. Trace the challenge and phase identifiers across the write and event publication before asking the scheduler owner to intervene.

Correlate the challenge mutation, audit record, phase timestamps and lifecycle publication using the challenge identifier. Monitor failed downstream publication independently of API latency.

## References and evidence

- [src/services/ChallengeService.ts](../src/services/ChallengeService.ts) · [src/services/ChallengePhaseService.ts](../src/services/ChallengePhaseService.ts) · [prisma/schema.prisma](../prisma/schema.prisma)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
