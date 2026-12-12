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
                    if (query.startsWith('-- Canonical PostgreSQL schema migration') ||
                        query.startsWith('-- Apply investigation scope') ||
                        query.startsWith('-- Add tenant member roles') ||
                        query.startsWith('-- Add reversible organization') ||
                        query.startsWith('-- Add technical review retry support')) {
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
        '0002_investigation_scope',
        '0003_organization_roles_and_invites',
        '0004_organization_lifecycle',
        '0005_human_review_retry',
        'neo4j:0001_core',
    ]);
    assert.equal(state.postgresSql.length, 5);
    assert.match(state.postgresSql[1], /ADD COLUMN IF NOT EXISTS objective TEXT/);
    assert.match(state.postgresSql[1], /ADD COLUMN IF NOT EXISTS investigation_id INTEGER/);
    assert.match(state.postgresSql[1], /raw_urls_investigation_scope_fk/);
    assert.match(state.postgresSql[2], /CHECK \(role IN \('owner', 'admin', 'member'\)\)/);
    assert.match(state.postgresSql[2], /ADD COLUMN IF NOT EXISTS email TEXT/);
    assert.match(state.postgresSql[2], /ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ/);
    assert.match(state.postgresSql[2], /INSERT INTO organization_memberships/);
    assert.match(state.postgresSql[2], /WHERE used = FALSE AND email IS NULL/);
    assert.match(state.postgresSql[3], /status IN \('active', 'suspended', 'archived'\)/);
    assert.match(state.postgresSql[4], /CHECK \(decision IN \('APPROVE', 'REJECT', 'RETRACT', 'RETRY'\)\)/);
    assert.equal(state.neo4jStatements.length, 11);
    assert.equal(state.releases, 2);
});
