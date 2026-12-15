# challenge-api-v6 — Deployment and rollback

## Production promotion

1. Review the code and configuration promoted to master. Record the currently healthy task revision and image digest before promotion. Release approval in CircleCI occurs at approve-prod before deploy-prod.
2. The production workflow builds the candidate and the deployment identity uses repository-bound OIDC. The deployer evaluates the candidate image and promotes the approved digest to ECS.
3. Follow service events to steady state. Compare the running image digest with the approved candidate, verify the task probe and exercise a representative read or worker outcome.

## Rollback decision and verification

If the rollout fails, inspect ECS deployment events and circuit-breaker status. Confirm which revision is actually serving. If operator action is required, the release owner can restore the last healthy compatible task revision through the approved ECS release process. Recheck task health, digest and the affected business operation.

A task rollback changes executable code. Evaluate schema compatibility, secret versions and external side effects before rolling back a release that has already processed writes or events.

## References and evidence

- [Production workflow](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/.circleci/config.yml) · [Production target selection](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/deploy/prod.json) · [Merged production PR](https://github.com/topcoder-platform/challenge-api-v6/pull/211)
- [deploy/release.py](../deploy/release.py) · [deploy/MIGRATION.md](../deploy/MIGRATION.md)
- [Production task probe](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/deploy/prod-healthcheck.json)
- [Earlier successful production deployment for 94c01a5c](https://app.circleci.com/workflow/b642e8a7-ce0e-495f-92f3-0c131b3cffce/job/9801e8fa-20d6-4d46-bf27-9aa2f79198bb)
