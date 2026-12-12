const test = require('node:test');
const assert = require('node:assert/strict');
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret-not-for-production-123456';
const investigationsRouter = require('../routes/investigations');

const createRoute = investigationsRouter.stack.find(
    layer => layer.route?.path === '/' && layer.route.methods.post
);
const createHandler = createRoute.route.stack[0].handle;

async function postInvestigation(body) {
    const calls = [];
    const req = {
        body,
        user: { id: 8 },
        projectContext: { organizationId: 3, projectId: 12 },
        app: {
            locals: {
                pgPool: {
                    async query(sql, params) {
                        calls.push({ sql, params });
                        return { rows: [{ id: 17, target: body.target }] };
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
        json(value) {
            this.body = value;
            return this;
        },
    };

    await createHandler(req, res);
    return { res, calls };
}

test('investigation intake accepts and stores an optional event subject-type hint', async () => {
    const { res, calls } = await postInvestigation({
        target: 'Northbridge summit',
        objective: 'Map event funding links',
        goal_type: 'FINANCIAL',
        target_type_hint: 'EVENT',
    });

    assert.equal(res.statusCode, 201);
    assert.match(calls[0].sql, /findings/);
    assert.deepEqual(JSON.parse(calls[0].params[9]), {
        target_type_override: 'EVENT',
    });
});

test('investigation intake rejects unsupported subject-type hints', async () => {
    const { res, calls } = await postInvestigation({
        target: 'Northbridge summit',
        objective: 'Map event funding links',
        target_type_hint: 'VERIFIED',
    });

    assert.equal(res.statusCode, 400);
    assert.equal(calls.length, 0);
});
