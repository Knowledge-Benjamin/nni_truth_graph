const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
const ingestRouter = require('../routes/ingest');

function findHandler(path, method) {
    const route = ingestRouter.stack.find(layer =>
        layer.route?.path === path && layer.route.methods[method]
    );
    assert.ok(route, `Missing ${method.toUpperCase()} ${path} route`);
    return route.route.stack[route.route.stack.length - 1].handle;
}

function makeResponse() {
    return {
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
}

function makeRequest(body, query = {}, investigationExists = true) {
    const calls = [];
    const client = {
        async query(sql, params) {
            calls.push({ sql, params });
            if (/FROM investigations/.test(sql)) {
                return { rows: investigationExists ? [{ id: 55 }] : [] };
            }
            if (/INSERT INTO sources/.test(sql)) return { rows: [{ id: 8 }] };
            if (/INSERT INTO raw_urls/.test(sql)) return { rows: [{ id: 19, status: 'PENDING_SCRAPE' }] };
            if (/INSERT INTO raw_articles/.test(sql)) return { rows: [{ id: 27 }] };
            throw new Error(`Unexpected SQL in test: ${sql}`);
        },
        release() {},
    };
    const req = {
        body,
        query,
        params: {},
        projectContext: { organizationId: 4, projectId: 23 },
        user: { id: 7, email: 'analyst@example.test' },
        app: { locals: { pgPool: { connect: async () => client } } },
    };
    return { req, calls };
}

test('URL intake rejects requests without an investigation id', async () => {
    const handler = findHandler('/url', 'post');
    const { req, calls } = makeRequest({ url: 'https://example.test/report' });
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /investigation_id/);
    assert.equal(calls.length, 0);
});

test('URL intake rejects a case outside the active project', async () => {
    const handler = findHandler('/url', 'post');
    const { req, calls } = makeRequest(
        { url: 'https://example.test/report', investigation_id: 55 },
        {},
        false
    );
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 404);
    assert.match(res.body.error, /selected project/);
    assert.equal(calls.length, 1);
});

test('URL intake persists both investigation scope and project ownership', async () => {
    const handler = findHandler('/url', 'post');
    const { req, calls } = makeRequest({
        url: 'https://example.test/report',
        label: 'Quarterly filing',
        investigation_id: 55,
    });
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.url_id, 19);
    const insertion = calls.find(call => /INSERT INTO raw_urls/.test(call.sql));
    assert.match(insertion.sql, /investigation_id/);
    assert.match(insertion.sql, /raw_urls\.investigation_id = EXCLUDED\.investigation_id/);
    assert.equal(insertion.params[5], 55);
    assert.equal(JSON.parse(insertion.params[2]).investigation_id, 55);
});

test('analyst notes are stored under the selected investigation', async () => {
    const handler = findHandler('/text', 'post');
    const { req, calls } = makeRequest({
        investigation_id: 55,
        title: 'Interview notes',
        text: 'The source described the procurement timeline and identified two documents that need verification.',
    });
    const res = makeResponse();

    await handler(req, res);

    assert.equal(res.statusCode, 200);
    const insertion = calls.find(call => /INSERT INTO raw_urls/.test(call.sql));
    assert.match(insertion.sql, /investigation_id/);
    assert.equal(insertion.params[5], 55);
    assert.match(insertion.params[1], /\/investigation\/55\//);
});
