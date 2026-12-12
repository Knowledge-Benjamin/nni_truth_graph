const express = require('express');
const { requireAdmin } = require('./auth');
const {
    calculateEvaluation,
    DATASET_SPLITS,
    evaluationCountKey,
    isObject,
    TASKS,
    validateCase,
    validateGoldLabel,
} = require('../lib/qualityEvaluation');

const router = express.Router();

function parseJsonb(value) {
    return typeof value === 'string' ? JSON.parse(value) : value;
}

router.get('/curve', requireAdmin, async (req, res) => {
    try {
        const pool = req.app.locals.pgPool;
        const result = await pool.query(`
            SELECT task, dataset_version, system_version, model_version,
                   prediction, gold_label, status
            FROM quality_evaluation_cases
            WHERE dataset_split = 'HOLDOUT'
              AND status IN ('ADJUDICATED', 'PENDING', 'NEEDS_ADJUDICATION', 'UNCERTAIN')
        `);
        const cases = [];
        const reviewableCounts = {};
        for (const row of result.rows) {
            if (row.status === 'ADJUDICATED' && row.gold_label !== null) {
                cases.push({
                    ...row,
                    prediction: parseJsonb(row.prediction),
                    gold_label: parseJsonb(row.gold_label),
                });
            } else if (['PENDING', 'NEEDS_ADJUDICATION', 'UNCERTAIN'].includes(row.status)) {
                const key = evaluationCountKey(
                    row.dataset_version,
                    row.system_version,
                    row.model_version,
                    row.task,
                );
                reviewableCounts[key] = (reviewableCounts[key] || 0) + 1;
            }
        }
        const evaluation = calculateEvaluation(cases, reviewableCounts);
        res.json({
            success: true,
            data: [],
            evaluation,
        });
    } catch (error) {
        console.error('Quality evaluation query error:', error);
        res.status(500).json({ success: false, error: 'Failed to evaluate human-adjudicated cases' });
    }
});

router.get('/review-queue', requireAdmin, async (req, res) => {
    const task = req.query.task;
    if (task && !TASKS.includes(task)) {
        return res.status(400).json({ error: `task must be one of: ${TASKS.join(', ')}` });
    }

    const stages = {
        ALL: null,
        ANNOTATE: 'PENDING',
        ADJUDICATE: 'NEEDS_ADJUDICATION',
        UNCERTAIN: 'UNCERTAIN',
    };
    const stage = req.query.stage || 'ALL';
    if (!Object.prototype.hasOwnProperty.call(stages, stage)) {
        return res.status(400).json({ error: 'stage must be ALL, ANNOTATE, ADJUDICATE, or UNCERTAIN' });
    }

    const limit = req.query.limit === undefined ? 10 : Number.parseInt(req.query.limit, 10);
    const page = req.query.page === undefined ? 1 : Number.parseInt(req.query.page, 10);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return res.status(400).json({ error: 'limit must be between 1 and 100' });
    }
    if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger((page - 1) * limit)) {
        return res.status(400).json({ error: 'page must be a positive safe integer' });
    }

    try {
        const pgPool = req.app.locals.pgPool;
        const countsResult = await pgPool.query(`
            SELECT status, COUNT(*)::int AS count
            FROM quality_evaluation_cases
            WHERE status IN ('PENDING', 'NEEDS_ADJUDICATION', 'UNCERTAIN')
              AND ($1::text IS NULL OR task = $1)
            GROUP BY status
        `, [task || null]);
        const statusCounts = Object.fromEntries(
            countsResult.rows.map(row => [row.status, Number(row.count)]),
        );
        const counts = {
            ALL: Object.values(statusCounts).reduce((sum, count) => sum + count, 0),
            ANNOTATE: statusCounts.PENDING || 0,
            ADJUDICATE: statusCounts.NEEDS_ADJUDICATION || 0,
            UNCERTAIN: statusCounts.UNCERTAIN || 0,
        };
        const result = await pgPool.query(`
            SELECT id, task, dataset_version, dataset_split, system_version, model_version, source_refs,
                   input, prediction, status, annotation, annotation_note,
                   created_by, annotator_id, created_at,
                   COALESCE((
                       SELECT jsonb_agg(jsonb_build_object(
                           'action', review_event.action,
                           'label', review_event.label,
                           'note', review_event.note,
                           'reviewerEmail', review_event.reviewer_email,
                           'createdAt', review_event.created_at
                       ) ORDER BY review_event.created_at, review_event.id)
                       FROM quality_evaluation_case_events review_event
                       WHERE review_event.case_id = quality_evaluation_cases.id
                   ), '[]'::jsonb) AS review_history
            FROM quality_evaluation_cases
            WHERE status IN ('PENDING', 'NEEDS_ADJUDICATION', 'UNCERTAIN')
              AND ($1::text IS NULL OR task = $1)
              AND ($2::text IS NULL OR status = $2)
            ORDER BY
                CASE status
                    WHEN 'NEEDS_ADJUDICATION' THEN 0
                    WHEN 'UNCERTAIN' THEN 1
                    ELSE 2
                END,
                created_at ASC,
                id ASC
            LIMIT $3 OFFSET $4
        `, [task || null, stages[stage], limit, (page - 1) * limit]);
        res.json({
            cases: result.rows,
            counts,
            total: counts[stage],
            page,
            limit,
        });
    } catch (error) {
        console.error('Evaluation review queue error:', error);
        res.status(500).json({ error: 'Failed to fetch evaluation review queue' });
    }
});

router.post('/cases', requireAdmin, async (req, res) => {
    const {
        caseKey, sourceGroupKey, task, datasetVersion, datasetSplit,
        systemVersion, modelVersion = null,
        sourceRefs, input, prediction,
    } = req.body || {};
    if (typeof caseKey !== 'string' || !caseKey.trim()) {
        return res.status(400).json({ error: 'caseKey is required for idempotent evaluation case creation' });
    }
    if (typeof sourceGroupKey !== 'string' || !sourceGroupKey.trim()) {
        return res.status(400).json({ error: 'sourceGroupKey is required to prevent source leakage across dataset splits' });
    }
    if (typeof datasetVersion !== 'string' || !datasetVersion.trim()) {
        return res.status(400).json({ error: 'datasetVersion is required' });
    }
    if (typeof systemVersion !== 'string' || !systemVersion.trim()) {
        return res.status(400).json({ error: 'systemVersion is required to keep model runs separately measurable' });
    }
    if (!DATASET_SPLITS.includes(datasetSplit)) {
        return res.status(400).json({ error: `datasetSplit must be one of: ${DATASET_SPLITS.join(', ')}` });
    }
    if (!Array.isArray(sourceRefs) || sourceRefs.length === 0) {
        return res.status(400).json({ error: 'sourceRefs must identify at least one source record' });
    }
    if (sourceRefs.some(ref => !isObject(ref)
        || typeof ref.type !== 'string'
        || !ref.type.trim()
        || (!(typeof ref.id === 'string' && ref.id.trim())
            && !(typeof ref.url === 'string' && ref.url.trim())))) {
        return res.status(400).json({ error: 'Each source reference requires a type and a non-empty id or URL' });
    }
    if (modelVersion !== null && (typeof modelVersion !== 'string' || !modelVersion.trim())) {
        return res.status(400).json({ error: 'modelVersion must be a non-empty string or null' });
    }

    try {
        validateCase(task, input, prediction);
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }

    let client;
    try {
        client = await req.app.locals.pgPool.connect();
        await client.query('BEGIN');
        await client.query(`
            INSERT INTO quality_evaluation_split_assignments (
                dataset_version, task, source_group_key, dataset_split
            )
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (dataset_version, task, source_group_key) DO NOTHING
        `, [datasetVersion.trim(), task, sourceGroupKey.trim(), datasetSplit]);
        const splitResult = await client.query(`
            SELECT dataset_split
            FROM quality_evaluation_split_assignments
            WHERE dataset_version = $1 AND task = $2 AND source_group_key = $3
            FOR UPDATE
        `, [datasetVersion.trim(), task, sourceGroupKey.trim()]);
        if (splitResult.rows[0]?.dataset_split !== datasetSplit) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Source group is already assigned to a different dataset split' });
        }

        const result = await client.query(`
            INSERT INTO quality_evaluation_cases (
                case_key, source_group_key, task, dataset_version, dataset_split,
                system_version, model_version,
                source_refs, input, prediction, status, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, 'PENDING', $11)
            ON CONFLICT DO NOTHING
            RETURNING id, task, dataset_version, dataset_split, system_version,
                      model_version, status, created_at
        `, [
            caseKey.trim(),
            sourceGroupKey.trim(),
            task,
            datasetVersion.trim(),
            datasetSplit,
            systemVersion.trim(),
            modelVersion,
            JSON.stringify(sourceRefs),
            JSON.stringify(input),
            JSON.stringify(prediction),
            req.user.id,
        ]);
        if (!result.rows.length) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Evaluation case already exists for this caseKey' });
        }
        await client.query('COMMIT');
        res.status(201).json({ case: result.rows[0] });
    } catch (error) {
        if (client) await client.query('ROLLBACK');
        console.error('Evaluation case creation error:', error);
        res.status(500).json({ error: 'Failed to create evaluation case' });
    } finally {
        if (client) client.release();
    }
});

router.post('/cases/:id/annotate', requireAdmin, async (req, res) => {
    const caseId = Number.parseInt(req.params.id, 10);
    const { decision, label, note = null } = req.body || {};
    if (!Number.isSafeInteger(caseId) || caseId < 1) {
        return res.status(400).json({ error: 'Invalid evaluation case id' });
    }
    if (!['LABEL', 'UNCERTAIN'].includes(decision)) {
        return res.status(400).json({ error: 'decision must be LABEL or UNCERTAIN' });
    }
    if (note !== null && typeof note !== 'string') {
        return res.status(400).json({ error: 'note must be a string or null' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(`
            SELECT id, task, status, created_by, prediction
            FROM quality_evaluation_cases
            WHERE id = $1
            FOR UPDATE
        `, [caseId]);
        if (!result.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Evaluation case not found' });
        }
        const evaluationCase = result.rows[0];
        if (evaluationCase.status !== 'PENDING') {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Only pending evaluation cases can be annotated' });
        }
        if (Number(evaluationCase.created_by) === Number(req.user.id)) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'The case creator cannot provide its independent annotation' });
        }
        if (decision === 'LABEL') {
            try {
                validateGoldLabel(
                    evaluationCase.task,
                    label,
                    parseJsonb(evaluationCase.prediction),
                );
            } catch (error) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: error.message });
            }
        } else if (label !== undefined) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Uncertain annotations must not include a gold label' });
        }

        const status = decision === 'LABEL' ? 'NEEDS_ADJUDICATION' : 'UNCERTAIN';
        await client.query(`
            UPDATE quality_evaluation_cases
            SET status = $1,
                annotation = $2::jsonb,
                annotation_note = $3,
                annotator_id = $4,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $5
        `, [
            status,
            decision === 'LABEL' ? JSON.stringify(label) : null,
            note,
            req.user.id,
            caseId,
        ]);
        await client.query(`
            INSERT INTO quality_evaluation_case_events
                (case_id, action, label, note, reviewer_id, reviewer_email)
            VALUES ($1, 'ANNOTATE', $2::jsonb, $3, $4, $5)
        `, [
            caseId,
            decision === 'LABEL' ? JSON.stringify(label) : null,
            note,
            req.user.id,
            req.user.email,
        ]);
        await client.query('COMMIT');
        res.json({ id: caseId, status });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Evaluation annotation error:', error);
        res.status(500).json({ error: 'Failed to annotate evaluation case' });
    } finally {
        client.release();
    }
});

router.post('/cases/:id/adjudicate', requireAdmin, async (req, res) => {
    const caseId = Number.parseInt(req.params.id, 10);
    const { decision = 'ADJUDICATED', label, note = null } = req.body || {};
    if (!Number.isSafeInteger(caseId) || caseId < 1) {
        return res.status(400).json({ error: 'Invalid evaluation case id' });
    }
    if (!['ADJUDICATED', 'UNCERTAIN'].includes(decision)) {
        return res.status(400).json({ error: 'decision must be ADJUDICATED or UNCERTAIN' });
    }
    if (note !== null && typeof note !== 'string') {
        return res.status(400).json({ error: 'note must be a string or null' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(`
            SELECT id, task, status, annotator_id, prediction
            FROM quality_evaluation_cases
            WHERE id = $1
            FOR UPDATE
        `, [caseId]);
        if (!result.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Evaluation case not found' });
        }
        const evaluationCase = result.rows[0];
        if (!['NEEDS_ADJUDICATION', 'UNCERTAIN'].includes(evaluationCase.status)) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Case must have an annotation before independent adjudication' });
        }
        if (Number(evaluationCase.annotator_id) === Number(req.user.id)) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Adjudication must be performed by a different reviewer' });
        }
        if (decision === 'ADJUDICATED') {
            try {
                validateGoldLabel(
                    evaluationCase.task,
                    label,
                    parseJsonb(evaluationCase.prediction),
                );
            } catch (error) {
                await client.query('ROLLBACK');
                return res.status(400).json({ error: error.message });
            }
        } else if (label !== undefined) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Uncertain adjudications must not include a gold label' });
        }

        await client.query(`
            UPDATE quality_evaluation_cases
            SET status = $1,
                gold_label = $2::jsonb,
                adjudication_note = $3,
                adjudicator_id = $4,
                adjudicated_at = CASE WHEN $1 = 'ADJUDICATED' THEN CURRENT_TIMESTAMP ELSE NULL END,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $5
        `, [
            decision,
            decision === 'ADJUDICATED' ? JSON.stringify(label) : null,
            note,
            req.user.id,
            caseId,
        ]);
        await client.query(`
            INSERT INTO quality_evaluation_case_events
                (case_id, action, label, note, reviewer_id, reviewer_email)
            VALUES ($1, $2, $3::jsonb, $4, $5, $6)
        `, [
            caseId,
            decision,
            decision === 'ADJUDICATED' ? JSON.stringify(label) : null,
            note,
            req.user.id,
            req.user.email,
        ]);
        await client.query('COMMIT');
        res.json({ id: caseId, status: decision });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Evaluation adjudication error:', error);
        res.status(500).json({ error: 'Failed to adjudicate evaluation case' });
    } finally {
        client.release();
    }
});

module.exports = router;
