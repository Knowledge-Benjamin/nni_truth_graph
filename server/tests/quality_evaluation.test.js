const test = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
const {
  ACCEPTANCE_THRESHOLDS,
  calculateEvaluation,
  evaluationCountKey,
  validateCase,
  validateGoldLabel,
} = require('../lib/qualityEvaluation');
const calibrationRouter = require('../routes/calibration');

function evaluationCase(fields) {
  return {
    dataset_version: 'dataset-v1',
    system_version: 'system-v1',
    model_version: 'model-v1',
    ...fields,
  };
}

function taskResult(result, task) {
  return result.groups[0].tasks[task];
}

test('extraction evaluation counts unmatched claims and omissions separately', () => {
  const result = calculateEvaluation([evaluationCase({
    task: 'EXTRACTION_FIDELITY',
    status: 'ADJUDICATED',
    prediction: { claims: [{ id: 'p1', statement: 'One' }, { id: 'p2', statement: 'Two' }] },
    gold_label: {
      referenceClaims: [{ id: 'r1', statement: 'One' }, { id: 'r2', statement: 'Three' }],
      matches: [{ predictionId: 'p1', referenceId: 'r1' }],
    },
  })]);

  assert.deepEqual(taskResult(result, 'EXTRACTION_FIDELITY').metrics, {
    truePositive: 1,
    falsePositive: 1,
    falseNegative: 1,
    precision: 0.5,
    recall: 0.5,
    f1: 0.5,
  });
  assert.equal(taskResult(result, 'EXTRACTION_FIDELITY').releaseGate, 'INSUFFICIENT_DATA');
  assert.equal(result.source, 'HUMAN_ADJUDICATED_EVALUATION_CASES');
  assert.equal(result.excludesPipelineAcceptanceAsTruth, true);
});

test('uncertain and pending cases remain outside scoring denominators', () => {
  const result = calculateEvaluation([
    evaluationCase({
      task: 'CITATION_ACCURACY',
      status: 'UNCERTAIN',
      prediction: { citation: {} },
      gold_label: null,
    }),
    evaluationCase({
      task: 'CITATION_ACCURACY',
      status: 'PENDING',
      prediction: { citation: {} },
      gold_label: null,
    }),
  ], {
    [evaluationCountKey('dataset-v1', 'system-v1', 'model-v1', 'CITATION_ACCURACY')]: 2,
  });

  assert.equal(taskResult(result, 'CITATION_ACCURACY').adjudicatedCases, 0);
  assert.equal(taskResult(result, 'CITATION_ACCURACY').reviewableCases, 2);
  assert.equal(taskResult(result, 'CITATION_ACCURACY').metrics.citationAccuracy, null);
  assert.equal(taskResult(result, 'CITATION_ACCURACY').releaseGate, 'INSUFFICIENT_DATA');
});

test('citation evaluation reports both source correctness and exact passage rate', () => {
  const result = calculateEvaluation([
    evaluationCase({
      task: 'CITATION_ACCURACY',
      status: 'ADJUDICATED',
      prediction: { citation: { sourceId: 'source-1', passage: 'Quoted text' } },
      gold_label: { citationCorrect: true, passageExact: false },
    }),
  ]);

  assert.equal(taskResult(result, 'CITATION_ACCURACY').metrics.citationAccuracy, 1);
  assert.equal(taskResult(result, 'CITATION_ACCURACY').metrics.exactPassageRate, 0);
});

test('stance metrics preserve abstentions and expose coverage', () => {
  const result = calculateEvaluation([
    evaluationCase({
      task: 'STANCE_CLASSIFICATION',
      status: 'ADJUDICATED',
      prediction: { stance: 'ABSTAIN' },
      gold_label: { stance: 'CONTRADICTS' },
    }),
    evaluationCase({
      task: 'STANCE_CLASSIFICATION',
      status: 'ADJUDICATED',
      prediction: { stance: 'SUPPORTS' },
      gold_label: { stance: 'SUPPORTS' },
    }),
  ]);

  assert.equal(taskResult(result, 'STANCE_CLASSIFICATION').metrics.abstained, 1);
  assert.equal(taskResult(result, 'STANCE_CLASSIFICATION').metrics.coverage, 0.5);
  assert.equal(taskResult(result, 'STANCE_CLASSIFICATION').metrics.perClass.CONTRADICTS.recall, 0);
});

test('all task gates remain insufficient until 300 adjudicated holdout cases exist', () => {
  const cases = Array.from({ length: 299 }, (_, index) => evaluationCase({
    task: 'DUPLICATE_MATCHING',
    status: 'ADJUDICATED',
    prediction: { isDuplicate: index % 2 === 0 },
    gold_label: { isDuplicate: index % 2 === 0 },
  }));
  const result = calculateEvaluation(cases);

  assert.equal(ACCEPTANCE_THRESHOLDS.minimumAdjudicatedCases, 300);
  assert.equal(taskResult(result, 'DUPLICATE_MATCHING').releaseGate, 'INSUFFICIENT_DATA');
});

test('citation gate is measured only from a sufficiently sized adjudicated set', () => {
  const cases = Array.from({ length: 300 }, () => evaluationCase({
    task: 'CITATION_ACCURACY',
    status: 'ADJUDICATED',
    prediction: { citation: { sourceId: 'source-1', passage: 'Captured quotation' } },
    gold_label: { citationCorrect: true, passageExact: true },
  }));
  const result = calculateEvaluation(cases);

  assert.equal(taskResult(result, 'CITATION_ACCURACY').releaseGate, 'MEETS_TARGET');
  assert.equal(taskResult(result, 'CITATION_ACCURACY').metrics.citationAccuracy, 1);
  assert.equal(taskResult(result, 'CITATION_ACCURACY').metrics.exactPassageRate, 1);
});

test('evaluation metrics and review counts never pool dataset or system versions', () => {
  const result = calculateEvaluation([
    evaluationCase({
      task: 'CITATION_ACCURACY',
      status: 'ADJUDICATED',
      prediction: { citation: { sourceId: 'source-1', passage: 'Passage' } },
      gold_label: { citationCorrect: true, passageExact: true },
    }),
    evaluationCase({
      dataset_version: 'dataset-v1',
      system_version: 'system-v2',
      model_version: 'model-v2',
      task: 'CITATION_ACCURACY',
      status: 'ADJUDICATED',
      prediction: { citation: { sourceId: 'source-1', passage: 'Passage' } },
      gold_label: { citationCorrect: false, passageExact: false },
    }),
  ], {
    [evaluationCountKey('dataset-v1', 'system-v1', 'model-v1', 'CITATION_ACCURACY')]: 3,
  });

  assert.equal(result.groups.length, 2);
  const firstVersion = result.groups.find(group => group.systemVersion === 'system-v1');
  const secondVersion = result.groups.find(group => group.systemVersion === 'system-v2');
  assert.equal(firstVersion.tasks.CITATION_ACCURACY.adjudicatedCases, 1);
  assert.equal(firstVersion.tasks.CITATION_ACCURACY.reviewableCases, 3);
  assert.equal(firstVersion.tasks.CITATION_ACCURACY.metrics.citationAccuracy, 1);
  assert.equal(secondVersion.tasks.CITATION_ACCURACY.adjudicatedCases, 1);
  assert.equal(secondVersion.tasks.CITATION_ACCURACY.reviewableCases, 0);
  assert.equal(secondVersion.tasks.CITATION_ACCURACY.metrics.citationAccuracy, 0);
});

test('task input and adjudicated extraction matches are schema-validated', () => {
  assert.throws(() => validateCase(
    'DUPLICATE_MATCHING',
    { leftClaim: { statement: 'Left claim' }, rightClaim: { statement: 'Right claim' } },
    { isDuplicate: 'yes' },
  ), /must be boolean/);

  assert.throws(() => validateGoldLabel(
    'EXTRACTION_FIDELITY',
    {
      referenceClaims: [{ id: 'r1', statement: 'One' }],
      matches: [{ predictionId: 'missing', referenceId: 'r1' }],
    },
    { claims: [{ id: 'p1', statement: 'One' }] },
  ), /unknown prediction claim/);
});

test('legacy curve endpoint no longer scores pipeline status as truth', async () => {
  const route = calibrationRouter.stack.find(
    layer => layer.route?.path === '/curve' && layer.route.methods.get
  );
  const queries = [];
  const req = {
    app: {
      locals: {
        pgPool: {
          async query(query) {
            queries.push(query);
            return { rows: [] };
          },
        },
      },
    },
  };
  const res = {
    json(body) {
      this.body = body;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  assert.equal(res.body.evaluation.source, 'HUMAN_ADJUDICATED_EVALUATION_CASES');
  assert.equal(res.body.evaluation.groups.length, 0);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /quality_evaluation_cases/);
  assert.match(queries[0], /dataset_split = 'HOLDOUT'/);
  assert.doesNotMatch(queries[0], /extracted_claims/);
});

test('evaluation metrics and queue counts use one consistent database snapshot', async () => {
  const route = calibrationRouter.stack.find(
    layer => layer.route?.path === '/curve' && layer.route.methods.get
  );
  let queryCount = 0;
  const req = {
    app: {
      locals: {
        pgPool: {
          async query() {
            queryCount += 1;
            return {
              rows: [
                {
                  task: 'CITATION_ACCURACY',
                  dataset_version: 'dataset-v1',
                  system_version: 'system-v1',
                  model_version: 'model-v1',
                  status: 'ADJUDICATED',
                  prediction: { citation: { sourceId: 'source-1', passage: 'Text' } },
                  gold_label: { citationCorrect: true, passageExact: true },
                },
                {
                  task: 'CITATION_ACCURACY',
                  dataset_version: 'dataset-v1',
                  system_version: 'system-v1',
                  model_version: 'model-v1',
                  status: 'UNCERTAIN',
                  prediction: null,
                  gold_label: null,
                },
              ],
            };
          },
        },
      },
    },
  };
  const res = {
    json(body) {
      this.body = body;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  const citationMetrics = res.body.evaluation.groups[0].tasks.CITATION_ACCURACY;
  assert.equal(queryCount, 1);
  assert.equal(citationMetrics.adjudicatedCases, 1);
  assert.equal(citationMetrics.reviewableCases, 1);
  assert.equal(citationMetrics.metrics.citationAccuracy, 1);
});

test('evaluation review queue filters by workflow stage and paginates', async () => {
  const route = calibrationRouter.stack.find(
    layer => layer.route?.path === '/review-queue' && layer.route.methods.get
  );
  const queries = [];
  const req = {
    query: { task: 'CITATION_ACCURACY', stage: 'ADJUDICATE', page: '2', limit: '5' },
    app: {
      locals: {
        pgPool: {
          async query(statement, parameters) {
            queries.push({ statement, parameters });
            if (statement.includes('GROUP BY status')) {
              return { rows: [{ status: 'NEEDS_ADJUDICATION', count: 8 }] };
            }
            return { rows: [{ id: 21, status: 'NEEDS_ADJUDICATION', created_by: 3, annotator_id: 4 }] };
          },
        },
      },
    },
  };
  const res = {
    json(body) {
      this.body = body;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  assert.equal(queries.length, 2);
  assert.match(queries[1].statement, /created_by, annotator_id/);
  assert.deepEqual(queries[1].parameters, ['CITATION_ACCURACY', 'NEEDS_ADJUDICATION', 5, 5]);
  assert.equal(res.body.total, 8);
  assert.equal(res.body.counts.ANNOTATE, 0);
  assert.equal(res.body.page, 2);
  assert.equal(res.body.cases[0].created_by, 3);
});

test('evaluation case creation requires a frozen system version', async () => {
  const route = calibrationRouter.stack.find(
    layer => layer.route?.path === '/cases' && layer.route.methods.post
  );
  const req = {
    body: {
      caseKey: 'case-1',
      sourceGroupKey: 'source-group-1',
      task: 'DUPLICATE_MATCHING',
      datasetVersion: 'dataset-v1',
      datasetSplit: 'HOLDOUT',
      sourceRefs: [{ type: 'document', id: 'document-1' }],
      input: {
        leftClaim: { statement: 'Left claim' },
        rightClaim: { statement: 'Right claim' },
      },
      prediction: { isDuplicate: false },
    },
    app: { locals: { pgPool: { connect() { throw new Error('must not connect'); } } } },
  };
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /systemVersion is required/);
});

test('evaluation case creation rejects a source group assigned to another split', async () => {
  const route = calibrationRouter.stack.find(
    layer => layer.route?.path === '/cases' && layer.route.methods.post
  );
  const statements = [];
  const client = {
    async query(statement) {
      statements.push(statement);
      if (statement.includes('SELECT dataset_split')) {
        return { rows: [{ dataset_split: 'DEVELOPMENT' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const req = {
    user: { id: 8 },
    body: {
      caseKey: 'case-1',
      sourceGroupKey: 'source-group-1',
      task: 'DUPLICATE_MATCHING',
      datasetVersion: 'dataset-v1',
      datasetSplit: 'HOLDOUT',
      systemVersion: 'system-v1',
      sourceRefs: [{ type: 'document', id: 'document-1' }],
      input: {
        leftClaim: { statement: 'Left claim' },
        rightClaim: { statement: 'Right claim' },
      },
      prediction: { isDuplicate: false },
    },
    app: { locals: { pgPool: { async connect() { return client; } } } },
  };
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /different dataset split/);
  assert.ok(statements.some(statement => statement === 'ROLLBACK'));
  assert.equal(statements.some(statement => statement.includes('INSERT INTO quality_evaluation_cases')), false);
});

test('evaluation case creation persists the system version with the frozen prediction', async () => {
  const route = calibrationRouter.stack.find(
    layer => layer.route?.path === '/cases' && layer.route.methods.post
  );
  const statements = [];
  let insertedCaseParameters;
  const client = {
    async query(statement, parameters) {
      statements.push(statement);
      if (statement.includes('SELECT dataset_split')) {
        return { rows: [{ dataset_split: 'HOLDOUT' }] };
      }
      if (statement.includes('INSERT INTO quality_evaluation_cases')) {
        insertedCaseParameters = parameters;
        return {
          rows: [{
            id: 17,
            task: 'DUPLICATE_MATCHING',
            dataset_version: 'dataset-v1',
            dataset_split: 'HOLDOUT',
            system_version: 'system-v3',
            model_version: null,
            status: 'PENDING',
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  const req = {
    user: { id: 8 },
    body: {
      caseKey: 'case-17',
      sourceGroupKey: 'source-group-17',
      task: 'DUPLICATE_MATCHING',
      datasetVersion: 'dataset-v1',
      datasetSplit: 'HOLDOUT',
      systemVersion: 'system-v3',
      sourceRefs: [{ type: 'document', id: 'document-17' }],
      input: {
        leftClaim: { statement: 'Left claim' },
        rightClaim: { statement: 'Right claim' },
      },
      prediction: { isDuplicate: false },
    },
    app: { locals: { pgPool: { async connect() { return client; } } } },
  };
  const res = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  assert.equal(res.statusCode, 201);
  assert.equal(insertedCaseParameters[5], 'system-v3');
  assert.ok(statements.some(statement => statement === 'COMMIT'));
  assert.equal(res.body.case.system_version, 'system-v3');
});
