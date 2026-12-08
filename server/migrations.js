const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '../database/migrations');
const NEO4J_MIGRATION_FILE = path.join(MIGRATIONS_DIR, 'neo4j.json');
const MIGRATION_LOCK_KEY = 1234567890;

async function ensureMigrationTable(client) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    `);
}

async function withAdvisoryLock(client, callback) {
    let locked = false;
    try {
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
        locked = true;
        await ensureMigrationTable(client);
        await callback();
    } finally {
        if (locked) {
            await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
        }
    }
}

async function applyPostgresMigrations(client) {
    const files = fs.readdirSync(MIGRATIONS_DIR)
        .filter(name => /^\d{4}_.+\.sql$/.test(name))
        .sort();
    if (files.length === 0) {
        throw new Error(`No PostgreSQL migrations found in ${MIGRATIONS_DIR}`);
    }

    for (const file of files) {
        const version = path.basename(file, '.sql');
        const applied = await client.query(
            'SELECT 1 FROM schema_migrations WHERE version = $1',
            [version]
        );
        if (applied.rowCount > 0) continue;

        try {
            await client.query('BEGIN');
            await client.query(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'));
            await client.query(
                'INSERT INTO schema_migrations (version) VALUES ($1)',
                [version]
            );
            await client.query('COMMIT');
            console.log(`[Migrations] Applied PostgreSQL migration ${version}`);
        } catch (error) {
            await client.query('ROLLBACK');
            throw new Error(`PostgreSQL migration ${version} failed`, { cause: error });
        }
    }
}

async function applyNeo4jMigration(client, neo4jDriver) {
    const migration = JSON.parse(fs.readFileSync(NEO4J_MIGRATION_FILE, 'utf8'));
    const version = `neo4j:${migration.version}`;
    const applied = await client.query(
        'SELECT 1 FROM schema_migrations WHERE version = $1',
        [version]
    );
    if (applied.rowCount > 0) return;

    const session = neo4jDriver.session();
    let registryTransaction = false;
    try {
        await session.run('RETURN 1');
        for (const statement of migration.statements) {
            await session.run(statement);
        }
        await client.query('BEGIN');
        registryTransaction = true;
        await client.query(
            'INSERT INTO schema_migrations (version) VALUES ($1)',
            [version]
        );
        await client.query('COMMIT');
        registryTransaction = false;
        console.log(`[Migrations] Applied Neo4j migration ${migration.version}`);
    } catch (error) {
        if (registryTransaction) await client.query('ROLLBACK');
        throw new Error(`Neo4j migration ${migration.version} failed`, { cause: error });
    } finally {
        await session.close();
    }
}

async function runPostgresMigrations(pgPool) {
    const client = await pgPool.connect();
    try {
        await withAdvisoryLock(client, () => applyPostgresMigrations(client));
    } finally {
        client.release();
    }
}

async function runMigrations({ pgPool, neo4jDriver }) {
    const client = await pgPool.connect();
    try {
        await withAdvisoryLock(client, async () => {
            await applyPostgresMigrations(client);
            await applyNeo4jMigration(client, neo4jDriver);
        });
    } finally {
        client.release();
    }
}

module.exports = { runMigrations, runPostgresMigrations };
