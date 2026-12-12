# Live Pipeline and Graph Audit

**Database snapshot:** 2026-12-11 22:24:37 UTC
**Scope:** Read-only PostgreSQL and Neo4j inspection. No production rows or graph data were changed. This is a systems/results audit, not a fresh factual investigation of the target.

## Executive assessment

There is one active PostgreSQL investigation: **#20, Jose Chameleone**. Its triage is already persisted (two initial queries and a canonical target), so a service restart should resume queued work rather than rerun triage. The live scheduler counts 47 scrape URLs, 13 video URLs, and 16 articles awaiting classification. These are recent queues, not evidence that completed rows are being restarted.

The investigation has produced **110 claims**: 90 graph-committed, 8 red-team-rejected, 10 auto-rejected, 1 duplicate, and 1 mutation dead-letter. All 90 PostgreSQL graph-committed claim IDs have matching, unique Neo4j `Claim` nodes; no committed claim is missing from the graph.

The most important risks are downstream data integrity and evidence completeness:

1. Three Neo4j `Investigation` nodes share ID `20`, and each is linked to all 90 claims.
2. Entity identity fields are absent from all 86 Neo4j `Entity` nodes; duplicate names create multiple subject/object links.
3. None of the 90 graph claims is marked as a verified verbatim source passage.
4. The 110 claims came from an article whose extraction failed at chunk 14 of 20; 90 partial-extraction claims nevertheless reached the graph.
5. Stage 9/10 are deliberately disabled. Three `EVOLVES` claims remain unprocessed, and Stage 10's current query excludes project-scoped investigation claims.

## Investigation pipeline results

### Queue and discovery

| Item | Observed state |
|---|---:|
| Active investigations | 1 |
| Persisted initial triage queries | 2 |
| Pending leads | 26 of 28 |
| Pending leads older than 24 hours | 17 |
| Explored / irrelevant leads | 1 / 1 |
| Completed SearXNG searches | 2 |
| Distinct leads searched | 1 |
| Search results / URLs / URLs attached | 40 / 40 / 40 |
| Average / p95 search duration | 43.96 / 59.16 seconds |

Both completed searches were for the same lead. Search attachment was efficient (40/40), but investigation breadth is low: 26 leads remain pending, 17 for over a day.

The active investigation has 88 URL rows:

| URL status | Count |
|---|---:|
| Pending scrape | 47 |
| Pending video | 13 |
| Scraped | 17 |
| Failed | 10 |
| Failed network | 1 |

Stage 2 is therefore the correct next stage for this already-triaged investigation. Forty-eight URL rows lack `gateway`, `lead_id`, and `osint_query` metadata; the other 40 carry SearXNG provenance. All 11 failed URL rows lack a persisted failure-reason field, limiting failure analysis.

### Extraction and claim outcomes

The 17 active-investigation articles consist of 16 awaiting classification and one marked `FAILED_EXTRACTION`. That failed article (ID 54) has four extraction attempts, 20 total chunks, progress through chunk index 12, and a recorded failure at chunk 14. It produced 110 claims; 90 are graph-committed, 8 red-team-rejected, and 10 auto-rejected. One additional claim is a duplicate and one is dead-lettered.

| Claim outcome | Count | Share of 110 |
|---|---:|---:|
| Graph committed | 90 | 81.8% |
| Red-team rejected | 8 | 7.3% |
| Auto-rejected | 10 | 9.1% |
| Duplicate | 1 | 0.9% |
| Mutation dead-letter | 1 | 0.9% |

All 110 claims are tied to the single failed article. The graph-committed set has average extraction confidence 0.982 and average epistemic score 0.618; the red-team-rejected set averages 0.350 epistemic score. Confidence is model-reported, not calibrated evidence of accuracy. Eight rejections confirm that the Stage 8 red-team path has been active.

**Critical completeness caveat:** the failed article's partial output was allowed to continue through resolution and graph mutation. That may be acceptable if partial extraction is an explicit product decision, but the current records do not distinguish claims from completed versus incomplete article extraction. Treat the 90 committed claims as partial coverage of one article, not a complete extraction of that article.

**Evidence caveat:** 85/90 graph-committed claims have quote text at least 20 characters long, and each graph claim has one matching `Evidence` node. However, the graph stores `source_passage_verbatim=false` on 57 claims and has no such property on 33; none is marked `true`. A stored quote and red-team LLM approval do not prove the quote is an exact substring of the source.

All graph-committed claims come from one `tier3`, `Discovered` source. This is not independent corroboration. The result should be treated as single-source evidence until separate sources confirm it.

## PostgreSQL-to-Neo4j integrity

### Positive checks

- 90 PostgreSQL `GRAPH_COMMITTED` IDs match 90 unique Neo4j `Claim` IDs: **90/90 matched**, no missing or extra claim nodes.
- All 90 graph claims have subject, object, and evidence relationships.
- All 90 `SUPPORTED_BY` links connect a claim to an evidence node with the same claim ID.
- The 90 claim-tagged `PREDICATE` edges are red-team verified; the 8 rejected claims were not committed to the graph.

### High-risk graph anomalies

**Duplicate investigation nodes.** Neo4j has three distinct `:Investigation` nodes with `id=20`, created within about 160 milliseconds of one another. Each is linked to all 90 claims, producing 270 `DISCOVERED_DURING` edges. There is no uniqueness constraint on `Investigation.id`. This is consistent with concurrent `MERGE` calls without a uniqueness constraint; the exact creation race is not proven. Graph queries matching investigation ID 20 can multiply results.

**Entity identity is not enforced.** Neo4j has 86 `:Entity` nodes but only 84 normalized names, and **zero** nodes have an `id` property despite a uniqueness constraint on `Entity.id`. Two names have duplicate nodes. Forty-eight claims have two `HAS_SUBJECT` links and 15 have two `HAS_OBJECT` links; their linked names match the claim's subject/object, indicating duplicate same-name nodes rather than different claim text. The current name-based `MATCH` can fan out through these nodes. A plain name uniqueness rule could incorrectly merge homonyms, so repairs need a deliberate canonical identity key.

**Legacy predicate relationships lack claim identity.** There are 153 `PREDICATE` edges. Ninety carry `claim_id`, but those identify only 57 distinct claims; 33 graph claim nodes have no claim-ID-tagged predicate edge. The 63 untagged edges include 44 marked red-team-verified and 19 marked false. The claims without tagged edges date to December 7, while tagged claims date to December 11, suggesting a schema/code transition rather than missing claim nodes. Downstream graph consumers that rely on `r.claim_id` will not cover the older set.

## Backlog and report freshness

The global database also contains old, **unassigned** work that the current investigation-only dispatcher does not consume:

| Unassigned queue | Count | Oldest age at snapshot |
|---|---:|---:|
| URLs pending scrape | 532 | 119.9 hours |
| Articles pending classification | 68 | 116.5 hours |
| Claims processing at Stage 6 | 88 | 118.0 hours |

These are not part of investigation #20's active pipeline pressure, but they are a substantial stranded backlog. They should not be confused with the active investigation's recent pending URLs.

Investigation #20 has a persisted report of 103,065 bytes and 90 references, but only three narrative chapters. The report was last updated at 21:29:59 UTC; its executive situation chapter was last updated December 7. The two latest searches began after 21:30 UTC and their URLs were added after that report update. The report therefore predates the latest search activity. Since report ticks run through the orchestrator after pipeline queues drain, a continuing queue can delay report refresh.

## Living Truth stages

Stage 9 and Stage 10 are hard-disabled by the investigation-only worker/task allowlist, not removed code or an LLM outage. The database has three `EVOLVES` provenance rows and none has `evolution_processed_at`, consistent with Stage 9 not running. All 90 committed claims for this investigation are project-scoped, while Stage 10 currently selects only `project_id IS NULL`; enabling Stage 10 unchanged would still exclude this investigation.

## Recommended priorities

1. **Repair Neo4j identity before enabling more graph consumers:** reconcile the three investigation nodes and duplicate entity nodes, rewire relationships, then enforce constraints on the actual stable identity fields. Do not delete or merge graph nodes until the intended entity identity is confirmed.
2. **Backfill predicate identity carefully:** add `claim_id` to older predicate edges only where the mapping is unambiguous; preserve unresolved edges for manual review.
3. **Make partial extraction explicit:** either block downstream mutation when extraction fails, or mark accepted partial claims and reports as incomplete.
4. **Require source-passage verification or review:** route claims with unmatched/missing exact-quote provenance to human review; red-team semantic review is not a substitute for source-span validation.
5. **Improve lead fairness and observability:** prioritize overdue pending leads and persist URL failure reasons and discovery metadata for every intake path.
6. **Design Stage 10 for investigation scope before re-enabling it:** decide which project-scoped claims are eligible and how revalidation work joins the normal capture/review pipeline.
7. **Separate legacy backlog policy from investigation policy:** explicitly drain, archive, or leave unassigned work paused; do not silently count it as active investigation work.

## Triage scheduling fix and validation

The scheduler now prioritizes the orchestrator whenever an eligible active investigation lacks both persisted initial queries and a canonical target. A Celery-side guard also refuses to execute a stage if that state remains untriaged, and a triage failure stops further processing for that investigation. If the triage-state query fails, scheduling fails closed and holds stage dispatch.

At this snapshot the live triage check returns **zero untriaged active investigations**, so this change will not rerun triage for investigation #20; its queued Stage 2 work remains eligible to resume.

Focused scheduler/task tests: **23 passed**. `git diff --check`: passed.
