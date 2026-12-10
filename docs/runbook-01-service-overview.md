# challenge-api-v6 — Service overview

Owns competition definitions, phase schedules, eligibility metadata, prizes and winners. Other platform services consume both challenge reads and lifecycle events.

CircleCI promotes an image digest to ECS. The production manifest identifies the service, task family and container-to-image mapping.

Reviewed against [`develop@529fe430`](https://github.com/topcoder-platform/challenge-api-v6/tree/529fe430f9ee36c0a68fc86fe03c15923ba4cfaf) and [`master@b888eb85`](https://github.com/topcoder-platform/challenge-api-v6/tree/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0) on 10 December 2026. The release job identifies the artifact deployed for a particular run.

## Runbook

- [Architecture diagram](runbook-02-architecture.md)
- [Service flow](runbook-03-service-flow.md)
- [Data flow and classification](runbook-04-data-classification.md)
- [API and Swagger reference](runbook-05-api-reference.md)
- [Authentication and authorization](runbook-06-authentication-authorization.md)
- [Secrets and certificate management](runbook-07-secrets-certificates.md)
- [Logging and monitoring](runbook-08-logging-monitoring.md)
- [L1 troubleshooting guide](runbook-09-l1-troubleshooting.md)
- [Deployment and rollback](runbook-10-deployment-rollback.md)
- [Backup, recovery and disaster recovery](runbook-11-backup-recovery-dr.md)
- [Vulnerability and patch management](runbook-12-vulnerability-patch-management.md)
- [Known risks and security exceptions](runbook-13-risks-exceptions.md)

## References and evidence

- [README.md](../README.md) · [.nvmrc](../.nvmrc)
- [Production workflow](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/.circleci/config.yml) · [Production target selection](https://github.com/topcoder-platform/challenge-api-v6/blob/b888eb8538b6c4ca257922a8d5f11fcdcf8d61d0/deploy/prod.json) · [Merged production PR](https://github.com/topcoder-platform/challenge-api-v6/pull/211)
