# NNI Truth Graph: codebase audit

## Executive verdict

**This is more than a conventional fact-check lookup tool, but it is not yet a dependable fact-checking system.** The code combines a claim-extraction pipeline, a searchable evidence/provenance graph, source monitoring, human review, and a separate OSINT-style investigation workflow. Its best product framing is an **early evidence and claim investigation workbench**.

The code can find, structure, relate, and present evidence. It does not establish that its scores are accurate or calibrated probabilities. In the current changes, search snippets are discovery-only, automatic claim routing is disabled pending independent evaluation, and media model scores are shown separately without authenticity verdicts.

**Current readiness: research prototype / controlled internal pilot only.** A first fail-closed authorization and project-scoping layer is implemented, but no database-backed migration or end-to-end tenant-isolation test has run. Do not put confidential newsroom or investigative material into production until the remaining graph/data-plane and egress boundaries are verified.

**Worth building?** Yes, if the product is narrowed to a transparent, human-led evidence workflow and its quality is measured. No, if the proposition is an autonomous “truth score” or an AI deepfake detector that users should trust on its own.

**Monetary valuation:** not supportable from this repository. There is no evidence here of customers, usage, revenue, operating costs, contractual rights to data, or benchmark performance.

## Scope and evidence

- Existing Markdown, READMEs, and the `documentation/` directory were excluded as requested. The Word documents were not read. Code behavior, configuration, tests, and build output are the basis of this report; source comments were not treated as proof of behavior.
- No `.env` contents or credential values were read. No live provider calls, database-dependent smoke tests, or paid API calls were intentionally run.
- The repository has 1,376 tracked paths. `snapshots/` accounts for 1,118 paths and is stored alongside application code. This audit did not review those data artifacts individually. `InferenceServer` and `SearchServer` are uninitialized Git submodules in this checkout, so their contents could not be audited.
- This is a code-path audit, not a penetration test, privacy/legal review, model evaluation, or line-by-line certification of every ad-hoc utility and data file. Key production paths and associated tests/configuration were inspected; the remaining utilities are inventoried below.
- Before this report was added, the worktree was clean.

## What the software demonstrably does

The main workflow is:

1. Accepts feeds, URLs, internal text/documents, and investigation leads.
2. Scrapes pages, extracts text, stores page snapshots and metadata, and may discover additional linked pages.
3. Uses model-assisted classification and extraction to turn text into structured subject-predicate-object claims.
4. Searches for prior claims, similar claims, possible earlier source dates, duplicates, and supporting or contradictory relationships.
5. Calculates an uncalibrated evidence/routing score; claim mutation now requires human review.
6. Stores claim/source relationships and lifecycle information in PostgreSQL and Neo4j; exposes search, graph, review, and investigation screens.
7. Runs a separate investigation workflow that triages leads, harvests information, tracks evidence, and compiles reports.
8. Runs a combined inference deployment for language and media signals, and a scheduled claim revalidation path.

That is a materially broader scope than a directory of published fact-check verdicts. It is also not a single coherent “truth engine”: it is a collection of ingestion, extraction, search, graph, review, media, and investigation components, with separate deployment paths.

### What it does not prove

- It does not independently verify every claim against authenticated primary evidence.
- It does not prove that two pages are independent sources, that a source is accurate, or that a search-engine snippet faithfully represents the linked page.
- It does not demonstrate calibrated truth probabilities, measured error rates, or production performance.
- It does not authenticate images or video to forensic standards. Image classifier scores are not proof of authenticity or manipulation.
- It does not, in the inspected code, establish the access boundaries, retention guarantees, and deployment controls required for private newsroom or investigative evidence.

## Product and market comparison

These are adjacent products, not exact equivalents:

| Product | Relevant overlap | Important distinction |
|---|---|---|
| [ClaimBuster](https://idir.claimbuster.org/) | Check-worthy claim detection and prioritization for human fact-checking | Primarily a claim-spotting / prioritization reference; this repository attempts a broader claim graph and investigation workflow. |
| [Full Fact AI](https://fullfact.org/ai/) | Newsroom-oriented monitoring and support for finding and checking repeated claims | The closest workflow comparator. This code has a wider graph/OSINT ambition, but has not shown comparable operational reliability or measured quality. |
| [Google Fact Check Explorer](https://toolbox.google.com/factcheck/explorer) | Search across published fact checks | A discovery/indexing tool for existing fact checks, not a private evidence-ingestion and investigation workspace. |
| [Maltego](https://www.maltego.com/products/) | Link analysis, relationship exploration, and investigative graph workflows | A graph/OSINT workflow comparator, not an adjudicated truth-scoring system. |
| [GDELT](https://www.gdeltproject.org/) | Large-scale news and event monitoring/search infrastructure | Useful as monitoring/data infrastructure; it is not a newsroom fact-check adjudication product. |

The product's potential differentiation is **joining article capture, claim identity, provenance, source relationships, human review, and investigation evidence in one workflow**. The graph itself is not a moat; graph databases, news monitoring, LLM claim extraction, and OSINT tools already exist. Differentiation has to come from reliable evidence lineage, integrations, controlled collaboration, measured claim matching, and time saved for analysts.

## Directory and file audit

### `client/` — React/Vite user experience

The client contains application routing and API/auth helpers; graph/article components; and pages for account, API docs, article dashboard, evaluation, contradictions, developer settings, graph exploration, human review, investigations, login/signup, and media analysis.

- [`client/src/pages/ExplorerPane.jsx`](./client/src/pages/ExplorerPane.jsx), [`ArticleDashboard.jsx`](./client/src/pages/ArticleDashboard.jsx), and [`ContradictionsPanel.jsx`](./client/src/pages/ContradictionsPanel.jsx) present graph, article, and contradiction views. They make the graph usable, but a graph relationship or score should not be presented as independently verified truth.
- [`client/src/pages/HumanReviewQueue.jsx`](./client/src/pages/HumanReviewQueue.jsx) logs fetch errors and then can render “Queue is Empty” / “All extracted claims have been algorithmically resolved.” A failed request can therefore look like a successfully empty queue. Show an explicit error state and distinguish zero results from unavailable service.
- [`client/src/pages/MediaPortal.jsx`](./client/src/pages/MediaPortal.jsx) now presents separate uncalibrated classifier signals and does not infer authenticity from a score. A validated forensic workflow is still out of scope.
- [`client/src/pages/CalibrationPage.jsx`](./client/src/pages/CalibrationPage.jsx) is now the evaluation workspace. It communicates that no accuracy benchmark is claimed until cases are independently adjudicated; no real gold labels currently establish product accuracy.
- [`client/src/pages/Investigations.jsx`](./client/src/pages/Investigations.jsx), [`DeveloperDashboard.jsx`](./client/src/pages/DeveloperDashboard.jsx), [`Account.jsx`](./client/src/pages/Account.jsx), [`ApiDocs.jsx`](./client/src/pages/ApiDocs.jsx), [`Login.jsx`](./client/src/pages/Login.jsx), and [`Signup.jsx`](./client/src/pages/Signup.jsx) cover the corresponding workflows and account surfaces.
- [`client/src/components/ArticleRenderer.jsx`](./client/src/components/ArticleRenderer.jsx), [`NodeInspector.jsx`](./client/src/components/NodeInspector.jsx), [`GraphStyles.js`](./client/src/components/GraphStyles.js), and [`ProtectedRoute.jsx`](./client/src/components/ProtectedRoute.jsx) support content, graph inspection, styling, and client-side access gating. Client-side route gating is not a substitute for server-side authorization.
- `client/package.json` defines build/dev/preview scripts but no test script. The production build succeeds; its main JavaScript chunk is about 1.15 MB minified, which merits code-splitting but is not itself a release blocker.

### `server/` — Express API, auth, persistence, and event delivery

[`server/index.js`](./server/index.js) wires the Express application, serves the built client, initializes PostgreSQL/Neo4j, mounts routes, and exposes a health endpoint. The health endpoint checks database connectivity, not whether Python workers, the task queue, or inference services are processing work.

| File | Role and audit finding |
|---|---|
| [`server/routes/auth.js`](./server/routes/auth.js) | JWT configuration now fails startup without a sufficiently long secret; verification is HS256-only and reloads the active user/role. Admins can create organizations/projects and project-scoped invitations; invite registration is least-privileged. Production requires trusted origins. |
| [`server/routes/graph.js`](./server/routes/graph.js) | Project members receive search, claim/source detail, timelines, contradictions, review queues, and graph neighborhoods from PostgreSQL rows scoped to their project plus non-quarantined public sources. Those reads do not query the shared Neo4j graph. Global Neo4j article/chat/admin operations and entity merge remain platform-admin-only. |
| [`server/routes/ingest.js`](./server/routes/ingest.js) | Internal ingestion requires project membership and write permission; HTTP(S) URLs reject embedded credentials. Project scope is stored with queue items. URL fetching still needs SSRF/egress controls, and source trust must not be interpreted as verification. |
| [`server/routes/investigations.js`](./server/routes/investigations.js) | Investigation reads/writes, leads, reports, and evidence are filtered to the authorized project. Unowned legacy investigations are quarantined. |
| [`server/routes/b2b.js`](./server/routes/b2b.js) | API keys are project-bound and results are filtered to public records plus the key's project. |
| [`server/routes/firehose.js`](./server/routes/firehose.js) | API keys are no longer accepted in query strings; the feed currently requires a trusted-origin authenticated admin cookie. It is not yet a tenant-scoped project feed. |
| [`server/routes/developer.js`](./server/routes/developer.js) | System settings/licenses require platform-admin access; API keys are project-bound and default to `basic`. |
| [`server/routes/media.js`](./server/routes/media.js) | Calls the combined media inference endpoint and requires authentication/rate limiting; it does not provide project-persisted media case records. |
| [`server/routes/calibration.js`](./server/routes/calibration.js) | API surface for the evaluation workflow. The evaluation code has useful holdout/adjudication rules, but those rules need populated datasets and release enforcement to mean anything operationally. |
| [`server/outbox_worker.js`](./server/outbox_worker.js) | Separate database event/outbox worker. It is a useful reliability pattern, but worker liveness and recovery need to be covered by deployment monitoring and tests. |
| `server/tests/` | Route, outbox, and quality-evaluation tests. The Node suite passed in this audit. |
| `server/migrate_provenance.js`, `server/verify_provenance.js`, and `server/reset_article.js` | Schema/provenance and operational scripts. Migrations are not centralized: schema changes also appear in server startup and Python/scripts, increasing drift risk. |

### `ai_engine/core/` — shared model, evidence, and scoring logic

- [`ai_engine/core/epistemic_trust.py`](./ai_engine/core/epistemic_trust.py) implements a weighted, uncalibrated evidence/routing heuristic using extraction confidence, source reliability, captured corroboration, contradiction penalties, and age decay. Invalid source tiers now fail explicitly instead of silently becoming the lowest tier. Automatic routing remains `HUMAN_REVIEW` until independently adjudicated evaluation gates exist. The legacy method and database field names remain for compatibility.
- [`ai_engine/core/evidence_paths.py`](./ai_engine/core/evidence_paths.py) searches bounded paths to configured evidence anchors and explicitly describes its result as a support index, not a calibrated probability. Its source/anchor classification and reliability inputs need independent review and measurement.
- [`ai_engine/core/llm_router.py`](./ai_engine/core/llm_router.py) routes requests among local/cloud/self-hosted providers according to environment configuration. A universal key pool and provider precedence make deployment configuration and model provenance important; every generated decision should record the actual provider/model/prompt version.
- `claim_assessment_audit.py`, `entity_disambiguator.py`, `groq_pool.py`, `hf_pool.py`, `inference_pool.py`, `json_utils.py`, `license_manager.py`, `logger.py`, `searxng_client.py`, `source_utils.py`, `sunbird_api.py`, and `vision_client.py` provide related support utilities. They expand capability but also add multiple provider and configuration paths to test and operate.

### `ai_engine/pipeline/` — ingestion to graph lifecycle

| File | Responsibility and conclusion |
|---|---|
| `1_ingest.py` | Collects/queues public feed URLs. Global URL deduplication is separated from project-scoped URL uniqueness in PostgreSQL; data-backed migration coverage remains necessary. |
| `2_scrape.py` | Uses Playwright to visit queued URLs, extracts text, hashes/saves snapshots, and follows selected links while inheriting project scope. Private project URLs no longer trigger Wayback archival. A rendered DOM/hash does not establish publication time or source authenticity; browser egress restrictions remain absent. |
| `2a_video_scrape.py` | Adds video/media ingestion and extraction, increasing scope and operational cost. It needs its own measurable extraction and provenance acceptance tests. |
| `3_classification.py` | Classifies articles for downstream processing; model classification should be treated as triage, not a truth decision. |
| `4_extraction.py` | Uses a model to extract structured claims. Extraction confidence measures model confidence, not truth. Citation-to-exact-passage fidelity must be independently measured. |
| `5_resolution.py` | Searches for possible earlier publications using search and archive dates, then compares similar claims using embeddings and an LLM stance label. Date discovery and semantic similarity are useful leads; neither proves a claim. |
| `6_deduplication.py` | Deduplicates similar claims. False merges or splits can contaminate evidence counts and downstream graph relationships; the evaluation harness includes a duplicate-matching task but no populated results were established here. |
| `7_cross_reference.py` | Aggregates support/contradiction evidence, calculates an uncalibrated evidence/routing score, and sends claims to human review. Only an explicit human approval allows mutation to continue. |
| `8_graph_mutation.py` | Writes approved/processed claims and relationships into the graph. Changes need immutable provenance and operator audit history, not only mutable graph state. |
| `9_truth_evolution.py` | Handles later claim changes and evolution. The lifecycle concept is useful, but “evolution” decisions require traceable evidence and human-controlled correction paths. |
| `10_revalidation.py` | Re-runs search on older claims. Search results and snippets are recorded as unverified discovery metadata and URLs are queued for normal capture and review. Snippets are not written into corroboration records or used to change scores; only already captured evidence is used during revalidation. |
| `check_db.py`, migration scripts, `seed_db.py`, and `refactor.py` | Support schema/seed/maintenance tasks. Keep destructive/reset operations isolated from routine deployment and test them against disposable databases. |

### `ai_engine/orchestrator/` — investigative workflow

`triage.py`, `lead_agent.py`, `harvester.py`, `investigation_ledger.py`, `evidence_assessment.py`, `terminator.py`, `report_compiler.py`, and `report_writer.py` compose investigation planning, lead discovery, collection, evidence tracking, stopping, and report creation. `tools/` contains finance, infrastructure, crypto, and threat-oriented tools. This is the clearest reason the product is broader than fact-checking: it aims to coordinate an investigation, not just label a claim.

The potential is real, but this increases the need for strict scope controls, source citations, action logs, analyst approval, legal/safety policies, and reproducible reports. An LLM-generated narrative is not an evidence ledger.

### `ai_engine/` runtime, workers, and quality evaluation

- [`ai_engine/main.py`](./ai_engine/main.py) starts Python processes and performs dependency/bootstrap work. Installing dependencies at service startup makes releases slower and less deterministic than building a locked environment once.
- [`ai_engine/worker.py`](./ai_engine/worker.py) schedules pipeline work. It suppresses per-stage pressure-query exceptions as zero queue depth, which can disguise database/query errors as an empty stage. While an investigation is active, it enables a strict scheduling mode that skips normal background work; long-running investigations can starve general ingestion.
- [`ai_engine/celery_app.py`](./ai_engine/celery_app.py) defaults broker and result backend to SQLite and worker concurrency to one. That is a prototype default, not a multi-worker production queue.
- [`server/lib/qualityEvaluation.js`](./server/lib/qualityEvaluation.js) and `client/src/pages/CalibrationPage.jsx` define an unusually useful human-adjudicated, versioned holdout evaluation design. The code sets a minimum of 300 adjudicated cases per task and explicit acceptance thresholds. No repository evidence here proves those cases exist or that the system passes the gates.
- `ai_engine/tests/` and root `tests/` cover scoring, evidence paths, graph identity, extraction resume, reporting, search clients, and router behavior. These are a good starting point, not an end-to-end operational test suite.

### Inference and proxy directories

- `all-inference/vision_main.py` serves SigLIP and two image classifiers as part of the combined inference deployment. Classifier outputs are now returned separately as uncalibrated model scores; unknown labels and inference failures are explicit, not converted to zero. The legacy combined-probability field remains null for response compatibility, and the media UI no longer labels low scores authentic or rejects high-score media.
- `all-inference/serve.py` starts the LLM and media APIs together and checks readiness. It is the only supported LLM/media inference deployment; legacy standalone vision deployment workflows were removed. The API requires `VISION_API_KEY` at startup.
- `Inference server/main.py` is a separate text-embedding service with a separate default API key. It is another inference implementation, not evidence that the full product is deployed or integrated correctly.
- `cc_proxy/app.py` proxies only to Common Crawl and Wayback endpoints, which is narrower than an arbitrary URL proxy. It has no evident authentication or rate limit in the app itself; deployment exposure and upstream-use limits should be controlled.
- `.github/workflows/build-all-inference.yml` builds/publishes the combined inference image; it does not run the application test suites. Deployments must configure `ALL_INFERENCE_VISION_URL` in the API and AI-engine environments to the combined endpoint's media port.

### Root scripts, data, submodules, and deployment

- `server/`, `client/`, and `ai_engine/` are the main product components; root `scripts/` and root-level `check*`, `test_*`, `seed_*`, `migrate_*`, and reset files are a mix of setup, probes, data preparation, and database maintenance. The many reset/seed/smoke scripts should be clearly separated from safe production operations; do not run them against a live environment.
- `data/` contains source lists and snapshot/export data. `snapshots/` has 1,118 tracked paths, while the scraper also writes snapshots at runtime. Define licensing, access, retention, deletion, and backup rules for this material.
- `InferenceServer` and `SearchServer` are Git submodules, currently uninitialized. This audit cannot vouch for their code or behavior.
- [`render.yaml`](./render.yaml) declares a Node web service only. It does not define the Python/Celery worker or inference deployment. The API health check verifies PostgreSQL/Neo4j connectivity, not end-to-end ingestion.
- The repository has multiple overlapping deployment shapes: Render web service, root Dockerfile, separate inference containers, Hugging Face/Google deployment workflows, and submodules. A release manifest should state which combinations are supported and tested.

## Prioritized issues blocking newsroom/investigator reliance

### P0 — Access-control baseline implemented; authorization still needs integrated verification

[`server/routes/auth.js`](./server/routes/auth.js) now requires an explicit strong JWT secret, verifies HS256 tokens, reloads active roles, and prevents ordinary registration/invites from creating administrators. [`server/middleware/projectAccess.js`](./server/middleware/projectAccess.js) enforces project membership and viewer write denial. The client carries its selected workspace on API requests. Focused middleware tests cover ambiguous membership, IDOR denial, viewer write denial, and authorized context.

**Remaining gate:** no PostgreSQL-backed migration test or deployed-origin/browser-cookie test has run. Confirm authorization on every route, review admin-only global operations, and verify secret rotation/session revocation behavior before production.

### P0 — Project boundaries implemented in application paths; shared Neo4j remains globally partitioned

Investigations and internal ingestion are project-scoped; B2B keys/results are project-bound; the firehose is admin-cookie-only; project URL identity is distinct from public URL identity; discovery workers propagate project scope; and unowned legacy investigations/internal URLs/articles/claims are quarantined. Private scraped URLs do not trigger external Wayback archival.

Project-member graph exploration now uses PostgreSQL as the authorization source: it reads only committed claims attached to the selected project or non-quarantined public sources, and builds the neighborhood without querying Neo4j. Human-review and source-document reads use the same source scope. The shared Neo4j graph remains unpartitioned; global article/chat/admin operations and entity merging therefore remain restricted to platform administrators. Project graph results intentionally omit Neo4j-only ontology paths and shared-graph article summaries rather than risk cross-project disclosure.

Admins can create organizations and projects from Account Settings, select the new project, and generate project-scoped invitations. Project viewers can explore but the client hides investigation/review write controls, while server authorization remains authoritative. Shared sources remain globally identified, and some server-side workflows still use external search/model providers; the data-processing policy and egress boundary need explicit verification. There are still no database-backed cross-project tests, row-level policies, or full end-to-end tests for reports, exports, graph, and event delivery. Do not describe this as complete tenant isolation.

### P0 — Private URL archival is disabled; SSRF/egress boundary remains open

[`ai_engine/pipeline/2_scrape.py`](./ai_engine/pipeline/2_scrape.py) now skips the Wayback save request for project-owned URLs. This closes that specific implicit disclosure path, but public URLs may still be archived and browser navigation/subresources remain capable of reaching internal or local network addresses.

**Remaining gate:** block private/loopback/link-local destinations after DNS resolution and redirects, restrict worker egress at the network layer, isolate the browser, and test with a controlled security harness. Do not send private investigation links to external services without an explicit configured policy.

### P1 — User-submitted URL fetching needs SSRF/egress controls

[`server/routes/ingest.js`](./server/routes/ingest.js) performs URL parsing but does not show strict scheme/host/network restrictions; [`ai_engine/pipeline/2_scrape.py`](./ai_engine/pipeline/2_scrape.py) navigates to queued URLs with Playwright. This is an SSRF and network-boundary risk until redirects, DNS resolution, private/loopback/link-local destinations, and browser subresource requests are controlled.

**Fix:** allow only intended schemes and approved hosts where possible; block private and local address ranges after DNS resolution and every redirect; restrict worker egress at the network layer; isolate the browser; set request/response and resource limits; test against a controlled security test harness.

### P1 — Evidence/routing scores and search discovery are not truth verification

[`ai_engine/core/epistemic_trust.py`](./ai_engine/core/epistemic_trust.py) remains a hand-set heuristic, not a calibrated probability. [`ai_engine/pipeline/10_revalidation.py`](./ai_engine/pipeline/10_revalidation.py) now stores search-result title, source, query, URL, timestamp, and the original snippet as explicitly unverified discovery metadata, queues linked pages for normal capture, and never adds snippets directly as corroboration. Repeat discoveries are appended even when a URL is already queued. Claim routing remains human-reviewed.

**Remaining release gate:** keep scores labeled as heuristics and require explicit human review for consequential claims. Do not enable automatic routing or make accuracy claims until a held-out, independently adjudicated dataset supports published precision/recall, calibration, coverage, and subgroup error rates. The evaluation workflow currently has no real gold labels.

### P1 — Media classifier outputs are not forensic conclusions

[`all-inference/vision_main.py`](./all-inference/vision_main.py), [`server/routes/media.js`](./server/routes/media.js), and [`MediaPortal.jsx`](./client/src/pages/MediaPortal.jsx) now keep classifier outputs separate, return unavailable rather than a zero fallback, and avoid authenticity verdicts. The combined deployment serves both language and media inference; the former standalone deployment code was removed.

**Remaining release gate:** configure `ALL_INFERENCE_VISION_URL` and required credentials in deployments, then retire the old deployed service only after validating the combined endpoint. Model scores still need versioned benchmarks across image sources, transformations, and relevant subgroups before any forensic use; retain human review and do not call them probabilities.

### P1 — Production worker/deployment reliability is not established

[`render.yaml`](./render.yaml) defines only the Node API/UI, while the Python engine and inference services are separately started. [`celery_app.py`](./ai_engine/celery_app.py) defaults to SQLite. The health endpoint checks databases but not worker/queue/inference readiness. Scheduler query exceptions can appear as zero pressure, and active investigations can pause background work.

**Fix:** publish one supported deployment topology; use a production broker; build immutable images with locked dependencies; supervise/restart workers; expose worker, queue-age, failure, and inference health; make jobs idempotent and recoverable; centralize migrations; add backup/restore and load tests.

### P2 — Automated verification and release controls are incomplete

The current local run reports **143 AI-engine tests** and **35 server tests** passing. The client production build succeeds, with a 1.15 MB minified JavaScript chunk warning noted above. Database-backed migration/integration coverage remains unverified; local unit/build results do not prove deployment reliability.

**Fix:** run these suites in CI; add database-backed migration/integration tests; add end-to-end tests for tenant denial, evidence citation fidelity, queue failures, and explicit error states.

## Value and build recommendation

### Current value

As code, this is a substantial prototype with real engineering work: multiple services, a graph/data model, an investigation pipeline, UI, provenance capture, human review, and an evaluation framework. As a product, it is not yet a deployable newsroom-grade platform because correctness is unmeasured and confidentiality/access guarantees are not demonstrated.

There is no factual basis in the repository to give it a dollar valuation. A buyer or newsroom would need evidence of adoption, customer willingness to pay, defensible data rights, recurring operating cost, retention, reliability, and independently measured quality. Without that, it is an **engineering asset and product option**, not a proven business.

### Potential

The strongest opportunity is an **evidence operations platform**:

- monitor a beat or topic and surface new/repeated claims;
- preserve source artifacts and exact passages with timestamps and hashes;
- show claim identity, source lineage, contradictions, uncertainty, and changes over time;
- help analysts coordinate review and investigations;
- produce auditable, source-linked reports and exportable case files;
- integrate into newsroom tools and respect customer-specific retention, access, and privacy.

The score should be subordinate to evidence and human judgment. Product trust will come from showing exactly why a claim was surfaced, what sources support or contradict it, what is missing, and who reviewed it.

## Recommended sequence to become a real product

1. **Secure the boundary first:** role-based permissions, tenant/project isolation, fail-closed secrets, safe API key entitlement, private-data archive opt-out, URL/egress restrictions, and explicit handling for internal evidence.
2. **Make evidence auditable:** preserve original source, exact quoted passage, capture time, source URL, content hash, retrieval method, parser/model version, and every human/system action. Distinguish original source material, search snippets, model inferences, and human conclusions.
3. **Choose one initial customer workflow:** newsroom monitoring and repeat-claim tracking. Avoid trying to sell fact-checking, deepfake detection, OSINT, a general graph, and enterprise data ingestion as one product at once.
4. **Earn quality claims:** populate versioned development and holdout sets with independent adjudication; benchmark extraction, citation accuracy, duplicate matching, stance, and human-review coverage; measure calibration and false-positive cost by domain/language/topic; release-gate every model/prompt/source-policy change.
5. **Harden operations:** managed queue, worker supervision, centralized migrations, structured error reporting, bounded retries, backups/restore tests, monitoring, rate limits, deterministic builds, and documented supported deployments.
6. **Build newsroom controls:** project membership and roles, private-by-default data, retention/deletion controls, audit exports, provider/data-residency selection, licensing review, and human approval for publication-impacting conclusions.
7. **Only then expand automation:** enable automation selectively for low-risk triage tasks whose measured error rates meet an agreed threshold. Keep high-impact claims and media-authenticity judgments human-reviewed.

## Validation performed

- `python -m pytest ai_engine/tests`: 143 passed (previous validation run).
- `node --test server/tests/*.test.js`: 35 passed.
- `npm run build --prefix client`: passed; main bundle about 1.15 MB minified.
- No live PostgreSQL/Neo4j migration or combined Docker-image build was run.
