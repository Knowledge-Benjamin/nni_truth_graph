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
const { authenticateAdmin, requireAdmin } = require('./auth');
const { requireProjectAccess } = require('../middleware/projectAccess');

const REPORT_OUTPUT_DIR = path.resolve(process.cwd(), process.env.REPORT_OUTPUT_DIR || './investigation_reports');
const SOURCE_ANCHOR_TYPES = new Set(['NONE', 'SOFT', 'REGULATOR', 'COURT', 'REGISTRY']);
router.use(
    authenticateAdmin,
    (req, res, next) => requireProjectAccess({
        requireProject: true,
        write: !['GET', 'HEAD', 'OPTIONS'].includes(req.method),
    })(req, res, next)
);

function requireSelectedProject(req, res) {
    if (req.projectContext?.projectId) return true;
    res.status(400).json({ error: 'Select a project using X-Project-Id before creating project data' });
    return false;
}

function parsePositiveId(value) {
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function predictionFingerprint(prediction) {
    const normalized = prediction.trim().toLowerCase().replace(/\s+/g, ' ');
    return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

// ─── GET /api/investigations/sources?investigation_id=... ───────────────────
router.get('/sources', async (req, res) => {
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
             JOIN investigations i ON i.id = ru.investigation_id
             WHERE i.id = $1
               AND i.project_id = $2
               AND i.organization_id = $3
             ORDER BY s.domain, s.id
             LIMIT 500`,
            [
                investigationId,
                req.projectContext.projectId,
                req.projectContext.organizationId,
            ]
        );
        res.json(result.rows);
    } catch (err) {
        console.error('[Investigations API] GET evidence sources error:', err.message);
        res.status(500).json({ error: 'Failed to fetch investigation sources' });
    }
});

// ─── PATCH /api/investigations/sources/:sourceId/classification ─────────────
router.patch('/sources/:sourceId/classification', requireAdmin, async (req, res) => {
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
               AND ($5::integer IS NULL OR EXISTS (
                   SELECT 1 FROM raw_urls ru
                   WHERE ru.source_id = sources.id
                     AND ru.project_id = $5
               ))
             RETURNING id, name, url, domain, source_type, anchor_type,
                       source_origin_key, classification_reviewed`,
            [
                source_type,
                anchor_type,
                typeof source_origin_key === 'string' && source_origin_key.trim()
                    ? source_origin_key.trim()
                    : null,
                sourceId,
                req.projectContext?.projectId ?? null,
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
router.get('/:id/evidence-ledger', async (req, res) => {
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });

    try {
        const pool = req.app.locals.pgPool;
        const [searches, predictions] = await Promise.all([
            pool.query(
                `SELECT s.id, s.lead_id, s.query, s.provider, s.status, s.started_at, s.completed_at,
                        result_count, url_count, attached_url_count, error
                 FROM investigation_searches s
                 JOIN investigations i ON i.id = s.investigation_id
                 WHERE i.id = $1
                   AND ($2::integer IS NULL OR i.project_id = $2)
                 ORDER BY s.started_at DESC, s.id DESC
                 LIMIT 500`,
                [id, req.projectContext?.projectId ?? null]
            ),
            pool.query(
                `SELECT p.id, p.prediction, p.verification_plan, p.status, p.registered_at,
                        checked_at, outcome_notes, verification_search_id
                 FROM investigation_predictions p
                 JOIN investigations i ON i.id = p.investigation_id
                 WHERE i.id = $1
                   AND ($2::integer IS NULL OR i.project_id = $2)
                 ORDER BY p.registered_at DESC, p.id DESC
                 LIMIT 200`,
                [id, req.projectContext?.projectId ?? null]
            ),
        ]);
        res.json({ searches: searches.rows, predictions: predictions.rows });
    } catch (err) {
        console.error('[Investigations API] GET evidence ledger error:', err.message);
        res.status(500).json({ error: 'Failed to fetch investigation evidence ledger' });
    }
});

// ─── POST /api/investigations/:id/predictions ───────────────────────────────
router.post('/:id/predictions', async (req, res) => {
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
             SELECT i.id, $2, $3, $4
             FROM investigations i
             WHERE i.id = $1
               AND ($5::integer IS NULL OR i.project_id = $5)
             ON CONFLICT (investigation_id, fingerprint) DO NOTHING
             RETURNING id, prediction, verification_plan, status, registered_at`,
            [
                id,
                prediction.trim(),
                verification_plan.trim(),
                predictionFingerprint(prediction),
                req.projectContext?.projectId ?? null,
            ]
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
router.post('/:id/predictions/:predictionId/verify', async (req, res) => {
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
               AND ($6::integer IS NULL OR EXISTS (
                   SELECT 1 FROM investigations i
                   WHERE i.id = p.investigation_id AND i.project_id = $6
               ))
             RETURNING p.id, p.status, p.registered_at, p.checked_at,
                       p.outcome_notes, p.verification_search_id`,
            [status, outcome_notes.trim(), predictionId, id, searchId, req.projectContext?.projectId ?? null]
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
// Body: { target, objective, goal_type?, target_type_hint?, max_leads?, max_days?, concurrent_agents? }
router.post('/', async (req, res) => {
    const { target, objective, goal_type, target_type_hint, max_leads, max_days, concurrent_agents } = req.body;
    if (!target || typeof target !== 'string' || !target.trim()) {
        return res.status(400).json({ error: 'target is required' });
    }
    if (typeof objective !== 'string' || !objective.trim()) {
        return res.status(400).json({ error: 'objective is required' });
    }
    if (target_type_hint !== undefined && target_type_hint !== null && typeof target_type_hint !== 'string') {
        return res.status(400).json({ error: 'target_type_hint must be a string' });
    }
    const targetTypeHint = typeof target_type_hint === 'string'
        ? target_type_hint.trim().toUpperCase()
        : null;
    const supportedTargetTypes = new Set([
        'PERSON', 'ORGANISATION', 'EVENT', 'EMAIL', 'IP', 'DOMAIN', 'WALLET', 'QUESTION',
    ]);
    if (targetTypeHint && !supportedTargetTypes.has(targetTypeHint)) {
        return res.status(400).json({ error: 'target_type_hint is not supported' });
    }
    if (!requireSelectedProject(req, res)) return;

    const pgPool = req.app.locals.pgPool;
    try {
        const result = await pgPool.query(
            `INSERT INTO investigations
                 (target, objective, goal_type, max_leads, max_days, concurrent_agents, status,
                      organization_id, project_id, created_by_user_id, findings)
                 VALUES ($1, $2, $3, $4, $5, $6, 'PAUSED', $7, $8, $9, $10::jsonb)
             RETURNING id, target, objective, goal_type, status, created_at`,
            [
                target.trim(),
                objective.trim(),
                goal_type             || 'PROFILING',
                max_leads             || 500,
                max_days              || 14,
                concurrent_agents     || 5,
                req.projectContext.organizationId,
                req.projectContext.projectId,
                req.user.id,
                JSON.stringify(targetTypeHint ? { target_type_override: targetTypeHint } : {}),
            ]
        );
        res.status(201).json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] POST error:', err.message);
        res.status(500).json({ error: 'Failed to create investigation' });
    }
});

// ─── GET /api/investigations ──────────────────────────────────────────────────
router.get('/', async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const projectId = req.projectContext.projectId;
    const scope = projectId === null ? '' : 'WHERE i.project_id = $1';
    try {
        const result = await pgPool.query(
            `SELECT i.id, i.target, i.objective, i.goal_type, i.status,
                    i.leads_explored, i.novel_discoveries, i.max_leads,
                    i.created_at, i.completed_at,
                    COUNT(il.id) FILTER (WHERE il.status = 'PENDING')  AS pending_leads,
                    COUNT(il.id) FILTER (WHERE il.status = 'EXPLORED') AS explored_leads,
                    i.findings->>'goal_achieved' AS goal_achieved,
                    i.findings->>'last_harvest_summary' AS last_summary
             FROM investigations i
             LEFT JOIN investigation_leads il ON il.investigation_id = i.id
             ${scope}
             GROUP BY i.id
             ORDER BY i.created_at DESC
             LIMIT 100`,
            projectId === null ? [] : [projectId]
        );
        res.json(result.rows);
    } catch (err) {
        console.error('[Investigations API] GET list error:', err.message);
        res.status(500).json({ error: 'Failed to list investigations' });
    }
});

// ─── GET /api/investigations/:id ─────────────────────────────────────────────
router.get('/:id', async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    const projectId = req.projectContext.projectId;
    const projectFilterSql = projectId === null ? '' : 'AND i.project_id = $2';
    const params = projectId === null ? [id] : [id, projectId];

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
               ${projectFilterSql}
             GROUP BY i.id`,
            params
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Investigation not found' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error('[Investigations API] GET single error:', err.message);
        res.status(500).json({ error: 'Failed to fetch investigation' });
    }
});

router.get('/:id/report/file', async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    const projectId = req.projectContext.projectId;
    const projectFilterSql = projectId === null ? '' : 'AND project_id = $2';
    const params = projectId === null ? [id] : [id, projectId];

    try {
        const result = await pgPool.query(
            `SELECT findings->>'report_file' AS report_file FROM investigations
             WHERE id = $1 ${projectFilterSql}`,
            params
        );
        if (!result.rows.length) return res.status(404).json({ error: 'Investigation not found' });

        const reportFile = result.rows[0].report_file;
        if (!reportFile) return res.status(404).json({ error: 'Report file not found' });

        const resolvedPath = path.isAbsolute(reportFile)
            ? reportFile
            : path.resolve(process.cwd(), reportFile);

        const relativePath = path.relative(REPORT_OUTPUT_DIR, resolvedPath);
        if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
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
router.get('/:id/leads', async (req, res) => {
    const pgPool  = req.app.locals.pgPool;
    const id      = parsePositiveId(req.params.id);
    const page    = parseInt(req.query.page  || '1');
    const limit   = Math.min(parseInt(req.query.limit || '50'), 200);
    const status  = req.query.status || null;
    if (!id) return res.status(400).json({ error: 'Invalid id' });

    try {
        const projectId = req.projectContext.projectId;
        const params = [id];
        const scope = projectId === null ? '' : `AND EXISTS (
            SELECT 1 FROM investigations i
            WHERE i.id = investigation_leads.investigation_id AND i.project_id = $${params.length + 1}
        )`;
        if (projectId !== null) params.push(projectId);
        params.push(limit, (page - 1) * limit);
        const limitParam = params.length - 1;
        const offsetParam = params.length;
        const filter = status ? `AND status = $${params.length + 1}` : '';
        if (status) params.push(status);

        const result = await pgPool.query(
            `SELECT id, entity_name, lead_type, priority, status,
                    claimed_at, explored_at, sub_leads_generated, created_at
             FROM investigation_leads
             WHERE investigation_id = $1 ${scope} ${filter}
             ORDER BY priority DESC, created_at ASC
             LIMIT $${limitParam} OFFSET $${offsetParam}`,
            params
        );
        res.json(result.rows);
    } catch (err) {
        console.error('[Investigations API] GET leads error:', err.message);
        res.status(500).json({ error: 'Failed to fetch leads' });
    }
});

// ─── POST /api/investigations/:id/pause ──────────────────────────────────────
router.post('/:id/pause', async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    try {
        const projectId = req.projectContext.projectId;
        const result = await pgPool.query(
            `UPDATE investigations SET status = 'PAUSED'
             WHERE id = $1 AND status = 'ACTIVE'
               AND ($2::integer IS NULL OR project_id = $2)`,
            [id, projectId]
        );
        if (!result.rowCount) return res.status(404).json({ error: 'Active investigation not found' });
        res.json({ success: true, status: 'PAUSED' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── POST /api/investigations/:id/resume ─────────────────────────────────────
router.post('/:id/resume', async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    try {
        const projectId = req.projectContext.projectId;
        const result = await pgPool.query(
            `UPDATE investigations SET status = 'ACTIVE'
             WHERE id = $1 AND status = 'PAUSED'
               AND ($2::integer IS NULL OR project_id = $2)`,
            [id, projectId]
        );
        if (!result.rowCount) return res.status(404).json({ error: 'Paused investigation not found' });
        res.json({ success: true, status: 'ACTIVE' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ─── DELETE /api/investigations/:id ──────────────────────────────────────────
router.delete('/:id', async (req, res) => {
    const pgPool = req.app.locals.pgPool;
    const id = parsePositiveId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    try {
        const result = await pgPool.query(
            `DELETE FROM investigations
             WHERE id = $1 AND ($2::integer IS NULL OR project_id = $2)`,
            [id, req.projectContext.projectId]
        );
        if (!result.rowCount) return res.status(404).json({ error: 'Investigation not found' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
