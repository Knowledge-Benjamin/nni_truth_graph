const test = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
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
    user: { role: 'admin' },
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
    user: { role: 'admin' },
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
  const handler = route.route.stack[route.route.stack.length - 1].handle;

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
    user: { role: 'admin' },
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
  const handler = route.route.stack[route.route.stack.length - 1].handle;

  await handler(req, res);

  assert.equal(res.body, 'They asked me to pay the fee in Luganda.');
  assert.equal(res.headers['X-Document-Text-Origin'], 'SPEECH_TO_TEXT');
});

test('project contradictions are limited to the selected investigation', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/contradictions' && layer.route.methods.get
  );
  assert.ok(route);
  const calls = [];
  const req = {
    query: {},
    user: { role: 'analyst' },
    projectContext: { projectId: 7, organizationId: 3 },
    investigationContext: { investigationId: 41 },
    app: {
      locals: {
        pgPool: {
          async query(query, params) {
            calls.push({ query, params });
            return calls.length === 1
              ? { rows: [], rowCount: 0 }
              : { rows: [{ total: '0' }], rowCount: 1 };
          },
        },
      },
    },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.query, /ru\.investigation_id = \$3/);
    assert.deepEqual(call.params.slice(0, 3), [7, 3, 41]);
  }
  assert.deepEqual(calls[0].params.slice(3), [0, 50]);
  assert.equal(res.body.total, 0);
});

test('project contradictions require an explicitly selected investigation', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/contradictions' && layer.route.methods.get
  );
  const req = {
    query: {},
    user: { role: 'analyst' },
    projectContext: { projectId: 7, organizationId: 3 },
    app: { locals: { pgPool: { query() { throw new Error('must not query'); } } } },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Select an investigation/);
});

test('project review queue filters a selected concern and returns scoped category counts', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/human-review' && layer.route.methods.get
  );
  assert.ok(route);
  const calls = [];
  const client = {
    async query(query, params) {
      calls.push({ query, params });
      return calls.length === 1
        ? { rows: [], rowCount: 0 }
        : {
          rows: [
            { category: 'ENTITY', count: '4' },
            { category: 'CONFLICT', count: '2' },
          ],
          rowCount: 2,
        };
    },
    release() {},
  };
  const req = {
    query: { page: '1', limit: '10', category: 'ENTITY' },
    user: { role: 'analyst' },
    projectContext: { projectId: 7, organizationId: 3 },
    investigationContext: { investigationId: 41 },
    app: { locals: { pgPool: { connect: async () => client } } },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /ru\.investigation_id = \$3/);
  assert.match(calls[0].query, /matched_ru\.investigation_id = ru\.investigation_id/);
  assert.match(calls[0].query, /red_team_error/);
  assert.match(calls[0].query, /ILIKE 'Named entity type requires/);
  assert.match(calls[0].query, /neo4j_stance = 'CONTRADICTS'/);
  assert.deepEqual(calls[0].params, [7, 3, 41, 'ENTITY', 10, 0]);
  assert.match(calls[1].query, /ru\.investigation_id = \$3/);
  assert.deepEqual(calls[1].params, [7, 3, 41]);
  assert.equal(res.body.total, 4);
  assert.deepEqual(res.body.counts, {
    ALL: 6, EVIDENCE: 0, ENTITY: 4, CONFLICT: 2, ERROR: 0, OTHER: 0,
  });
  assert.equal(res.body.category, 'ENTITY');
});

test('human review rejects unsupported concern filters before querying the database', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/human-review' && layer.route.methods.get
  );
  let queried = false;
  const req = {
    query: { category: 'MUTATION' },
    user: { role: 'analyst' },
    projectContext: { projectId: 7, organizationId: 3 },
    investigationContext: { investigationId: 41 },
    app: { locals: { pgPool: { connect: async () => { queried = true; } } } },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const handler = route.route.stack.find(layer => layer.method === 'get').handle;

  await handler(req, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Invalid human review category/);
  assert.equal(queried, false);
});

test('technical review retry requeues red-team processing without a graph outbox decision', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/human-review/:id/resolve' && layer.route.methods.post
  );
  const calls = [];
  const client = {
    async query(query, params) {
      calls.push({ query, params });
      if (query.trim() === 'BEGIN' || query.trim() === 'COMMIT') {
        return { rows: [], rowCount: 0 };
      }
      if (/^\s*SELECT ec\.id/.test(query)) {
        return {
          rows: [{
            id: 17,
            status: 'HUMAN_REVIEW',
            lifecycle: 'ACTIVE',
            ai_metadata: { red_team_error: 'temporary inference timeout' },
          }],
          rowCount: 1,
        };
      }
      if (/^\s*UPDATE extracted_claims/.test(query)) {
        return {
          rows: [{
            id: 17,
            status: 'PROCESSING',
            lifecycle: 'ACTIVE',
            ai_metadata: { red_team_retry_count: 1 },
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const req = {
    params: { id: '17' },
    body: { decision: 'RETRY', note: 'Inference service is responding again.' },
    user: { id: 8, email: 'analyst@example.test', role: 'analyst' },
    projectContext: { projectId: 7, organizationId: 3 },
    investigationContext: { investigationId: 41 },
    app: { locals: { pgPool: { connect: async () => client } } },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const handler = route.route.stack.find(layer => layer.method === 'post').handle;

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.decision, 'RETRY');
  assert.match(res.body.message, /queued for retry/);
  const update = calls.find(call => /^\s*UPDATE extracted_claims/.test(call.query));
  assert.match(update.query, /'red_team_error'/);
  assert.deepEqual(update.params, [
    'PROCESSING', 'STAGE_8_MUTATION_QUEUE', 'ACTIVE', false, true, '17',
  ]);
  assert.ok(calls.some(call => /INSERT INTO claim_review_events/.test(call.query)));
  assert.ok(!calls.some(call => /INSERT INTO graph_outbox/.test(call.query)));
});

test('technical review retry cannot be used to bypass a factual review hold', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/human-review/:id/resolve' && layer.route.methods.post
  );
  const calls = [];
  const client = {
    async query(query) {
      calls.push(query);
      if (query.trim() === 'BEGIN' || query.trim() === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (/^\s*SELECT ec\.id/.test(query)) {
        return {
          rows: [{
            id: 17,
            status: 'HUMAN_REVIEW',
            lifecycle: 'ACTIVE',
            ai_metadata: { human_review_reason: 'Named entity type requires human review' },
          }],
          rowCount: 1,
        };
      }
      throw new Error('Unexpected query');
    },
    release() {},
  };
  const req = {
    params: { id: '17' },
    body: { decision: 'RETRY', note: 'Try again.' },
    user: { id: 8, email: 'analyst@example.test', role: 'analyst' },
    projectContext: { projectId: 7, organizationId: 3 },
    investigationContext: { investigationId: 41 },
    app: { locals: { pgPool: { connect: async () => client } } },
  };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const handler = route.route.stack.find(layer => layer.method === 'post').handle;

  await handler(req, res);

  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /Only red-team processing failures/);
  assert.equal(calls.some(query => /^\s*UPDATE extracted_claims/.test(query)), false);
});

test('project graph search reads only committed rows from the selected investigation', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/search' && layer.route.methods.get
  );
  const calls = [];
  const req = {
    query: { q: 'Horizon', type: 'claim' },
    user: { role: 'user' },
    projectContext: { projectId: 23, organizationId: 4, systemAdmin: false },
    investigationContext: { investigationId: 55 },
    app: {
      locals: {
        pgPool: {
          async query(query, params) {
            calls.push({ query, params });
            return { rows: [{
              id: 91,
              subject: 'Horizon Grant',
              predicate: 'CHARGES',
              object_entity: 'Processing Fee',
              epistemic_score: 0.41,
              lifecycle: 'ACTIVE',
            }] };
          },
        },
      },
    },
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

  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /ru\.project_id = \$1/);
  assert.match(calls[0].query, /ru\.organization_id = \$2/);
  assert.match(calls[0].query, /ru\.investigation_id = \$4/);
  assert.doesNotMatch(calls[0].query, /ru\.project_id IS NULL/);
  assert.match(calls[0].query, /ec\.status = 'GRAPH_COMMITTED'/);
  assert.deepEqual(calls[0].params, [23, 4, '%Horizon%', 55, 20]);
  assert.equal(res.body.claims[0].id, '91');
});

test('project graph search requires a selected investigation', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/search' && layer.route.methods.get
  );
  const req = {
    query: { q: 'Horizon', type: 'claim' },
    user: { role: 'user' },
    projectContext: { projectId: 23, organizationId: 4, systemAdmin: false },
    app: { locals: {} },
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

  await route.route.stack[route.route.stack.length - 1].handle(req, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Select an investigation/);
});

test('project entity details scope claim rows and return the full visible mention count', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/entity/:name' && layer.route.methods.get
  );
  const calls = [];
  const req = {
    params: { name: 'Horizon Grant' },
    user: { role: 'user' },
    projectContext: { projectId: 23, organizationId: 4, systemAdmin: false },
    investigationContext: { investigationId: 55 },
    app: {
      locals: {
        pgPool: {
          async query(query, params) {
            calls.push({ query, params });
            if (calls.length === 1) {
              return { rows: [{
                id: 91,
                subject: 'Horizon Grant',
                predicate: 'CHARGES',
                object_entity: 'Processing Fee',
                lifecycle: 'ACTIVE',
                epistemic_score: 0.41,
              }] };
            }
            return { rows: [{ mentions: '8' }] };
          },
        },
      },
    },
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

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].params, [23, 4, 'Horizon Grant', 55, 200]);
  assert.deepEqual(calls[1].params, [23, 4, 'Horizon Grant', 55]);
  assert.equal(res.body.mentions, 8);
});

test('project neighborhood builds claim and evidence nodes without querying the global graph', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/graph/neighborhood/:name' && layer.route.methods.get
  );
  const req = {
    params: { name: 'Horizon Grant' },
    query: { show_all: 'true', limit: '60', scope: 'internal' },
    user: { role: 'user' },
    projectContext: { projectId: 23, organizationId: 4, systemAdmin: false },
    investigationContext: { investigationId: 55 },
    app: {
      locals: {
        pgPool: {
          async query(query, params) {
            if (params.length === 6) {
              assert.match(query, /ru\.project_id = \$1/);
              assert.match(query, /ec\.status = 'GRAPH_COMMITTED'/);
              assert.match(query, /ru\.investigation_id = \$5/);
              assert.deepEqual(params, [23, 4, 'Horizon Grant', true, 55, 60]);
              return { rows: [{
                id: 91,
                subject: 'Horizon Grant',
                predicate: 'CHARGES',
                object_entity: 'Processing Fee',
                lifecycle: 'ACTIVE',
                epistemic_score: 0.41,
                extraction_confidence: 0.8,
                quote_context: 'The application asks for a processing fee.',
                article_title: 'Application details',
                source_url: 'https://example.test/grant',
                source_name: 'Example',
              }] };
            }
            assert.deepEqual(params, [23, 4, ['Horizon Grant', 'Processing Fee'], 55]);
            return { rows: [{ name: 'Horizon Grant', mentions: '4' }, { name: 'Processing Fee', mentions: '2' }] };
          },
        },
      },
    },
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

  assert.equal(res.body.focal, 'Horizon Grant');
  assert.ok(res.body.nodes.some(node => node.id === 'c:91'));
  assert.ok(res.body.nodes.some(node => node.id === 'ev:91'));
  assert.ok(res.body.edges.some(edge => edge.type === 'SUPPORTED_BY'));
});

test('project claim detail returns source provenance without opening a global Neo4j session', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/claim/:id' && layer.route.methods.get
  );
  const calls = [];
  const req = {
    params: { id: '91' },
    user: { role: 'user' },
    projectContext: { projectId: 23, organizationId: 4, systemAdmin: false },
    investigationContext: { investigationId: 55 },
    app: {
      locals: {
        pgPool: {
          async query(query, params) {
            calls.push({ query, params });
            if (calls.length === 1) {
              return { rows: [{
                id: 91,
                subject: 'Horizon Grant',
                predicate: 'CHARGES',
                object_entity: 'Processing Fee',
                lifecycle: 'ACTIVE',
                status: 'GRAPH_COMMITTED',
                quote_context: 'The application asks for a processing fee.',
                ai_metadata: { source_passage_origin: 'SOURCE_DOCUMENT' },
                extraction_confidence: 0.8,
                article_title: 'Application details',
                source_url: 'https://example.test/grant',
                source_name: 'Example',
                author: 'A. Writer',
                publish_date: '2025-12-01',
                captured_at: '2025-12-02',
                ingested_at: '2025-12-02',
                content_sha256: 'digest',
                archive_url: 'https://archive.test/grant',
              }] };
            }
            return { rows: [{
              passage_is_exact: true,
              passage_start: 18,
              related_passages: [{ passage: 'A corroborating passage.' }],
              assessment_history: [],
              human_reviews: [{ decision: 'APPROVE' }],
            }] };
          },
        },
      },
    },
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

  assert.equal(calls.length, 2);
  assert.match(calls[0].query, /ru\.project_id = \$1/);
  assert.match(calls[1].query, /matchedClaimId/);
  assert.doesNotMatch(calls[1].query, /project_id IS NULL|organization_id IS NULL/);
  assert.deepEqual(calls[0].params, [23, 4, 55, '91']);
  assert.deepEqual(calls[1].params, [23, 4, 55, '91']);
  assert.match(calls[0].query, /ru\.investigation_id = \$3/);
  assert.doesNotMatch(calls[1].query, /project_id IS NULL|organization_id IS NULL/);
  assert.equal(res.body.audit.sourceDocument.author, 'A. Writer');
  assert.equal(res.body.audit.sourcePassage.exactMatch, true);
  assert.equal(res.body.audit.sourcePassage.start, 18);
  assert.equal(res.body.audit.relatedPassages.length, 1);
  assert.equal(res.body.audit.humanReview.events[0].decision, 'APPROVE');
});

test('captured source-file endpoint rejects a snapshot path outside its filename contract', async () => {
  const route = graphRouter.stack.find(
    layer => layer.route?.path === '/claim/:id/source-file' && layer.route.methods.get
  );
  assert.ok(route);
  const req = {
    params: { id: '17' },
    user: { role: 'admin' },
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
