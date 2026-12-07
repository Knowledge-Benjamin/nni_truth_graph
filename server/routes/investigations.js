/**
 * server/routes/investigations.js
 * ─────────────────────────────────────────────────────────────────────────────
 * REST API for the OSINT Investigation Orchestrator.
 *
 * Endpoints:
 *   POST /api/investigations              — Start a new investigation
 *   GET  /api/investigations              — List all investigations (with status)
 *   GET  /api/investigations/:id          — Get a single investigation + findings
 *   GET  /api/investigations/:id/leads    — Paginated leads for an investigation
 *   GET  /api/investigations/:id/evidence-ledger — Searches and predictions
 *   POST /api/investigations/:id/predictions — Register a falsifiable prediction
 *   GET  /api/investigations/sources       — Sources used by an investigation
 *   PATCH /api/investigations/sources/:id/classification — Review a source
 *   POST /api/investigations/:id/pause    — Pause an active investigation
 *   POST /api/investigations/:id/resume   — Resume a paused investigation
 *   DELETE /api/investigations/:id        — Cancel & delete an investigation
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const { createHash } = require('crypto');
const router  = express.Router();
const { authenticateAdmin } = require('./auth');

const REPORT_OUTPUT_DIR = path.resolve(process.cwd(), process.env.REPORT_OUTPUT_DIR || './investigation_reports');
const SOURCE_ANCHOR_TYPES = new Set(['NONE', 'SOFT', 'REGULATOR', 'COURT', 'REGISTRY']);

function parsePositiveId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function predictionFingerprint(prediction) {
    const normalized = prediction.trim().toLowerCase().replace(/\s+/g, ' ');
    return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

// ─── GET /api/investigations/sources?investigation_id=... ───────────────────
router.get('/sources', authenticateAdmin, async (req, res) => {
    const investigationId = parsePositiveId(req.query.investigation_id);
    if (!investigationId) {
        return res.status(400).json({ error: 'investigation_id must be a positive integer' });
    }

    try {
        const result = await req.app.locals.pgPool.query(
            `SELECT DISTINCT s.id, s.name, s.url, s.domain, s.source_type,
                    s.anchor_type, s.source_origin_key, s.classification_reviewed
             FROM sources s
             JOIN raw_urls ru ON ru.source_id = s.id
             WHERE ru.metadata->>'investigation_id' = $1
             ORDER BY s.domain, s.id
             LIMIT 500`,
            [String(investigationId)]
        );
        res.json(result.rows);
    } catch (err) {
        console.error('[Investigations API] GET evidence sources error:', err.message);
        res.status(500).json({ error: 'Failed to fetch investigation sources' });
    }
});

// ─── PATCH /api/investigations/sources/:sourceId/classification ─────────────
router.patch('/sources/:sourceId/classification', authenticateAdmin, async (req, res) => {
    const sourceId = parsePositiveId(req.params.sourceId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { source_type, anchor_type, source_origin_key } = body;
    if (!sourceId) return res.status(400).json({ error: 'Invalid source id' });
    if (typeof source_type !== 'string' || !/^[A-Z][A-Z0-9_]{0,31}$/.test(source_type)) {
        return res.status(400).json({ error: 'source_type must be an uppercase classification code' });
    }
    if (!SOURCE_ANCHOR_TYPES.has(anchor_type)) {
        return res.status(400).json({ error: 'anchor_type must be NONE, SOFT, REGULATOR, COURT, or REGISTRY' });
    }
    if (source_origin_key !== null && source_origin_key !== undefined &&
        (typeof source_origin_key !== 'string' || source_origin_key.trim().length > 256)) {
        return res.status(400).json({ error: 'source_origin_key must be null or a string of at most 256 characters' });
    }

    try {
        const result = await req.app.locals.pgPool.query(
            `UPDATE sources
             SET source_type = $1,
                 anchor_type = $2,
                 source_origin_key = $3,
                 classification_reviewed = TRUE
             WHERE id = $4
             RETURNING id, name, url, domain, source_type, anchor_type,
                       source_origin_key, classification_reviewed`,
            [
                source_type,
                anchor_type,
                typeof source_origin_key === 'string' && source_origin_key.trim()
                    ? source_origin_key.trim()
                    : null,
                sourceId,
            ]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Source not found' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] PATCH source classification error:', err.message);
        res.status(500).json({ error: 'Failed to update source classification' });
    }
});

// ─── GET /api/investigations/:id/evidence-ledger ────────────────────────────
router.get('/:id/evidence-ledger', authenticateAdmin, async (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });

    try {
        const pool = req.app.locals.pgPool;
        const [searches, predictions] = await Promise.all([
            pool.query(
                `SELECT id, lead_id, query, provider, status, started_at, completed_at,
                        result_count, url_count, attached_url_count, error
                 FROM investigation_searches
                 WHERE investigation_id = $1
                 ORDER BY started_at DESC, id DESC
                 LIMIT 500`,
                [id]
            ),
            pool.query(
                `SELECT id, prediction, verification_plan, status, registered_at,
                        checked_at, outcome_notes, verification_search_id
                 FROM investigation_predictions
                 WHERE investigation_id = $1
                 ORDER BY registered_at DESC, id DESC
                 LIMIT 200`,
                [id]
            ),
        ]);
        res.json({ searches: searches.rows, predictions: predictions.rows });
    } catch (err) {
        console.error('[Investigations API] GET evidence ledger error:', err.message);
        res.status(500).json({ error: 'Failed to fetch investigation evidence ledger' });
    }
});

// ─── POST /api/investigations/:id/predictions ───────────────────────────────
router.post('/:id/predictions', authenticateAdmin, async (req, res) => {
    const id = parsePositiveId(req.params.id);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { prediction, verification_plan } = body;
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    if (typeof prediction !== 'string' || !prediction.trim() ||
        typeof verification_plan !== 'string' || !verification_plan.trim()) {
        return res.status(400).json({ error: 'prediction and verification_plan are required' });
    }

    try {
        const result = await req.app.locals.pgPool.query(
            `INSERT INTO investigation_predictions
                 (investigation_id, prediction, verification_plan, fingerprint)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (investigation_id, fingerprint) DO NOTHING
             RETURNING id, prediction, verification_plan, status, registered_at`,
            [id, prediction.trim(), verification_plan.trim(), predictionFingerprint(prediction)]
        );
        if (!result.rows.length) {
            return res.status(409).json({ error: 'This prediction is already registered for the investigation' });
        }
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] POST prediction error:', err.message);
        res.status(500).json({ error: 'Failed to register prediction' });
    }
});

// ─── POST /api/investigations/:id/predictions/:predictionId/verify ──────────
router.post('/:id/predictions/:predictionId/verify', authenticateAdmin, async (req, res) => {
    const id = parsePositiveId(req.params.id);
    const predictionId = parsePositiveId(req.params.predictionId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const searchId = parsePositiveId(body.verification_search_id);
    const { status, outcome_notes } = body;
    if (!id || !predictionId || !searchId) {
        return res.status(400).json({ error: 'Investigation, prediction, and search ids must be positive integers' });
    }
    if (!['CONFIRMED', 'REFUTED', 'INCONCLUSIVE'].includes(status)) {
        return res.status(400).json({ error: 'status must be CONFIRMED, REFUTED, or INCONCLUSIVE' });
    }
    if (typeof outcome_notes !== 'string' || !outcome_notes.trim()) {
        return res.status(400).json({ error: 'outcome_notes are required' });
    }

    try {
        const result = await req.app.locals.pgPool.query(
            `UPDATE investigation_predictions p
             SET status = $1,
                 checked_at = CURRENT_TIMESTAMP,
                 outcome_notes = $2,
                 verification_search_id = s.id
             FROM investigation_searches s
             WHERE p.id = $3
               AND p.investigation_id = $4
               AND p.status = 'REGISTERED'
               AND s.id = $5
               AND s.investigation_id = p.investigation_id
               AND s.status = 'COMPLETED'
               AND s.started_at > p.registered_at
             RETURNING p.id, p.status, p.registered_at, p.checked_at,
                       p.outcome_notes, p.verification_search_id`,
            [status, outcome_notes.trim(), predictionId, id, searchId]
        );
        if (!result.rows.length) {
            return res.status(409).json({
                error: 'Prediction must be registered and verified by a later completed search in the same investigation',
            });
        }
        res.json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] POST prediction verification error:', err.message);
        res.status(500).json({ error: 'Failed to verify prediction' });
    }
});

// ─── POST /api/investigations ─────────────────────────────────────────────────
// Body: { target, goal_type?, max_leads?, max_days?, concurrent_agents? }
router.post('/', authenticateAdmin, async (req, res) => {
    const { target, goal_type, max_leads, max_days, concurrent_agents } = req.body;
    if (!target || typeof target !== 'string' || !target.trim()) {
        return res.status(400).json({ error: 'target is required' });
    }

    const pgPool = req.app.locals.pgPool;
    try {
        const result = await pgPool.query(
            `INSERT INTO investigations
                 (target, goal_type, max_leads, max_days, concurrent_agents, status)
             VALUES ($1, $2, $3, $4, $5, 'ACTIVE')
             RETURNING id, target, goal_type, status, created_at`,
            [
                target.trim(),
                goal_type             || 'PROFILING',
                max_leads             || 500,
                max_days              || 14,
                concurrent_agents     || 5,
            ]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] POST error:', err.message);
        res.status(500).json({ error: 'Failed to create investigation' });
    }
});

// ─── GET /api/investigations ──────────────────────────────────────────────────
router.get('/', authenticateAdmin, async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    try {
        const result = await pgPool.query(
            `SELECT i.id, i.target, i.goal_type, i.status,
                    i.leads_explored, i.novel_discoveries, i.max_leads,
                    i.created_at, i.completed_at,
                    COUNT(il.id) FILTER (WHERE il.status = 'PENDING')  AS pending_leads,
                    COUNT(il.id) FILTER (WHERE il.status = 'EXPLORED') AS explored_leads,
                    i.findings->>'goal_achieved' AS goal_achieved,
                    i.findings->>'last_harvest_summary' AS last_summary
             FROM investigations i
             LEFT JOIN investigation_leads il ON il.investigation_id = i.id
             GROUP BY i.id
             ORDER BY i.created_at DESC
             LIMIT 100`
        );
        res.json(result.rows);
    } catch (err) {
        console.error('[Investigations API] GET list error:', err.message);
        res.status(500).json({ error: 'Failed to list investigations' });
    }
});

// ─── GET /api/investigations/:id ─────────────────────────────────────────────
router.get('/:id', authenticateAdmin, async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid id' });

    try {
        const result = await pgPool.query(
            `SELECT i.*,
                    COUNT(il.id) FILTER (WHERE il.status = 'PENDING')  AS pending_leads,
                    COUNT(il.id) FILTER (WHERE il.status = 'EXPLORED') AS explored_leads,
                    COUNT(il.id) FILTER (WHERE il.status = 'CLAIMED')  AS active_leads,
                    i.findings->>'goal_achieved' AS goal_achieved,
                    i.findings->>'last_harvest_summary' AS last_summary
             FROM investigations i
             LEFT JOIN investigation_leads il ON il.investigation_id = i.id
             WHERE i.id = $1
             GROUP BY i.id`,
            [id]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Investigation not found' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] GET single error:', err.message);
        res.status(500).json({ error: 'Failed to fetch investigation' });
    }
});

router.get('/:id/report/file', authenticateAdmin, async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid id' });

    try {
        const result = await pgPool.query(
            `SELECT findings->>'report_file' AS report_file FROM investigations WHERE id = $1`,
            [id]
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Investigation not found' });

        const reportFile = result.rows[0].report_file;
        if (!reportFile) return res.status(404).json({ error: 'Report file not found' });

        const resolvedPath = path.isAbsolute(reportFile)
            ? reportFile
            : path.resolve(process.cwd(), reportFile);

        if (!resolvedPath.startsWith(REPORT_OUTPUT_DIR)) {
            return res.status(403).json({ error: 'Report download forbidden' });
        }

        if (!fs.existsSync(resolvedPath)) {
            return res.status(404).json({ error: 'Report file not found on disk' });
        }

        res.sendFile(resolvedPath);
    } catch (err) {
        console.error('[Investigations API] GET report file error:', err.message);
        res.status(500).json({ error: 'Failed to fetch report file' });
    }
});

// ─── GET /api/investigations/:id/leads ───────────────────────────────────────
router.get('/:id/leads', authenticateAdmin, async (req, res) => {
    const pgPool  = req.app.locals.pgPool;
    const id      = parseInt(req.params.id);
    const page    = parseInt(req.query.page  || '1');
    const limit   = Math.min(parseInt(req.query.limit || '50'), 200);
    const status  = req.query.status || null;
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid id' });

    try {
        const params  = [id, limit, (page - 1) * limit];
        const filter  = status ? `AND status = $4` : '';
        if (status) params.push(status);

        const result = await pgPool.query(
            `SELECT id, entity_name, lead_type, priority, status,
                    claimed_at, explored_at, sub_leads_generated, created_at
             FROM investigation_leads
             WHERE investigation_id = $1 ${filter}
             ORDER BY priority DESC, created_at ASC
             LIMIT $2 OFFSET $3`,
            params
        );
        res.json(result.rows);
    } catch (err) {
        console.error('[Investigations API] GET leads error:', err.message);
        res.status(500).json({ error: 'Failed to fetch leads' });
    }
});

// ─── POST /api/investigations/:id/pause ──────────────────────────────────────
router.post('/:id/pause', authenticateAdmin, async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid id' });
    try {
        await pgPool.query(
            `UPDATE investigations SET status = 'PAUSED' WHERE id = $1 AND status = 'ACTIVE'`,
            [id]
        );
        res.json({ success: true, status: 'PAUSED' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── POST /api/investigations/:id/resume ─────────────────────────────────────
router.post('/:id/resume', authenticateAdmin, async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid id' });
    try {
        await pgPool.query(
            `UPDATE investigations SET status = 'ACTIVE' WHERE id = $1 AND status = 'PAUSED'`,
            [id]
        );
        res.json({ success: true, status: 'ACTIVE' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── DELETE /api/investigations/:id ──────────────────────────────────────────
router.delete('/:id', authenticateAdmin, async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid id' });
    try {
        await pgPool.query(`DELETE FROM investigations WHERE id = $1`, [id]);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
