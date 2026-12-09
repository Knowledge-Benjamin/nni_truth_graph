const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
process.env.PUBLIC_APP_ORIGIN = process.env.PUBLIC_APP_ORIGIN || 'https://truuth.test';
const { router: authRouter, requireAdmin } = require('../routes/auth');

function findRoute(path, method) {
    return authRouter.stack.find(layer =>
        layer.route?.path === path && layer.route.methods[method]
    );
}

function response() {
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

test('platform administrators can list organizations with lifecycle and operational counts', async () => {
    const route = findRoute('/organizations', 'get');
    let queryText = '';
    const organization = {
        id: 8,
        name: 'Newsroom',
        role: null,
        status: 'active',
        project_count: 2,
        member_count: 7,
        investigation_count: 4,
    };
    const req = {
        user: { id: 1, role: 'admin' },
        app: { locals: { pgPool: { async query(query) {
            queryText = query;
            return { rows: [organization] };
        } } } },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.match(queryText, /FROM organizations o/);
    assert.match(queryText, /investigation_count/);
    assert.deepEqual(res.body.organizations, [organization]);
});

test('suspending an organization pauses its active investigations and revokes pending invites', async () => {
    const route = findRoute('/platform/organizations/:organizationId/status', 'patch');
    assert.ok(route);
    assert.equal(route.route.stack[0].handle, requireAdmin);

    const statements = [];
    const req = {
        params: { organizationId: '8' },
        body: { status: 'suspended' },
        user: { id: 1, role: 'admin' },
        app: { locals: { pgPool: { async connect() {
            return {
                async query(query, params) {
                    statements.push({ query, params });
                    if (query.includes('SELECT id, status FROM organizations')) {
                        return { rows: [{ id: 8, status: 'active' }] };
                    }
                    if (query.includes('UPDATE investigations SET status')) {
                        return { rowCount: 3 };
                    }
                    if (query.includes('UPDATE organizations')) {
                        return { rows: [{
                            id: 8,
                            name: 'Newsroom',
                            status: 'suspended',
                        }] };
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        } } } },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.organization.status, 'suspended');
    assert.equal(res.body.paused_investigations, 3);
    assert.ok(statements.some(({ query, params }) =>
        query.includes("UPDATE investigations SET status = 'PAUSED'") &&
        query.includes("status = 'ACTIVE'") &&
        params[0] === 8
    ));
    assert.ok(statements.some(({ query }) =>
        query.includes('UPDATE auth_invites SET revoked_at')
    ));
    assert.ok(statements.some(({ query }) => query === 'COMMIT'));
});

test('restoring an organization does not resume investigations automatically', async () => {
    const route = findRoute('/platform/organizations/:organizationId/status', 'patch');
    const statements = [];
    const req = {
        params: { organizationId: '8' },
        body: { status: 'active' },
        user: { id: 1, role: 'admin' },
        app: { locals: { pgPool: { async connect() {
            return {
                async query(query) {
                    statements.push(query);
                    if (query.includes('SELECT id, status FROM organizations')) {
                        return { rows: [{ id: 8, status: 'suspended' }] };
                    }
                    if (query.includes('UPDATE organizations')) {
                        return { rows: [{ id: 8, name: 'Newsroom', status: 'active' }] };
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        } } } },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.body.organization.status, 'active');
    assert.equal(res.body.paused_investigations, 0);
    assert.equal(statements.some(query => query.includes('UPDATE investigations SET status')), false);
});

test('organization lifecycle endpoint rejects unsupported status values', async () => {
    const route = findRoute('/platform/organizations/:organizationId/status', 'patch');
    const req = {
        params: { organizationId: '8' },
        body: { status: 'deleted' },
        user: { id: 1, role: 'admin' },
        app: { locals: { pgPool: { connect() { assert.fail('invalid status must not access the database'); } } } },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 400);
});
