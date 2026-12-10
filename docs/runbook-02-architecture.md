# challenge-api-v6 — Architecture diagram

Owns competition definitions, phase schedules, eligibility metadata, prizes and winners. Other platform services consume both challenge reads and lifecycle events.

```mermaid
flowchart LR
    inputNode["Challenge clients"] -->|"HTTPS"| serviceNode["challenge-api-v6 on ECS"]
    serviceNode -->|"store challenge and phase state"| dep0["PostgreSQL"]
    serviceNode -.->|"publish lifecycle changes"| dep1["Bus API"]
```

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

## References and evidence

- [src/services/ChallengeService.ts](../src/services/ChallengeService.ts) · [src/services/ChallengePhaseService.ts](../src/services/ChallengePhaseService.ts) · [prisma/schema.prisma](../prisma/schema.prisma)
- [Production target selection](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/deploy/prod.json)
- [Restricted infrastructure evidence](https://github.com/topcoder-platform/v6-services-iac/blob/dee28e8a34b08f5c049c863f49560f96f01b7ae7/services/challenge-api-v6/deploy/prod-baseline.json)
