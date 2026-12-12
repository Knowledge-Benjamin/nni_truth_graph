# Evaluation protocol

The former generated dataset and its optimization results were synthetic and are removed. Do not treat production acceptance, graph presence, model confidence, or human-review approval as a correctness label.

Evaluation cases are created through the admin-only `/api/calibration/cases` endpoint and must include:

- a unique `caseKey`, dataset version, frozen `systemVersion`, `DEVELOPMENT` or `HOLDOUT` split, and `sourceGroupKey`;
- source references that identify the underlying captured records;
- task input and a frozen system prediction, with model version when available.

`sourceGroupKey` must identify the underlying source group consistently. The database prevents the same source group from appearing in two splits for one task and dataset version, including across system versions. Metrics are reported separately for each dataset, system, and model version; results from different versions are never pooled. Existing records created before system version tracking are retained under `legacy-unspecified` and are not represented as a known system version. Only adjudicated `HOLDOUT` cases contribute to reported metrics. The case creator cannot annotate it, and a second, different reviewer must adjudicate every initial label. Pending, disputed, or uncertain cases remain outside the metric denominator and visible in the review queue.

Task labels:

- `EXTRACTION_FIDELITY`: the adjudicator records the complete set of reference claims and one-to-one matches to extracted claim IDs. Unmatched predictions are false positives; unmatched references are omissions.
- `CITATION_ACCURACY`: label whether the cited source is correct and whether the quoted passage is exact.
- `DUPLICATE_MATCHING`: label whether the two claims are duplicates.
- `STANCE_CLASSIFICATION`: label `SUPPORTS`, `CONTRADICTS`, or `UNRELATED`. An unresolved case is marked `UNCERTAIN`, not forced into a class. A system `ABSTAIN` remains an abstention and its coverage is reported.

Initial release targets are: extraction precision at least 98% and recall at least 90%; citation source and exact-passage accuracy at least 99%; duplicate precision at least 99% and recall at least 95%; stance macro-F1 at least 90%, with support and contradiction precision at least 98%. Each task requires at least 300 adjudicated holdout cases before a gate can be assessed. These are product acceptance targets, not claims about measured performance. The dashboard must show insufficient data until real labels meet the minimums.

For extraction, `prediction.claims` and `label.referenceClaims` are arrays of `{ "id", "statement" }`; the adjudicated label also maps one-to-one matches as `{ "predictionId", "referenceId" }`. For citation, adjudicated labels are `{ "citationCorrect": true|false, "passageExact": true|false }`. Duplicate labels are `{ "isDuplicate": true|false }`. Stance labels are `{ "stance": "SUPPORTS"|"CONTRADICTS"|"UNRELATED" }`.

The initial reviewer submits a label or marks the case uncertain through `/api/calibration/cases/:id/annotate`. A different reviewer finalizes it through `/api/calibration/cases/:id/adjudicate`. Use the case-creation endpoint to freeze source context and system output before reviewers inspect it; retain source snapshots and model versions in every case.

Platform admins can perform this workflow in the separate **Model evaluation** page. It is intentionally distinct from the project-scoped claim review queue; only adjudicated holdout labels contribute to the displayed quality gates.
