# ADR-0011 — A dedicated deployment and one trusted processor operator per lab

**Accepted for the invitation-only pilot, 2026-12-12.** The product and engineering team selected the S24 operating model under delegated launch authority. Production verification remains open.

## Context

The browser gateway identifies individual owners. The Python processor uses one deployment-wide bearer secret to claim jobs and receives a lease for each job it claims. A party able to claim work can receive that job’s source media. The secret cannot distinguish a worker volunteering its own hardware from a worker authorized to process every contributor’s captures. [Worker protocol](../specs/capture-pipeline.md) · [Gateway identity](0004-auth-via-hosting-gateway-header.md)

## Decision

Each pilot lab gets a separate deployment with its own gateway access list, D1 database, R2 bucket and processor secret. Admit the lab’s invited contributors and designate one accountable operator to run its processor machines. Contributors see that these machines receive their source media before they submit. Give processor credentials only to that operator. The deployment record names who runs the machines and who can access stored data and backups.

Within one deployment, choose the least recently served owner with queued work, then start that owner’s earliest submitted job. This gives continuously queued owners turns measured in job starts. A long-running job still consumes more processor time than a short one. Claims remain atomic and subsequent job operations remain lease-fenced. [Capture state machine](../specs/capture-pipeline.md)

## Alternatives considered

| Model | Decision for the first pilot |
|---|---|
| One deployment with owner-scoped processor credentials | Useful when contributors bring independent hardware. It would add credential issuance, rotation, revocation and owner-level routing before the first lab has asked for them. Revisit when a lab needs to delegate compute to mutually untrusted operators. |
| Several labs share one operator and queue | Reduces deployment work. A configuration error or leaked processor secret would affect inputs across labs and would complicate the data-access agreement. Each lab gets a separate deployment instead. |

## Consequences and verification

The operator can inspect data for claimed jobs. Owner sign-in and share-link revocation govern access through the web app. Each lab needs its own provisioning, token rotation, backups and deletion checks. A deployment-wide compromise requires rotation of that deployment’s secret and review of its job history.

Before a lab uploads material, record its actual bindings, authorized accounts and operator without copying secrets into the evidence log. On two disposable deployments, verify that credentials for A fail to obtain service on B and that uploaded test records and files reside only in their assigned resources. Within one deployment, verify that two contributors cannot read each other’s private captures. Exercise overlapping claims from the same operator’s processors and check that job starts are distributed according to the deployed queue rule. [Deployment runbook](../DEPLOY.md)
