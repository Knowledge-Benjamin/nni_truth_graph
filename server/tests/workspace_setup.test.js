const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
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

test('organization listing is admin-guarded and returns available organizations', async () => {
    const route = findRoute('/organizations', 'get');
    assert.ok(route);
    assert.equal(route.route.stack[0].handle, requireAdmin);

    const req = {
        user: { id: 1, role: 'admin' },
        app: {
            locals: {
                pgPool: {
                    async query(query) {
                        assert.match(query, /FROM organizations ORDER BY name/);
                        return { rows: [{ id: 4, name: 'Newsroom' }] };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.deepEqual(res.body.organizations, [{ id: 4, name: 'Newsroom' }]);
});

test('project creation is admin-guarded and persists under the selected organization', async () => {
    const route = findRoute('/organizations/:organizationId/projects', 'post');
    assert.ok(route);
    assert.equal(route.route.stack[0].handle, requireAdmin);

    const req = {
        params: { organizationId: '4' },
        body: { name: 'Grant Investigation' },
        user: { id: 1, role: 'admin' },
        app: {
            locals: {
                pgPool: {
                    async query(query, params) {
                        assert.match(query, /INSERT INTO projects/);
                        assert.deepEqual(params, [4, 'Grant Investigation', 1]);
                        return { rows: [{ id: 23, organization_id: 4, name: 'Grant Investigation' }] };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body, { id: 23, organization_id: 4, name: 'Grant Investigation' });
});

test('new accounts can only be created from a project invitation', () => {
    assert.ok(findRoute('/register', 'post'));
    assert.equal(findRoute('/register-public', 'post'), undefined);
});
