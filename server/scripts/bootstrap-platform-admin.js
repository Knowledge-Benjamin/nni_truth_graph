const path = require('path');
const bcrypt = require('bcrypt');
const dotenv = require('dotenv');
const { Pool } = require('pg');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BOOTSTRAP_LOCK_KEY = 731904221;

async function createFirstPlatformAdmin(pool, email, password) {
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (normalizedEmail.length > 254 || !EMAIL_PATTERN.test(normalizedEmail)) {
        throw new Error('PLATFORM_ADMIN_EMAIL must be a valid email address');
    }
    if (typeof password !== 'string' || password.length < 16 || password.length > 200) {
        throw new Error('PLATFORM_ADMIN_PASSWORD must contain 16 to 200 characters');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK_KEY]);
        const admins = await client.query(
            `SELECT id, email FROM auth_users WHERE role = 'admin' FOR UPDATE`
        );
        if (admins.rows.length) {
            const alreadyBootstrapped = admins.rows.some(
                account => account.email.toLowerCase() === normalizedEmail
            );
            if (alreadyBootstrapped) {
                await client.query('COMMIT');
                return { status: 'already_platform_admin', email: normalizedEmail };
            }
            throw new Error('A platform admin already exists; bootstrap only creates the first one');
        }

        const account = await client.query(
            `SELECT id, is_active FROM auth_users WHERE LOWER(email) = $1 FOR UPDATE`,
            [normalizedEmail]
        );
        if (account.rows[0] && !account.rows[0].is_active) {
            throw new Error('The existing account is inactive; reactivate it through an approved operator procedure');
        }

        if (account.rows.length) {
            await client.query(
                `UPDATE auth_users SET role = 'admin', password_hash = $1
                 WHERE id = $2`,
                [passwordHash, account.rows[0].id]
            );
        } else {
            await client.query(
                `INSERT INTO auth_users (email, password_hash, role)
                 VALUES ($1, $2, 'admin')`,
                [normalizedEmail, passwordHash]
            );
        }
        await client.query('COMMIT');
        return {
            status: account.rows.length ? 'promoted_existing_account' : 'created',
            email: normalizedEmail,
        };
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function main() {
    if (process.env.NODE_ENV !== 'production') {
        dotenv.config({ path: path.join(__dirname, '../../ai_engine/.env') });
    }
    if (!process.env.DATABASE_URL) {
        throw new Error('DATABASE_URL must be configured');
    }
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try {
        const result = await createFirstPlatformAdmin(
            pool,
            process.env.PLATFORM_ADMIN_EMAIL,
            process.env.PLATFORM_ADMIN_PASSWORD
        );
        console.log(`[Platform Admin] ${result.status}: ${result.email}`);
    } finally {
        await pool.end();
    }
}

if (require.main === module) {
    main().catch(error => {
        console.error('[Platform Admin] Bootstrap failed:', error.message);
        process.exitCode = 1;
    });
}

module.exports = { createFirstPlatformAdmin };
