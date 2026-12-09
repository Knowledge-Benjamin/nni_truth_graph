const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');
const { createFirstPlatformAdmin } = require('../scripts/bootstrap-platform-admin');

const password = 'a-unique-bootstrap-password';

function createPool({ admins = [], accounts = [] } = {}) {
    const statements = [];
    return {
        statements,
        async connect() {
            return {
                async query(query, params = []) {
                    statements.push({ query, params });
                    if (query.includes("SELECT id, email FROM auth_users WHERE role = 'admin'")) {
                        return { rows: admins };
                    }
                    if (query.includes('SELECT id, is_active FROM auth_users')) {
                        return { rows: accounts };
                    }
                    return { rows: [], rowCount: 1 };
                },
                release() {},
            };
        },
    };
}

test('bootstrap creates the first platform admin without logging the password', async () => {
    const pool = createPool();
    const result = await createFirstPlatformAdmin(pool, 'Admin@Example.test', password);

    assert.deepEqual(result, { status: 'created', email: 'admin@example.test' });
    const insert = pool.statements.find(({ query }) => query.includes('INSERT INTO auth_users'));
    assert.ok(insert);
    assert.equal(insert.params[0], 'admin@example.test');
    assert.equal(await bcrypt.compare(password, insert.params[1]), true);
});

test('bootstrap refuses to create a second platform admin', async () => {
    const pool = createPool({ admins: [{ id: 2, email: 'existing@example.test' }] });

    await assert.rejects(
        createFirstPlatformAdmin(pool, 'another@example.test', password),
        /A platform admin already exists/
    );
    assert.equal(pool.statements.some(({ query }) => query.includes('INSERT INTO auth_users')), false);
    assert.ok(pool.statements.some(({ query }) => query === 'ROLLBACK'));
});

test('bootstrap requires a long password', async () => {
    const pool = createPool();

    await assert.rejects(
        createFirstPlatformAdmin(pool, 'admin@example.test', 'short'),
        /16 to 200 characters/
    );
    assert.equal(pool.statements.length, 0);
});
