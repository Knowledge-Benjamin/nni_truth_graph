const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../ai_engine/.env') });
const { Pool } = require('pg');
const { runPostgresMigrations } = require('./migrations');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
runPostgresMigrations(pool)
    .then(() => console.log('Central database migrations are ready.'))
    .catch(error => {
        console.error('Central database migrations failed:', error);
        process.exitCode = 1;
    })
    .finally(() => pool.end());
