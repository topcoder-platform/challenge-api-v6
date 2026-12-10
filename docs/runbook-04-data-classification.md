# challenge-api-v6 — Data flow and classification

## Personally identifiable information (PII)

**Competition records.** Winner rows link a member’s handle and user ID to a challenge and placement. Challenge allowlists associate user IDs with eligibility for a particular challenge. A published result identifies the winner; an unpublished result or private eligibility list requires restricted handling. [schema.prisma](../prisma/schema.prisma)

**Notifications.** Challenge lifecycle notifications use the creator’s email address as a recipient. Keep addresses and notification payloads out of public challenge descriptions and incident examples. [ChallengeService.ts](../src/services/ChallengeService.ts)

## Data in motion

Resolve the route and caller, validate the challenge mutation and apply its domain constraints. Persist the challenge with affected phase or associated records. Following a change, downstream scheduling and discovery consume lifecycle events. Compare the current challenge revision and phase state with consumer observations when tracing propagation.

| Boundary | Data or operation | Handling |
| --- | --- | --- |
| Business data | Challenge drafts, group restrictions, member whitelists, prizes and winners | Restricted prepublication and member-linked records. |
| Challenge PostgreSQL | Phases, eligibility, whitelists, prizes and winners | Keep drafts and restricted challenges within their owning group or project. |
| Lifecycle consumers | Identifiers and payload of the relevant challenge change | Apply the source challenge's disclosure rules to event retention and support extracts. |
| Diagnostic record | Time, operation, status and redacted correlation reference | Internal operational data. Restrict access to any identifier that can be joined back to a person. |
| Authentication boundary | Credentials, tokens and signed capabilities used by this workload | Restricted. Keep values out of URLs shared for support, exports and scan evidence. |

## Persistence and disclosure

The route table declares anonymous access, user roles and machine scopes per method. Challenge visibility and mutation rules also depend on the target challenge and the caller's relationship to it.

Use the classifications above as engineering handling guidance. The data owner supplies the applicable retention period and deletion schedule for each production store and export.

## References and evidence

- [prisma/schema.prisma](../prisma/schema.prisma) · [src/services/ChallengeService.ts](../src/services/ChallengeService.ts) · [src/services/ChallengePhaseService.ts](../src/services/ChallengePhaseService.ts)
- [Architecture diagram](runbook-02-architecture.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
