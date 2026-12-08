const test = require('node:test');
const assert = require('node:assert/strict');
const graphRouter = require('../routes/graph');

test('claim detail has one rich handler with the legacy entity and evidence fields', async () => {
  const claimRoutes = graphRouter.stack.filter(
    layer => layer.route?.path === '/claim/:id' && layer.route.methods.get
  );
  assert.equal(claimRoutes.length, 1);

  const record = {
    claim: { id: 'claim-1', subject: 'Applicant', object: 'Grant' },
    subject: { name: 'Applicant' },
    object: { name: 'Grant' },
    evidence: [{ raw_text: 'Supporting quote' }],
    original_source: 'Original source',
    published_by: 'Publisher',
    source_trust: 0.8,
    article_title: 'Evidence article',
    supersedes: null,
    superseded_by: null,
    confirmed_by: ['Regulator'],
  };
  const calls = [];
  const auditRecord = {
    id: 17,
    subject: 'Applicant',
    claim_statement: 'Applicant applied for a grant.',
    predicate: 'APPLIED_FOR',
    object_entity: 'Grant',
    temporal_anchor: null,
    spatial_anchor: null,
    quote_context: 'Applicant applied for the grant.',
    extraction_confidence: 0.9,
    model_version: 'model-v1',
    prompt_version: 'prompt-v1',
    ai_metadata: { source_passage_verbatim: true, source_passage_origin: 'SOURCE_DOCUMENT' },
    status: 'GRAPH_COMMITTED',
    lifecycle: 'ACTIVE',
    extracted_at: '2026-01-01T00:00:00Z',
    document_title: 'Source article',
    author: 'A. Writer',
    publish_date: '2025-12-30T00:00:00Z',
    captured_at: '2026-01-01T00:00:00Z',
    document_sha256: 'digest',
    snapshot_path: 'snapshots/digest.html.gz',
    source_url: 'https://example.test/article',
    archive_url: 'https://archive.test/article',
    ingested_at: '2026-01-01T00:00:00Z',
    publisher: 'Example Publisher',
    publisher_domain: 'example.test',
    internet_original_url: null,
    internet_original_source: null,
    internet_original_date: null,
    automated_stance: 'CONTRADICTS',
    matched_claim_id: '16',
    match_similarity: 0.9,
    stance_method: 'MODEL_INFERRED',
    stance_model_version: 'model-v1',
    stance_prompt_version: 'stance-v1',
    stance_assessed_at: '2026-01-01T00:01:00Z',
    assessment_history: [{
      stage: 'STAGE_5',
      stance: 'CORROBORATES',
      matchedClaimId: '16',
      similarity: 0.9,
      method: 'MODEL_INFERRED',
      modelVersion: 'model-v1',
      promptVersion: 'stance-v1',
      assessedAt: '2026-01-01T00:01:00Z',
    }],
    matched_passage: 'A related passage.',
    matched_document_title: 'Prior report',
    matched_author: 'B. Writer',
    matched_publish_date: '2025-12-29T00:00:00Z',
    matched_document_sha256: 'prior-digest',
    matched_snapshot_path: 'snapshots/prior.html.gz',
    matched_source_url: 'https://example.test/prior',
    matched_publisher: 'Prior Publisher',
    passage_is_exact: true,
    passage_start: 10,
    related_passages: [],
    human_reviews: [],
  };
  const pgClient = {
    async query(query, params) {
      calls.push({ query, params, type: 'postgres' });
      return { rows: [auditRecord], rowCount: 1 };
    },
    release() {},
  };
  const session = {
    async run(query, params) {
      calls.push({ query, params, type: 'neo4j' });
      return { records: [{ toObject: () => record }] };
    },
    async close() {},
  };
  const req = {
    params: { id: 'claim-1' },
    app: {
      locals: {
        neo4j: { session: () => session },
        pgPool: { connect: async () => pgClient },
      },
    },
  };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    set(headers) {
      this.headers = headers;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
  };
  const handler = claimRoutes[0].route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /FIRST_REPORTED_BY/);
  assert.equal(calls[0].params.id, 'claim-1');
  assert.equal(res.body.subject.name, 'Applicant');
  assert.equal(res.body.object.name, 'Grant');
  assert.deepEqual(res.body.evidences, record.evidence);
  assert.equal(res.body.original_source, 'Original source');
  assert.deepEqual(res.body.confirmed_by, ['Regulator']);
  assert.equal(res.body.audit.sourceDocument.author, 'A. Writer');
  assert.equal(res.body.audit.sourcePassage.exactMatch, true);
  assert.equal(res.body.audit.automatedAssessment.isSourceVerification, false);
  assert.equal(res.body.audit.assessmentHistory[0].stage, 'STAGE_5');
  assert.deepEqual(res.body.audit.humanReview.events, []);
});

test('captured source endpoint returns the stored text with its version metadata', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/claim/:id/source' && layer.route.methods.get
  );
  assert.ok(route);
  const queryCalls = [];
  const req = {
    params: { id: '17' },
    app: {
      locals: {
        pgPool: {
          async connect() {
            return {
              async query(query, params) {
                queryCalls.push({ query, params });
                return {
                  rows: [{
                    raw_text: 'Captured source text.',
                    content_sha256: 'digest',
                    snapshot_path: 'snapshots/digest.html.gz',
                    url: 'https://example.test/article',
                  }],
                };
              },
              release() {},
            };
          },
        },
      },
    },
  };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(headers) {
      this.headers = headers;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(queryCalls[0].params[0], 17);
  assert.equal(res.body, 'Captured source text.');
  assert.equal(res.headers['X-Document-SHA256'], 'digest');
});

test('captured source endpoint can return the original transcript separately from translated text', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/claim/:id/source' && layer.route.methods.get
  );
  const req = {
    params: { id: '17' },
    query: { transcript: 'source' },
    app: {
      locals: {
        pgPool: {
          async connect() {
            return {
              async query() {
                return {
                  rows: [{
                    raw_text: 'They asked me to pay the fee.',
                    metadata: {
                      source_transcript: 'They asked me to pay the fee in Luganda.',
                      translation_text: 'They asked me to pay the fee.',
                    },
                  }],
                };
              },
              release() {},
            };
          },
        },
      },
    },
  };
  const res = {
    set(headers) {
      this.headers = headers;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(res.body, 'They asked me to pay the fee in Luganda.');
  assert.equal(res.headers['X-Document-Text-Origin'], 'SPEECH_TO_TEXT');
});

test('captured source-file endpoint rejects a snapshot path outside its filename contract', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/claim/:id/source-file' && layer.route.methods.get
  );
  assert.ok(route);
  const req = {
    params: { id: '17' },
    app: {
      locals: {
        pgPool: {
          async connect() {
            return {
              async query() {
                return { rows: [{ snapshot_path: 'snapshots/not-a-managed-snapshot' }] };
              },
              release() {},
            };
          },
        },
      },
    },
  };
  const res = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(res.statusCode, 404);
  assert.match(res.body.error, /snapshot path is invalid/);
});
