# challenge-api-v6 — Known risks and security exceptions

## Operational risk

A saved schedule can diverge from the scheduler's view. Trace the challenge and phase identifiers across the write and event publication before asking the scheduler owner to intervene.

## Exception status

Formal acceptance requires the restricted Security exception register. No approval identifier, expiry or residual-risk sign-off for this scenario was established by this source review.

## Accountability

The service owner tracks mitigation and closure evidence. Security maintains any formal acceptance, affected environment and artifact, compensating control, review date and expiry. Confirm current status in that register for the audit period.

## References and evidence

- [src/services/ChallengeService.ts](../src/services/ChallengeService.ts) · [src/services/ChallengePhaseService.ts](../src/services/ChallengePhaseService.ts)
- [README.md](../README.md)
- [Vulnerability and patch management](runbook-12-vulnerability-patch-management.md)
