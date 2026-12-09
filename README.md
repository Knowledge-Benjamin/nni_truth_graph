---
title: TRUTH AI ENGINE
emoji: 🧠
colorFrom: blue
colorTo: indigo
sdk: docker
pinned: false
---

# NNI Truth - AI Engine

This is the investigation processing AI Engine for NNI Truth. It starts no Celery or pipeline worker processes until an investigation is active. When active, it processes only investigation-scoped queues in stage order; public-feed ingestion is disabled.

**Note:** This space does not have a web frontend. It exposes port 7860 internally to pass Hugging Face health checks while running the Python Celery orchestrator in the background.

## Product workflow

Truth is focused on private, project-based investigations. A platform super-admin provisions an organization and sends its first owner a single-use invitation. Platform administrators do not inherit tenant or project-data access. The owner and organization admins manage the team and projects; project managers manage only their project. Analysts can work within explicitly assigned projects, while viewers are read-only. Organization membership alone never grants access to investigation or graph data.

Create the first platform super-admin once, after the database migrations have run. Set `DATABASE_URL`, `PLATFORM_ADMIN_EMAIL`, and a unique `PLATFORM_ADMIN_PASSWORD` of at least 16 characters in the operator environment, then run `npm --prefix server run bootstrap:platform-admin`. The command creates or promotes exactly one first admin; it refuses to create another if a platform admin already exists. Do not store the bootstrap password in source control or leave it configured after use.

Organization and project invitations are email-bound, single-use, and expire after seven days; pending links can be revoked. The current deployment creates a link for an administrator to share with the invited person; email delivery is not configured. Existing account holders sign in through the invitation to accept it. Previously issued, unbound invitations are invalidated by the role migration.

## Workspace pages and access

The private client has one account and access page plus four project-scoped investigation pages:

| Page | Who can use it | Purpose |
| --- | --- | --- |
| Investigations | Explicit project members | Create and manage investigations, add evidence, and read case reports. Analysts and project managers can make changes; viewers are read-only. |
| Investigation graph | Explicit project members | Explore entities, claims, and evidence for the selected investigation. |
| Review queue | Explicit project members | Inspect claims awaiting review. Analysts and project managers can resolve them; viewers can read them. |
| Conflicts | Explicit project members | Read conflicting claims and open their supporting evidence. |
| Account & access | Any signed-in user | Change account password and manage only the organization or project permissions granted to that user. Platform administrators see platform provisioning controls here. |

Role boundaries:

- **Platform super-admin:** can provision organizations, invite the first owner, and revoke pending first-owner invitations. Has no tenant or case-data access unless separately assigned to a project.
- **Organization owner:** can manage organization members and projects, appoint owners/admins, and assign project access. Needs explicit project membership to use investigation pages.
- **Organization admin:** can manage organization members, projects, and project assignments, but cannot appoint owners or admins. Also needs explicit project membership for case data.
- **Project manager:** can manage members and invitations for assigned projects and work in those projects; cannot manage the wider organization.
- **Analyst:** can create and update investigations, add evidence, and resolve review items in assigned projects.
- **Viewer:** can read investigations, graphs, review items, and conflicts in assigned projects, but cannot change case data or resolve review items.
- **Organization member without project assignment:** can use account settings and accept invitations; gets no investigation navigation or case-data access.

Platform administrators can use investigation pages only if separately assigned to a project. A user with no project assignment sees account/access controls, not investigation navigation. Login and invitation signup are the only unauthenticated pages; all other paths require a valid session.

Platform administrators can suspend or reactivate any organization and archive it reversibly. Suspension and archival revoke pending invitations and block member access, project APIs, and organization API keys. Active investigations are paused during either action; restoring access does not automatically resume them. Permanent organization deletion is intentionally unavailable so case records are not erased accidentally.

## Database migrations

Versioned PostgreSQL migrations live in `database/migrations/`; the Neo4j schema is defined alongside them there. `ai_engine/main.py` applies both stores, then supervises investigation activity. Celery and the pipeline dispatcher run only while an investigation is active, with Celery limited to one stage task at a time. The Express service uses the same migration files and migration ledger, so concurrent service startup is serialized and already-applied versions are skipped. A migration failure stops startup instead of being logged and ignored. Existing setup and one-off migration scripts remain as compatibility entry points to the shared runner.
