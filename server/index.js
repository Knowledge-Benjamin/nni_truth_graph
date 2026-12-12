/**
 * Living Truth Graph — Express API Server
 *
 * Endpoints:
 *   GET  /api/health                      — Health check
 *   GET  /api/search?q=...                — Entity/Claim search
 *   GET  /api/entity/:name                — All claims for an entity
 *   GET  /api/claim/:id                   — Single claim + evidence + provenance
 *   GET  /api/timeline/:subject/:predicate — Full truth timeline for a claim type
 *   GET  /api/contradictions              — All open DISPUTED / Controversy nodes
 *   GET  /api/contradiction/:id           — Single controversy with competing claims
 *   GET  /api/human-review                — Concern-filtered HUMAN_REVIEW queue (paginated)
 *   POST /api/human-review/:id/resolve    — Resolve a claim or retry a technical review hold
 *   GET  /api/sources                     — Source trust rankings
 *   GET  /api/stats                       — Graph statistics
 */

const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const neo4j = require('neo4j-driver');
const { Pool } = require('pg');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const fs = require('fs');
const path = require('path');
if (process.env.NODE_ENV !== 'production') {
    dotenv.config({ path: path.join(__dirname, '../ai_engine/.env') });
}
const authModule = require('./routes/auth');
const graphRoutes = require('./routes/graph');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 4000;
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const allowedOrigins = new Set(configuredOrigins.length
    ? configuredOrigins
    : process.env.NODE_ENV === 'production'
        ? []
        : [
            'http://localhost:5173',
            'http://127.0.0.1:5173',
            'http://localhost:3000',
            'http://localhost:5000',
        ]);
if (process.env.NODE_ENV === 'production' && allowedOrigins.size === 0) {
    throw new Error('ALLOWED_ORIGINS must contain at least one trusted frontend origin in production');
}

// ─── Middleware ──────────────────────────────────────────────────────────────
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            imgSrc: ["'self'", "data:", "blob:"],
            connectSrc: ["'self'"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            objectSrc: ["'none'"],
            upgradeInsecureRequests: [],
        }
    },
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(cors({
    origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
    credentials: true
}));
app.use(express.json({ limit: '10mb' })); // Increased for Base64 image uploads
app.use(cookieParser());
app.use((req, res, next) => {
    const origin = req.get('origin');
    const unsafeMethod = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (origin && allowedOrigins.size > 0 && !allowedOrigins.has(origin)) {
        return res.status(403).json({ error: 'Request origin is not allowed' });
    }
    if (unsafeMethod && req.cookies?.token && (!origin || !allowedOrigins.has(origin))) {
        return res.status(403).json({ error: 'Cookie-authenticated requests require a trusted origin' });
    }
    return next();
});

// ─── Database Connections ────────────────────────────────────────────────────
const neo4jDriver = neo4j.driver(
    process.env.NEO4J_URI,
    neo4j.auth.basic(process.env.NEO4J_USER, process.env.NEO4J_PASSWORD)
);

const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });

// Make drivers available to routes
app.locals.neo4j = neo4jDriver;
app.locals.pgPool = pgPool;

const { runMigrations } = require('./migrations');

// ─── Routes ─────────────────────────────────────────────────────────────────
app.use('/api/auth', authModule.router);
app.use('/api', graphRoutes);

const b2bRoutes = require('./routes/b2b');
app.use('/api/v1/b2b', b2bRoutes);

const developerRoutes = require('./routes/developer');
app.use('/api/developer', developerRoutes);

const mediaRoutes = require('./routes/media');
app.use('/api/media', mediaRoutes);

const ingestRoutes = require('./routes/ingest');
app.use('/api/ingest', ingestRoutes);

const investigationsRoutes = require('./routes/investigations');
app.use('/api/investigations', investigationsRoutes);

const calibrationRoutes = require('./routes/calibration');
app.use('/api/calibration', calibrationRoutes);


app.get('/api/health', async (req, res) => {
    try {
        const session = neo4jDriver.session();
        await session.run('RETURN 1');
        await session.close();
        const pgClient = await pgPool.connect();
        pgClient.release();
        res.json({
            status: 'ok', neo4j: 'connected', postgres: 'connected',
            timestamp: new Date().toISOString()
        });
    } catch (e) {
        res.status(503).json({ status: 'error', message: e.message });
    }
});

// ─── Frontend Static Assets ──────────────────────────────────────────────────
const clientDistPath = path.join(__dirname, '../client/dist');
app.use(express.static(clientDistPath, { index: false })); // don't auto-serve index.html

// Helper to inject SSR metadata into index.html
const serveSSR = async (req, res, fetchMeta) => {
    try {
        const indexPath = path.join(clientDistPath, 'index.html');
        if (!fs.existsSync(indexPath)) return res.status(404).send('Frontend not built. Run npm run build in client.');

        let html = fs.readFileSync(indexPath, 'utf8');
        const meta = await fetchMeta(req);

        if (meta) {
            const ogTags = `
                <title>${meta.title}</title>
                <meta property="og:title" content="${meta.title}">
                <meta property="og:description" content="${meta.description}">
                <meta name="description" content="${meta.description}">
                <meta property="og:type" content="website">
                <meta name="twitter:card" content="summary_large_image">
            `;
            html = html.replace('</head>', `${ogTags}</head>`);
        }
        res.send(html);
    } catch (err) {
        console.error('SSR Error:', err);
        res.sendFile(path.join(clientDistPath, 'index.html'));
    }
};

// Intercept specific routes for OpenGraph insertion
app.get('/entity/:slug', async (req, res) => {
    await serveSSR(req, res, async (req) => {
        const session = neo4jDriver.session();
        try {
            const result = await session.run(
                'MATCH (e:Entity) WHERE toLower(e.name) = toLower($slug) RETURN e.name AS name, e.mention_count AS mentions LIMIT 1',
                { slug: decodeURIComponent(req.params.slug) }
            );
            if (result.records.length > 0) {
                const name = result.records[0].get('name');
                const mentions = result.records[0].get('mentions')?.toNumber() || 0;
                return {
                    title: `Explore '${name}' on Truth`,
                    description: `Discover the interconnected facts, claims, and sources surrounding ${name} (${mentions} mentions).`
                };
            }
        } finally {
            await session.close();
        }
        return null;
    });
});

app.get('/claim/:id', async (req, res) => {
    await serveSSR(req, res, async (req) => {
        const session = neo4jDriver.session();
        try {
            const result = await session.run(
                'MATCH (c:Claim {id: $id}) RETURN c.subject AS subj, c.predicate AS pred, c.object AS obj, c.epistemic_score AS score',
                { id: req.params.id }
            );
            if (result.records.length > 0) {
                const rec = result.records[0];
                const stmt = `${rec.get('subj')} ${rec.get('pred').replace(/_/g, ' ').toLowerCase()} ${rec.get('obj')}`;
                const score = Math.round(rec.get('score') * 100);
                return {
                    title: `Fact Check: ${stmt}`,
                    description: `Truth Analysis: Verified with an epistemic confidence score of ${score}%. Explore the evidence and provenance.`
                };
            }
        } finally {
            await session.close();
        }
        return null;
    });
});

// ─── Catch-All for React Router ──────────────────────────────────────────────
app.use((req, res) => {
    res.sendFile(path.join(clientDistPath, 'index.html'));
});

// ─── Start ───────────────────────────────────────────────────────────────────
const { fork } = require('child_process');

(async () => {
    try {
        // Run migrations with a longer timeout for deploys and DDL operations
        const migrationPromise = runMigrations({ pgPool, neo4jDriver });
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Migrations timeout after 60s')), 60000)
        );
        await Promise.race([migrationPromise, timeoutPromise]);
    } catch (err) {
        console.error('[Truth API] Failed to run migrations:', err);
        process.exit(1);
    }

    const outboxWorker = fork(path.join(__dirname, 'outbox_worker.js'));

    outboxWorker.on('error', (err) => {
        console.error('[Truth API] Outbox Worker Error:', err);
    });

    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`[Truth API] Running externally on port ${PORT}`);
        console.log(`[Truth API] Outbox Background Worker started.`);
    });
    
    // Attach WebSocket Firehose Handler
    const setupFirehose = require('./routes/firehose');
    const { wss, firehoseWorker } = setupFirehose(server, pgPool, allowedOrigins);

    process.on('exit', () => {
        neo4jDriver.close();
        pgPool.end();
        if (outboxWorker) outboxWorker.kill();
    });
})();
