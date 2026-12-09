const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
process.env.PUBLIC_APP_ORIGIN = process.env.PUBLIC_APP_ORIGIN || 'https://truuth.test';
const { router: authRouter, authenticateAdmin, requireAdmin } = require('../routes/auth');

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
        cookie() {},
    };
}

test('organization listing returns only the authenticated user’s memberships', async () => {
    const route = findRoute('/organizations', 'get');
    assert.ok(route);
    assert.equal(route.route.stack[0].handle, authenticateAdmin);

    const req = {
        user: { id: 8, role: 'user' },
        app: {
            locals: {
                pgPool: {
                    async query(query, params) {
                        assert.match(query, /JOIN organization_memberships/);
                        assert.match(query, /WHERE om\.user_id = \$1/);
                        assert.deepEqual(params, [8]);
                        return { rows: [{ id: 4, name: 'Newsroom', role: 'owner' }] };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.deepEqual(res.body.organizations, [{ id: 4, name: 'Newsroom', role: 'owner' }]);
});

test('platform-admin organization listings include only that admin’s actual tenant roles', async () => {
    const route = findRoute('/organizations', 'get');
    let queryParams;
    const organizations = [
        { id: 4, name: 'Owned newsroom', role: 'owner' },
        { id: 9, name: 'Other newsroom', role: null },
    ];
    const req = {
        user: { id: 1, role: 'admin' },
        app: {
            locals: {
                pgPool: {
                    async query(query, params) {
                        assert.match(query, /LEFT JOIN organization_memberships om/);
                        queryParams = params;
                        return { rows: organizations };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.deepEqual(queryParams, [1]);
    assert.deepEqual(res.body.organizations, organizations);
});

test('organization provisioning invites the first owner without joining the tenant', async () => {
    const route = findRoute('/organizations', 'post');
    assert.ok(route);
    assert.equal(route.route.stack[0].handle, requireAdmin);

    const statements = [];
    const req = {
        body: { name: 'Newsroom', owner_email: 'owner@example.test' },
        user: { id: 1, role: 'admin' },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query, params) {
                                statements.push({ query, params });
                                if (query.includes('INSERT INTO organizations')) {
                                    return { rows: [{ id: 4, name: 'Newsroom' }] };
                                }
                                if (query.includes('INSERT INTO auth_invites')) {
                                    return { rows: [{ id: 31 }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.owner_email, 'owner@example.test');
    assert.equal(res.body.owner_invite_id, 31);
    assert.match(res.body.invite_link, /^https:\/\/truuth\.test\/signup\?invite=/);
    assert.ok(statements.some(({ query, params }) =>
        query.includes('INSERT INTO auth_invites') &&
        query.includes('organization_role') &&
        params.includes('owner@example.test')
    ));
    assert.equal(statements.some(({ query }) =>
        query.includes('INSERT INTO organization_memberships')
    ), false);
});

test('organization owners can create projects and become the first project manager', async () => {
    const route = findRoute('/organizations/:organizationId/projects', 'post');
    assert.ok(route);
    assert.equal(route.route.stack[0].handle, authenticateAdmin);
    assert.equal(route.route.stack.length, 3);

    const statements = [];
    const req = {
        params: { organizationId: '4' },
        body: { name: 'Grant Investigation' },
        user: { id: 2, role: 'user' },
        organizationRole: 'owner',
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query, params) {
                                statements.push({ query, params });
                                if (query.includes('INSERT INTO projects')) {
                                    return { rows: [{ id: 23, organization_id: 4, name: 'Grant Investigation' }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body, { id: 23, organization_id: 4, name: 'Grant Investigation' });
    assert.ok(statements.some(({ query, params }) =>
        query.includes('INSERT INTO project_memberships') &&
        params[1] === 2 &&
        query.includes("'manager'")
    ));
});

test('organization admins cannot change an owner role', async () => {
    const route = findRoute('/organizations/:organizationId/members/:userId', 'patch');
    const statements = [];
    const req = {
        params: { organizationId: '4', userId: '2' },
        body: { role: 'member' },
        user: { id: 8, role: 'user' },
        organizationRole: 'admin',
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query) {
                                statements.push(query);
                                if (query.includes('SELECT role FROM organization_memberships')) {
                                    return { rows: [{ role: 'owner' }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /Only an organization owner can change an owner role/);
    assert.equal(statements.some(query => query.includes('UPDATE organization_memberships')), false);
});

test('an organization cannot lose its final owner', async () => {
    const route = findRoute('/organizations/:organizationId/members/:userId', 'patch');
    const statements = [];
    const req = {
        params: { organizationId: '4', userId: '2' },
        body: { role: 'member' },
        user: { id: 2, role: 'user' },
        organizationRole: 'owner',
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query) {
                                statements.push(query);
                                if (query.includes('SELECT role FROM organization_memberships')) {
                                    return { rows: [{ role: 'owner' }] };
                                }
                                if (query.includes('SELECT COUNT(*)::integer AS count')) {
                                    return { rows: [{ count: 1 }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 409);
    assert.match(res.body.error, /at least one owner/);
    assert.equal(statements.some(query => query.includes('UPDATE organization_memberships')), false);
});

test('new accounts can only be created from an invitation', () => {
    assert.ok(findRoute('/register', 'post'));
    assert.equal(findRoute('/register-public', 'post'), undefined);
});

test('an existing platform admin accepts the first-owner invitation without changing platform role', async () => {
    const route = findRoute('/accept-invite', 'post');
    const statements = [];
    const req = {
        body: { token: 'owner-invitation-token' },
        user: { id: 1, email: 'admin@example.test', role: 'admin' },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query, params) {
                                statements.push({ query, params });
                                if (query.includes('SELECT i.id, i.email, i.organization_id')) {
                                    return { rows: [{
                                        id: 31,
                                        email: 'admin@example.test',
                                        organization_id: 4,
                                        organization_role: 'owner',
                                        project_id: null,
                                        project_role: null,
                                    }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(req.user.role, 'admin');
    assert.ok(statements.some(({ query, params }) =>
        query.includes('INSERT INTO organization_memberships') &&
        params[0] === 4 && params[1] === 1 && params[2] === 'owner'
    ));
    assert.equal(statements.some(({ query }) => query.includes('UPDATE auth_users')), false);
    assert.equal(statements.some(({ query }) => query.includes('INSERT INTO project_memberships')), false);
});

test('project managers cannot invite additional project managers', async () => {
    const route = findRoute('/invite', 'post');
    const req = {
        body: {
            email: 'analyst@example.test',
            organization_id: 4,
            organization_role: 'member',
            project_id: 23,
            project_role: 'manager',
        },
        user: { id: 9, role: 'user' },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query) {
                                if (query.includes('SELECT om.role, o.status')) {
                                    return { rows: [{ role: 'member', status: 'active' }] };
                                }
                                if (query.includes('SELECT p.organization_id')) {
                                    return { rows: [{ organization_id: 4, status: 'active', project_role: 'manager' }] };
                                }
                                assert.fail('A project manager must not create this invitation');
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /Project managers can invite analysts or viewers/);
});

test('project managers can revoke invitations scoped to their project', async () => {
    const route = findRoute('/invitations/:invitationId', 'delete');
    const statements = [];
    const req = {
        params: { invitationId: '31' },
        user: { id: 9, role: 'user' },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query) {
                                statements.push(query);
                                if (query.includes('FROM auth_invites WHERE id')) {
                                    return { rows: [{ id: 31, organization_id: 4, project_id: 23, used: false, revoked_at: null }] };
                                }
                                if (query.includes('FROM organization_memberships')) {
                                    return { rows: [{ role: 'member' }] };
                                }
                                if (query.includes('FROM project_memberships')) {
                                    return { rows: [{ role: 'manager' }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 200);
    assert.match(res.body.message, /revoked/);
    assert.ok(statements.some(query => query.includes('UPDATE auth_invites SET revoked_at')));
});

test('platform admins cannot grant themselves tenant management by role alone', async () => {
    const route = findRoute('/invite', 'post');
    let invitationCreated = false;
    const req = {
        body: {
            email: 'member@example.test',
            organization_id: 4,
            organization_role: 'member',
            project_id: null,
            project_role: null,
        },
        user: { id: 1, role: 'admin' },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query) {
                                if (query.includes('SELECT om.role, o.status')) {
                                    return { rows: [{ role: null, status: 'active' }] };
                                }
                                if (query.includes('INSERT INTO auth_invites')) invitationCreated = true;
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 403);
    assert.equal(invitationCreated, false);
});

test('organization owners can explicitly assign project access to an existing organization member', async () => {
    const route = findRoute('/projects/:projectId/members', 'post');
    const statements = [];
    const req = {
        params: { projectId: '23' },
        body: { user_id: 14, role: 'manager' },
        user: { id: 2, role: 'user' },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query, params) {
                                statements.push({ query, params });
                                if (query.includes('SELECT p.organization_id')) {
                                    return { rows: [{ organization_id: 4, organization_status: 'active', organization_role: 'owner', project_role: null }] };
                                }
                                if (query.includes('SELECT 1 FROM organization_memberships')) {
                                    return { rows: [{ '?column?': 1 }] };
                                }
                                if (query.includes('SELECT role FROM project_memberships')) return { rows: [] };
                                if (query.includes('INSERT INTO project_memberships')) {
                                    return { rows: [{ project_id: 23, user_id: 14, role: 'manager' }] };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 201);
    assert.deepEqual(res.body, { project_id: 23, user_id: 14, role: 'manager' });
    assert.ok(statements.some(({ query, params }) =>
        query.includes('ON CONFLICT (project_id, user_id) DO UPDATE') &&
        params[1] === 14 && params[2] === 'manager'
    ));
});

test('registration binds the invited email and creates both memberships atomically', async () => {
    const route = findRoute('/register', 'post');
    const statements = [];
    const req = {
        body: {
            token: 'valid-invitation-token',
            email: 'Analyst@Example.test',
            password: 'a-long-test-password',
        },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query, params) {
                                statements.push({ query, params });
                                if (query.includes('SELECT i.id, i.email, i.organization_id')) {
                                    return {
                                        rows: [{
                                            id: 31,
                                            email: 'analyst@example.test',
                                            organization_id: 4,
                                            organization_role: 'member',
                                            project_id: 23,
                                            project_role: 'analyst',
                                        }],
                                    };
                                }
                                if (query.includes('INSERT INTO auth_users')) return { rows: [{ id: 18 }] };
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 200);
    assert.ok(statements.some(({ query, params }) =>
        query.includes('INSERT INTO organization_memberships') &&
        params[0] === 4 && params[2] === 'member'
    ));
    assert.ok(statements.some(({ query, params }) =>
        query.includes('INSERT INTO project_memberships') &&
        params[0] === 23 && params[2] === 'analyst'
    ));
    assert.ok(statements.some(({ query }) => query === 'COMMIT'));
    assert.ok(statements.some(({ query }) => query.includes('UPDATE auth_invites SET used = TRUE')));
});

test('registration rejects an email different from the invited address', async () => {
    const route = findRoute('/register', 'post');
    const statements = [];
    const req = {
        body: {
            token: 'valid-invitation-token',
            email: 'other@example.test',
            password: 'a-long-test-password',
        },
        app: {
            locals: {
                pgPool: {
                    async connect() {
                        return {
                            async query(query) {
                                statements.push(query);
                                if (query.includes('SELECT i.id, i.email, i.organization_id')) {
                                    return {
                                        rows: [{
                                            id: 31,
                                            email: 'analyst@example.test',
                                            organization_id: 4,
                                            organization_role: 'member',
                                            project_id: null,
                                            project_role: null,
                                        }],
                                    };
                                }
                                return { rows: [], rowCount: 1 };
                            },
                            release() {},
                        };
                    },
                },
            },
        },
    };
    const res = response();
    await route.route.stack[route.route.stack.length - 1].handle(req, res);

    assert.equal(res.statusCode, 403);
    assert.match(res.body.error, /email address this invitation was sent to/);
    assert.equal(statements.some(query => query.includes('INSERT INTO auth_users')), false);
});
