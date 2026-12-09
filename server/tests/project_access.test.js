const test = require('node:test');
const assert = require('node:assert/strict');
const { requireProjectAccess } = require('../middleware/projectAccess');

function request({ role = 'user', projectId, rows = [] } = {}) {
    let sql = '';
    const req = {
        user: { id: 7, role },
        get: name => name.toLowerCase() === 'x-project-id' ? projectId : undefined,
        query: {},
        body: {},
        app: { locals: { pgPool: { query: async query => {
            sql = query;
            return { rows };
        } } } },
    };
    const res = {
        statusCode: 200,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.body = body;
            return this;
        },
    };
    return { req, res, getSql: () => sql };
}

async function authorize(options, input) {
    const { req, res, getSql } = request(input);
    let nextCalled = false;
    await requireProjectAccess(options)(req, res, () => {
        nextCalled = true;
    });
    return { req, res, nextCalled, sql: getSql() };
}

test('requires explicit project selection when a user belongs to multiple projects', async () => {
    const result = await authorize({}, {
        rows: [
            { project_id: 21, organization_id: 3, project_role: 'analyst' },
            { project_id: 22, organization_id: 4, project_role: 'viewer' },
        ],
    });

    assert.equal(result.res.statusCode, 400);
    assert.equal(result.nextCalled, false);
});

test('denies access when the requested project is not a membership', async () => {
    const result = await authorize({}, { projectId: '99', rows: [] });

    assert.equal(result.res.statusCode, 403);
    assert.equal(result.nextCalled, false);
});

test('excludes suspended and archived organization projects from access resolution', async () => {
    const result = await authorize({}, { projectId: '21', rows: [] });

    assert.equal(result.res.statusCode, 403);
    assert.equal(result.nextCalled, false);
    assert.match(result.sql, /JOIN organizations o ON o\.id = p\.organization_id/);
    assert.match(result.sql, /o\.status = 'active'/);
});

test('blocks writes by project viewers', async () => {
    const result = await authorize({ write: true }, {
        projectId: '21',
        rows: [{ project_id: 21, organization_id: 3, project_role: 'viewer' }],
    });

    assert.equal(result.res.statusCode, 403);
    assert.equal(result.nextCalled, false);
});

test('system administrators still need explicit project membership', async () => {
    const result = await authorize({ requireProject: true }, {
        role: 'admin',
        projectId: '21',
        rows: [],
    });

    assert.equal(result.res.statusCode, 403);
    assert.equal(result.nextCalled, false);
});

test('sets the authorized project context for a member', async () => {
    const result = await authorize({ requireProject: true, write: true }, {
        projectId: '21',
        rows: [{ project_id: 21, organization_id: 3, project_role: 'analyst' }],
    });

    assert.equal(result.nextCalled, true);
    assert.deepEqual(result.req.projectContext, {
        projectId: 21,
        organizationId: 3,
        role: 'analyst',
        systemAdmin: false,
    });
});

test('organization roles alone do not satisfy project access', async () => {
    const result = await authorize({ requireProject: true }, {
        projectId: '21',
        rows: [],
    });

    assert.equal(result.res.statusCode, 403);
    assert.equal(result.nextCalled, false);
    assert.doesNotMatch(result.sql, /organization_memberships/);
});

test('project managers can write within their assigned project', async () => {
    const result = await authorize({ requireProject: true, write: true }, {
        projectId: '21',
        rows: [{ project_id: 21, organization_id: 3, project_role: 'manager' }],
    });

    assert.equal(result.nextCalled, true);
    assert.equal(result.req.projectContext.role, 'manager');
});
