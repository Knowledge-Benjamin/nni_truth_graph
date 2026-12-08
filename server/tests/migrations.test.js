const test = require('node:test');
const assert = require('node:assert/strict');
const { runMigrations } = require('../migrations');

function createPool(state) {
    return {
        async connect() {
            return {
                async query(query, params = []) {
                    const normalized = query.trim().toLowerCase();
                    if (normalized.startsWith('select 1 from schema_migrations')) {
                        const exists = state.versions.has(params[0]);
                        return { rows: exists ? [{ '?column?': 1 }] : [], rowCount: exists ? 1 : 0 };
                    }
                    if (normalized.startsWith('insert into schema_migrations')) {
                        state.versions.add(params[0]);
                        return { rows: [], rowCount: 1 };
                    }
                    if (query.startsWith('-- Canonical PostgreSQL schema migration')) {
                        state.postgresSql.push(query);
                    }
                    return { rows: [], rowCount: 0 };
                },
                release() {
                    state.releases += 1;
                },
            };
        },
    };
}

function createNeo4jDriver(state) {
    return {
        session() {
            return {
                async run(statement) {
                    state.neo4jStatements.push(statement);
                    return { records: [], consume: async () => {} };
                },
                async close() {},
            };
        },
    };
}

test('server and AI engine share versioned PostgreSQL and Neo4j migrations', async () => {
    const state = {
        versions: new Set(),
        postgresSql: [],
        neo4jStatements: [],
        releases: 0,
    };
    const dependencies = {
        pgPool: createPool(state),
        neo4jDriver: createNeo4jDriver(state),
    };

    await runMigrations(dependencies);
    await runMigrations(dependencies);

    assert.deepEqual([...state.versions].sort(), [
        '0001_core',
        'neo4j:0001_core',
    ]);
    assert.equal(state.postgresSql.length, 1);
    assert.equal(state.neo4jStatements.length, 11);
    assert.equal(state.releases, 2);
});
