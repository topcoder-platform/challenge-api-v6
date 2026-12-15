# challenge-api-v6 — L1 troubleshooting guide

## Initial triage

1. Record the UTC onset, affected operation, observed status and scope of impact. Identify the last successful request or event without collecting its payload.
2. Compare desired and running ECS task counts, deployment events and the latest task probe for `/v6/challenges/health`. Determine whether the first failure coincided with a new task revision.
3. Correlate the challenge mutation, audit record, phase timestamps and lifecycle publication using the challenge identifier. Monitor failed downstream publication independently of API latency.

## Phase schedule differs between services

A saved schedule can diverge from the scheduler's view. Trace the challenge and phase identifiers across the write and event publication before asking the scheduler owner to intervene.

If the affected state remains ambiguous, escalate to the service on-call with the revision, time window, correlation reference and dependency observations. Route suspected disclosure or incorrect authorization to Security through the restricted incident channel. Leave write retries, replay and rollback with the incident owner.

## Read-only ECS triage

With the production account and region selected, obtain the cluster and service from the linked target. This query returns rollout counts without fetching task environment values.

```bash
aws ecs describe-services --cluster "$ECS_CLUSTER" --services "$ECS_SERVICE" \
  --query 'services[].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].[status,rolloutState,runningCount,desiredCount]}'
```

A healthy primary deployment with continuing business failures directs the investigation to the request or consumer path. Repeated task starts or a failed rollout directs it to the service events, stopped reason and application log stream.

## References and evidence

- [Production task probe](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/deploy/prod-healthcheck.json)
- [src/services/ChallengeService.ts](../src/services/ChallengeService.ts) · [src/services/ChallengePhaseService.ts](../src/services/ChallengePhaseService.ts) · [prisma/schema.prisma](../prisma/schema.prisma)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Production target selection](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/deploy/prod.json)
