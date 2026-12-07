const test = require('node:test');
const assert = require('node:assert/strict');
const { getReviewResolutionUpdate, processOutbox } = require('../outbox_worker');

test('approval re-enters the pipeline at stage 6 dedup', () => {
  const update = getReviewResolutionUpdate('APPROVE');

  assert.match(update.sql, /STAGE_6_DEDUP/);
  assert.match(update.sql, /status = 'PROCESSING'/);
  assert.equal(update.status, 'PROCESSING');
  assert.equal(update.pipelineStage, 'STAGE_6_DEDUP');
});

test('rejection keeps the claim out of mutation', () => {
  const update = getReviewResolutionUpdate('REJECT');

  assert.match(update.sql, /status = 'AUTO_REJECT'/);
  assert.equal(update.pipelineStage, null);
});

test('retraction updates persisted lifecycle state', () => {
  const update = getReviewResolutionUpdate('RETRACT');

  assert.match(update.sql, /lifecycle = 'RETRACTED'/);
  assert.match(update.sql, /valid_until = CURRENT_TIMESTAMP/);
  assert.equal(update.status, 'RETRACTED');
});

test('unsupported review decisions fail instead of becoming retractions', () => {
  assert.throws(() => getReviewResolutionUpdate('UNKNOWN'), /Unsupported graph review decision/);
});

test('outbox locks and acknowledges each event in one PostgreSQL transaction', async () => {
  const statements = [];
  let selected = false;
  const client = {
    async query(sql) {
      statements.push(sql.trim());
      if (sql.includes('SELECT id, claim_id, decision, note')) {
        if (selected) return { rows: [] };
        selected = true;
        return { rows: [{ id: 8, claim_id: '42', decision: 'APPROVE', note: null }] };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };

  await processOutbox({ connect: async () => client });

  const beginIndex = statements.indexOf('BEGIN');
  const selectIndex = statements.findIndex(sql => sql.includes('FOR UPDATE SKIP LOCKED'));
  const ackIndex = statements.findIndex(sql => sql.includes('UPDATE graph_outbox'));
  const commitIndex = statements.indexOf('COMMIT');
  assert.ok(beginIndex < selectIndex);
  assert.ok(selectIndex < ackIndex);
  assert.ok(ackIndex < commitIndex);
});
