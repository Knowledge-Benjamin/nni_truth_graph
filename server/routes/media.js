const express = require('express');
const router = express.Router();
const { authenticateAdmin } = require('./auth');
const { requireProjectAccess } = require('../middleware/projectAccess');
const http = require('http');
const https = require('https');
const rateLimit = require('express-rate-limit');

router.use(
    authenticateAdmin,
    requireProjectAccess({ requireProject: true })
);
router.use(rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
}));

// Minimal POST helper — replaces axios with zero extra deps
function postJSON(url, body, apiKey = null, timeoutMs = 130000) {   // 130s: covers protracted Cloud Run deepfake Tensor background boot loop
    return new Promise((resolve, reject) => {
        const parsed = new URL(url);
        const payload = JSON.stringify(body);
        const lib = parsed.protocol === 'https:' ? https : http;
        const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) };
        if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

        const req = lib.request({
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'POST',
            headers,
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try { resolve(JSON.parse(data)); } catch (e) { reject(new Error('Invalid JSON from Vision server')); }
                } else {
                    reject(new Error(`Vision server responded HTTP ${res.statusCode}`));
                }
            });
        });
        req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('VISION_TIMEOUT')); });
        req.on('error', (e) => {
            if (e.code === 'ECONNREFUSED') reject(new Error('VISION_UNREACHABLE'));
            else reject(e);
        });
        req.write(payload);
        req.end();
    });
}

function parseInvestigationId(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value);
    if (!/^[1-9]\d*$/.test(text)) return null;
    const id = Number(text);
    return Number.isSafeInteger(id) ? id : null;
}

router.post('/verify', async (req, res) => {
    const { image, intent } = req.body;

    if (!image || !intent) {
        return res.status(400).json({ error: 'Missing image or intent' });
    }

    const requiresInvestigationScope = intent === 'trace' || intent === 'debunk';
    const investigationId = requiresInvestigationScope
        ? parseInvestigationId(req.body.investigation_id)
        : null;
    if (requiresInvestigationScope && !investigationId) {
        return res.status(400).json({ error: 'A valid investigation_id is required.' });
    }

    const visionUrl = process.env.ALL_INFERENCE_VISION_URL;
    if (!visionUrl) {
        console.error('[Media API] ALL_INFERENCE_VISION_URL env var is not set on this deployment.');
        return res.status(503).json({
            error: 'Combined inference service not configured',
            detail: 'ALL_INFERENCE_VISION_URL must point to the combined inference deployment\'s media API (port 7860).'
        });
    }
    if (!process.env.VISION_API_KEY) {
        console.error('[Media API] VISION_API_KEY is not configured for the combined inference service.');
        return res.status(503).json({ error: 'Combined inference authentication is not configured' });
    }

    try {
        let data;
        try {
            data = await postJSON(
                `${visionUrl}/embed_media`,
                { image_base64: [image] },
                process.env.VISION_API_KEY
            );
        } catch (visionErr) {
            if (visionErr.message === 'VISION_UNREACHABLE') {
                return res.status(503).json({ error: 'Vision server is offline or unreachable', visionUrl });
            }
            if (visionErr.message === 'VISION_TIMEOUT') {
                return res.status(503).json({ error: 'Vision server is cold-starting — retry in 30s', visionUrl });
            }
            throw visionErr;
        }

        const classifierScores = data.classifier_scores?.[0] ?? null;
        const classifierStatus = data.classifier_status?.[0] ?? 'unavailable';
        const embedding = data.embeddings?.[0] ?? null;

        const pgPool = req.app.locals.pgPool;

        // Intent Switch
        if (intent === 'deepfake') {
            // Bypass Neo4j and Postgres entirely. Just return the live tensor score.
            return res.json({
                intent: 'deepfake',
                matchFound: false,
                syntheticProbability: null,
                classifierScores,
                classifierStatus,
                message: classifierStatus === 'unavailable'
                    ? 'Media was processed, but classifier scores are unavailable.'
                    : 'Separate, uncalibrated media-model signals are available for human review.'
            });
        }

        if (intent === 'trace') {
            // Find earliest match in media_provenance
            if (!embedding) {
                return res.status(500).json({ error: 'Failed to generate CLIP embedding' });
            }
            const query = `
                SELECT mp.id, mp.media_url, mp.synthetic_probability, ra.title, ra.author, ra.publish_date,
                       1 - (mp.clip_embedding <=> $1::vector) AS similarity
                FROM media_provenance mp
                JOIN raw_articles ra ON mp.raw_article_id = ra.id
                JOIN raw_urls ru ON ru.id = ra.url_id
                WHERE ru.organization_id = $2
                  AND ru.project_id = $3
                  AND ru.investigation_id = $4
                  AND (1 - (mp.clip_embedding <=> $1::vector)) > 0.94
                ORDER BY ra.publish_date ASC
                LIMIT 5;
            `;

            const client = await pgPool.connect();
            try {
                const results = await client.query(query, [
                    JSON.stringify(embedding),
                    req.projectContext.organizationId,
                    req.projectContext.projectId,
                    investigationId,
                ]);
                
                if (results.rows.length === 0) {
                    return res.json({
                        intent: 'trace',
                        matchFound: false,
                        syntheticProbability: null,
                        classifierScores,
                        classifierStatus,
                        message: `This exact media has never been tracked by the Truth Graph.`
                    });
                }

                return res.json({
                    intent: 'trace',
                    matchFound: true,
                    syntheticProbability: null,
                    classifierScores,
                    classifierStatus,
                    patientZero: results.rows[0],
                    allMatches: results.rows
                });
            } finally {
                client.release();
            }
        }

        if (intent === 'debunk') {
            // For 'debunk', we assume cross-modal semantic bridge, but since the frontend 
            // doesn't pass audio transcripts yet, we bind to the Extracted Claims table via the matching article.
            
            if (!embedding) return res.status(500).json({ error: 'Missing CLIP embedding' });
            const client = await pgPool.connect();
            try {
                // Find nearest media match
                const matchRes = await client.query(`
                    SELECT mp.raw_article_id
                    FROM media_provenance mp
                    JOIN raw_articles ra ON ra.id = mp.raw_article_id
                    JOIN raw_urls ru ON ru.id = ra.url_id
                    WHERE ru.organization_id = $2
                      AND ru.project_id = $3
                      AND ru.investigation_id = $4
                      AND (1 - (mp.clip_embedding <=> $1::vector)) > 0.94
                    LIMIT 1;
                `, [
                    JSON.stringify(embedding),
                    req.projectContext.organizationId,
                    req.projectContext.projectId,
                    investigationId,
                ]);

                if (matchRes.rows.length === 0) {
                     return res.json({
                        intent: 'debunk',
                        matchFound: false,
                        syntheticProbability: null,
                        classifierScores,
                        classifierStatus,
                        message: `Novel media detected. No semantic fact nodes found in our context engine.`
                    });
                }

                const articleId = matchRes.rows[0].raw_article_id;

                // Pull the Extracted Claims that were derived from the article where this image was found
                const claimsRes = await client.query(`
                    SELECT ec.id, ec.subject, ec.predicate, ec.object_entity, ec.quote_context,
                           ec.epistemic_score, ec.status
                    FROM extracted_claims ec
                    JOIN raw_articles ra ON ra.id = ec.article_id
                    JOIN raw_urls ru ON ru.id = ra.url_id
                    WHERE ec.article_id = $1
                      AND ru.organization_id = $2
                      AND ru.project_id = $3
                      AND ru.investigation_id = $4;
                `, [
                    articleId,
                    req.projectContext.organizationId,
                    req.projectContext.projectId,
                    investigationId,
                ]);

                return res.json({
                    intent: 'debunk',
                    matchFound: true,
                    syntheticProbability: null,
                    classifierScores,
                    classifierStatus,
                    claims: claimsRes.rows
                });

            } finally {
                client.release();
            }
        }

        return res.status(400).json({ error: 'Invalid intent selection' });

    } catch (err) {
        console.error('[Media API Error]', err.message);
        res.status(500).json({ error: 'Processing failed: ' + err.message });
    }
});

module.exports = router;
