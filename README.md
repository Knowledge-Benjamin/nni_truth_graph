---
title: TRUTH AI ENGINE
emoji: 🧠
colorFrom: blue
colorTo: indigo
sdk: docker
pinned: false
---

# NNI Truth - AI Engine

This is the background processing AI Engine for the NNI Truth project. This Space runs a backend Docker container with a Celery worker, PostgreSQL connections, and headless Chromium (Playwright) to continuously extract structured claims from the web into Neo4j.

**Note:** This space does not have a web frontend. It exposes port 7860 internally to pass Hugging Face health checks while running the Python Celery orchestrator in the background.

## Product workflow

Truth is focused on project-based investigations: administrators create workspaces and invite investigators, who examine claims, source records, review decisions, and graph connections. Generated answers and synthetic media scoring are not presented as verified findings.

## Database migrations

Versioned PostgreSQL migrations live in `database/migrations/`; the Neo4j schema is defined alongside them there. `ai_engine/main.py` applies both stores before starting Celery or the pipeline dispatcher. The Express service uses the same migration files and migration ledger, so concurrent service startup is serialized and already-applied versions are skipped. A migration failure stops startup instead of being logged and ignored. Existing setup and one-off migration scripts remain as compatibility entry points to the shared runner.
