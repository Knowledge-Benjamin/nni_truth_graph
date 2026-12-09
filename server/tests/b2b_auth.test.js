const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { b2bAuth } = require('../middleware/b2bAuth');

test('API keys for suspended organizations are rejected', async () => {
    const token = '12345678' + 'x'.repeat(32);
    let queryText = '';
    const req = {
        headers: { authorization: `Bearer ${token}` },
        app: { locals: { pgPool: { async connect() {
            return {
                async query(query, params) {
                    queryText = query;
                    assert.equal(params[0], token.slice(0, 8));
                    assert.equal(params[1], crypto.createHash('sha256').update(token).digest('hex'));
                    return { rows: [] };
                },
                release() {},
            };
        } } } },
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
    let nextCalled = false;

    await b2bAuth(req, res, () => { nextCalled = true; });

    assert.equal(res.statusCode, 401);
    assert.equal(nextCalled, false);
    assert.match(queryText, /o\.status = 'active'/);
    assert.match(queryText, /p\.organization_id = o\.id/);
});
