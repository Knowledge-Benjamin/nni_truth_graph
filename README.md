---
title: TRUTH WORKBENCH
emoji: 🧠
colorFrom: blue
colorTo: indigo
sdk: docker
pinned: false
---

# Truth Workbench — Investigation Service

Truth Workbench is a project-scoped OSINT workbench for investigating organizations, the people connected to them, and related events. Analysts define a case and a question, add public sources and private case material, triage leads, review extracted claims and conflicts against source evidence, explore relationships, and draft a report with available source references. AI-generated claims, scores, and media signals support analyst review; they are not verification verdicts.

This repository contains the Python investigation-processing service, not the web frontend. It starts no investigation-pipeline dispatcher until an investigation is active. A separate global maintenance worker runs Stages 9 and 10; public-feed ingestion remains disabled. When an investigation is active, the dispatcher runs one stage process at a time in pipeline order. The service exposes port 7860 internally for Hugging Face health checks while the Python orchestrator runs in the background.

## Workspace access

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

Versioned PostgreSQL migrations live in `database/migrations/`; the Neo4j schema is defined alongside them there. `ai_engine/main.py` applies both stores, then supervises investigation activity. The pipeline dispatcher runs only while an investigation is active and supervises one isolated stage process at a time, with per-stage timeouts; a PostgreSQL advisory lock also prevents separate engine instances from processing or recovering the same case pipeline concurrently. Queue-inspection failures stop dispatch instead of being interpreted as empty queues. The engine uses no broker or result database. The Express service uses the same migration files and migration ledger, so concurrent service startup is serialized and already-applied versions are skipped. A migration failure stops startup instead of being logged and ignored. Existing setup and one-off migration scripts remain as compatibility entry points to the shared runner.

PostgreSQL is the system of record for project-scoped claim state, provenance, and human-review decisions; project APIs read those records from PostgreSQL. Neo4j is the graph projection used for graph traversal and privileged graph views. Stage 8 atomically queues the approved claim payload and marks it `GRAPH_PENDING` in PostgreSQL; the maintenance worker applies the graph projection and only then marks it `GRAPH_COMMITTED`. Stage 9 evolution, controversy, retraction, confirmation, and source-trust mutations, along with Stage 10 revalidation scores and stale lifecycle changes, are written to the same PostgreSQL outbox in the transaction that updates PostgreSQL state. Human-review decisions continue to use the PostgreSQL outbox for graph-side effects. Outbox delivery retries failures and preserves per-claim and per-source-trust event order; Neo4j mutation events use idempotent `MERGE` and absolute property updates so replay after a cross-database interruption is safe.

Stage 8 stores 768-dimensional entity-name embeddings in Neo4j and uses the `entity_embedding_idx` vector index for candidate matching; the application does not load entity vectors into Python to scan them.

For a read-only Neo4j identity inventory, run `python ai_engine/scripts/repair_neo4j_identity.py` with the database credentials configured. It reports Investigation/Entity identity shapes and classifies untagged `PREDICATE` edges as uniquely mapped, ambiguous, or unmatched. `--merge-exact-duplicate-nodes` merges only same-key nodes with identical properties and complete relationship neighborhoods; `--apply-unique-predicate-ids` backfills edges with exactly one exact-field Claim match. Both are opt-in. The tool does not merge non-identical nodes or add constraints.

The global graph-projection queue, Stage 9 truth-evolution, and Stage 10 revalidation jobs run in a separate maintenance process, not in the investigation-only stage queue. Stage 9 checks for unprocessed graph-committed claims every 20 seconds; Stage 10 checks its due-claim queue every 24 hours. Failed maintenance runs are surfaced and retried within 60 seconds rather than being treated as empty sweeps or deferred for a full interval. Stage 10 currently selects only unassigned (`project_id IS NULL`) claims, preserving the boundary against sending project-scoped claim text to external search; project claims require a separately designed, privacy-aware revalidation path. Public-feed ingestion remains disabled. The Neo4j `Claim` score index is `epistemic_score`; `epistemic_trust` remains a source-trust property, not a claim score.
