/**
 * Living Truth Graph — Core API Routes
 *
 * All graph queries flow through Neo4j.
 * Human Review resolution also writes back to PostgreSQL.
 */

const { Router } = require('express');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const { authenticateAdmin } = require('./auth');
const { requireProjectAccess } = require('../middleware/projectAccess');
const router = Router();
router.use(authenticateAdmin, (req, res, next) => {
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    return requireProjectAccess({ requireProject: true, write })(req, res, async () => {
        const requestedId = req.get('x-investigation-id');
        if (requestedId === undefined) return next();
        if (!/^[1-9]\d*$/.test(String(requestedId)) || !Number.isSafeInteger(Number(requestedId))) {
            return res.status(400).json({ error: 'X-Investigation-Id must be a positive integer' });
        }

        try {
            const result = await pgPool(req).query(
                `SELECT id
                 FROM investigations
                 WHERE id = $1 AND project_id = $2 AND organization_id = $3
                   AND status <> 'QUARANTINED'`,
                [
                    Number(requestedId),
                    req.projectContext.projectId,
                    req.projectContext.organizationId,
                ]
            );
            if (!result.rows.length) {
                return res.status(404).json({ error: 'Investigation not found in the selected project' });
            }
            req.investigationContext = { investigationId: Number(requestedId) };
            return next();
        } catch (error) {
            console.error('[Project Graph] Investigation lookup failed:', error);
            return res.status(503).json({ error: 'Investigation authorization service unavailable' });
        }
    });
});

// ─── Rate Limiters ───────────────────────────────────────────────────────────
const searchLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    max: 10, // 10 requests per minute
    message: { error: 'Too many search requests. Please try again in 1 minute.' },
    standardHeaders: true,
    legacyHeaders: false,
});


// ─── Helpers ─────────────────────────────────────────────────────────────────

function neo4j(req) { return req.app.locals.neo4j; }
function pgPool(req) { return req.app.locals.pgPool; }

function isSystemAdmin(req) {
    return req.user?.role === 'admin';
}

function requireSystemAdmin(req, res) {
    if (isSystemAdmin(req)) return true;
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return false;
}

function requireInvestigationScope(req, res) {
    if (isSystemAdmin(req) || req.investigationContext?.investigationId) return true;
    res.status(400).json({ error: 'Select an investigation before exploring case evidence' });
    return false;
}

const HUMAN_REVIEW_CATEGORIES = new Set([
    'ALL', 'EVIDENCE', 'ENTITY', 'CONFLICT', 'ERROR', 'OTHER',
]);

const HUMAN_REVIEW_CATEGORY_SQL = `CASE
    WHEN NULLIF(BTRIM(ec.ai_metadata->>'red_team_error'), '') IS NOT NULL THEN 'ERROR'
    WHEN ec.lifecycle = 'DISPUTED' OR cp.neo4j_stance = 'CONTRADICTS' THEN 'CONFLICT'
    WHEN ec.ai_metadata->>'human_review_reason' ILIKE 'Named entity type requires human review%' THEN 'ENTITY'
    WHEN NULLIF(BTRIM(ec.ai_metadata->>'human_review_reason'), '') IS NULL THEN 'EVIDENCE'
    ELSE 'OTHER'
END`;

const PROJECT_SOURCE_SCOPE = `(
    ru.project_id = $1
    AND ru.organization_id = $2
    AND ru.status <> 'QUARANTINED'
    AND ra.status <> 'QUARANTINED'
)`;

const PROJECT_GRAPH_CLAIMS = `
    SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
           ec.temporal_anchor, ec.spatial_anchor, ec.epistemic_score,
           ec.extraction_confidence, ec.status, ec.lifecycle,
           ec.claim_statement, ec.model_version, ec.prompt_version,
           ec.created_at, ec.quote_context, ec.ai_metadata,
           cp.neo4j_stance, cp.neo4j_matched_claim_id, cp.neo4j_similarity,
           cp.stance_method, cp.stance_model_version, cp.stance_prompt_version,
           cp.stance_assessed_at, cp.internet_original_url,
           cp.internet_original_source, cp.internet_original_date,
           ra.title AS article_title, ra.author, ra.publish_date,
           ra.scraped_at AS captured_at, ra.content_sha256,
           ra.snapshot_path, ru.url AS source_url, ru.archive_url,
           ru.ingested_at, s.name AS source_name, s.epistemic_trust_score
    FROM extracted_claims ec
    JOIN raw_articles ra ON ra.id = ec.article_id
    JOIN raw_urls ru ON ru.id = ra.url_id
    JOIN sources s ON s.id = ru.source_id
    LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
`;

function projectScopeParams(req) {
    return [req.projectContext.projectId, req.projectContext.organizationId];
}

function toProjectGraphClaim(row) {
    return {
        id: String(row.id),
        subject: row.subject,
        predicate: row.predicate,
        object: row.object_entity,
        temporal: row.temporal_anchor,
        spatial: row.spatial_anchor,
        epistemic_score: row.epistemic_score,
        extraction_confidence: row.extraction_confidence,
        lifecycle: row.lifecycle,
        is_current: !['SUPERSEDED', 'STALE', 'RETRACTED', 'REJECTED'].includes(row.lifecycle),
        quote_context: row.quote_context || '',
        article_title: row.article_title || '',
        source_url: row.source_url || '',
        source_name: row.source_name || '',
        publish_date: row.publish_date || null,
        author: row.author || null,
        captured_at: row.captured_at || null,
        ingested_at: row.ingested_at || null,
        content_sha256: row.content_sha256 || null,
        snapshot_path: row.snapshot_path || null,
        neo4j_stance: row.neo4j_stance || null,
        neo4j_matched_claim_id: row.neo4j_matched_claim_id || null,
        neo4j_similarity: row.neo4j_similarity ?? null,
    };
}

async function queryProjectClaims(req, extraSql = '', extraParams = [], limit = 200) {
    const investigationId = req.investigationContext?.investigationId;
    const investigationSql = investigationId
        ? `AND ru.investigation_id = $${3 + extraParams.length}`
        : '';
    const limitParameter = 3 + extraParams.length + (investigationId ? 1 : 0);
    const result = await pgPool(req).query(
        `${PROJECT_GRAPH_CLAIMS}
         WHERE ec.status = 'GRAPH_COMMITTED'
           AND ${PROJECT_SOURCE_SCOPE}
           ${extraSql}
           ${investigationSql}
         ORDER BY ec.epistemic_score DESC NULLS LAST, ec.id
         LIMIT $${limitParameter}`,
        [
            ...projectScopeParams(req),
            ...extraParams,
            ...(investigationId ? [investigationId] : []),
            limit,
        ]
    );
    return result.rows;
}

function buildProjectNeighborhood(name, rows, visibleMentionCounts = new Map()) {
    const nodes = new Map();
    const edges = [];
    const mentionCounts = new Map();
    const claims = rows.map(toProjectGraphClaim);
    const visibleClaimIds = new Set(claims.map(claim => claim.id));
    const resolvedName = claims.find(claim => claim.subject.toLowerCase() === name.toLowerCase())?.subject
        || claims.find(claim => claim.object.toLowerCase() === name.toLowerCase())?.object
        || name;

    for (const claim of claims) {
        mentionCounts.set(claim.subject, (mentionCounts.get(claim.subject) || 0) + 1);
        mentionCounts.set(claim.object, (mentionCounts.get(claim.object) || 0) + 1);
        nodes.set(`e:${claim.subject}`, {
            id: `e:${claim.subject}`, type: 'Entity', role: claim.subject === resolvedName ? 'focal' : 'linked',
            label: claim.subject, mention_count: 0,
        });
        nodes.set(`e:${claim.object}`, {
            id: `e:${claim.object}`, type: 'Entity', role: claim.object === resolvedName ? 'focal' : 'linked',
            label: claim.object, mention_count: 0,
        });
        nodes.set(`c:${claim.id}`, {
            id: `c:${claim.id}`, type: 'Claim', label: claim.predicate || '',
            subject: claim.subject, predicate: claim.predicate, object: claim.object,
            temporal: claim.temporal || '', spatial: claim.spatial || '',
            score: claim.epistemic_score ?? null, lifecycle: claim.lifecycle || 'ACTIVE',
            is_current: claim.is_current, quote_context: claim.quote_context,
            article_title: claim.article_title, source_url: claim.source_url,
            source_name: claim.source_name, publish_date: claim.publish_date || '',
        });
        edges.push(
            { id: `hs-${claim.id}`, source: `e:${claim.subject}`, target: `c:${claim.id}`, type: 'HAS_SUBJECT', label: '' },
            { id: `ho-${claim.id}`, source: `c:${claim.id}`, target: `e:${claim.object}`, type: 'HAS_OBJECT', label: '' }
        );
        if (claim.quote_context) {
            const evidenceId = `ev:${claim.id}`;
            nodes.set(evidenceId, {
                id: evidenceId, type: 'Evidence', label: 'Evidence',
                raw_text: claim.quote_context, article_title: claim.article_title,
                published_by: claim.source_name, epistemic_conf: claim.extraction_confidence || 0,
            });
            edges.push({ id: `sb-${claim.id}`, source: `c:${claim.id}`, target: evidenceId, type: 'SUPPORTED_BY', label: '' });
        }
    }

    for (const claim of claims) {
        const matchedId = String(claim.neo4j_matched_claim_id || '');
        if (!matchedId || !visibleClaimIds.has(matchedId)) continue;
        const relation = {
            CORROBORATES: 'CORROBORATED_BY',
            CONTRADICTS: 'CONTRADICTS',
            EVOLVES: 'EVOLVES',
            DUPLICATE: 'DUPLICATE_OF',
            SUPPORTS: 'SUPPORTS',
            ENRICHES: 'ENRICHES',
            DEBUNKS: 'DEBUNKS',
        }[claim.neo4j_stance];
        if (relation) {
            edges.push({
                id: `st-${claim.id}-${matchedId}`,
                source: `c:${claim.id}`, target: `c:${matchedId}`,
                type: relation, similarity: claim.neo4j_similarity || 0,
                label: relation.toLowerCase().replace(/_/g, ' '),
            });
        }
    }

    for (const [entity, count] of mentionCounts) {
        const node = nodes.get(`e:${entity}`);
        if (node) node.mention_count = visibleMentionCounts.get(entity) ?? count;
    }
    const focal = nodes.get(`e:${resolvedName}`);
    if (focal) focal.role = 'focal';
    return { focal: resolvedName, nodes: Array.from(nodes.values()), edges };
}

async function getProjectClaimDetail(req, claimId) {
    const investigationId = req.investigationContext?.investigationId ?? null;
    const result = await pgPool(req).query(
        `${PROJECT_GRAPH_CLAIMS}
         WHERE ec.id::text = $4
           AND ec.status = 'GRAPH_COMMITTED'
           AND ${PROJECT_SOURCE_SCOPE}
           AND ($3::integer IS NULL OR ru.investigation_id = $3)`,
        [...projectScopeParams(req), investigationId, String(claimId)]
    );
    const row = result.rows[0];
    if (!row) return null;
    const auditResult = await pgPool(req).query(
        `SELECT
           CASE WHEN EXISTS (
               SELECT 1
               FROM extracted_claims matched
               JOIN raw_articles matched_ra ON matched_ra.id = matched.article_id
               JOIN raw_urls matched_ru ON matched_ru.id = matched_ra.url_id
               WHERE matched.id::text = cp.neo4j_matched_claim_id
                 AND matched.status = 'GRAPH_COMMITTED'
                 AND matched_ru.project_id = $1
                 AND matched_ru.organization_id = $2
                 AND matched_ru.status <> 'QUARANTINED'
                 AND matched_ra.status <> 'QUARANTINED'
                 AND ($3::integer IS NULL OR matched_ru.investigation_id = $3)
           ) THEN cp.neo4j_matched_claim_id ELSE NULL END AS matched_claim_id,
           (
               SELECT jsonb_build_object(
                   'text', matched.quote_context,
                   'url', matched_ru.url,
                   'publisher', matched_s.name,
                   'title', matched_ra.title,
                   'author', matched_ra.author,
                   'publicationDate', matched_ra.publish_date,
                   'documentSha256', matched_ra.content_sha256,
                   'snapshotPath', matched_ra.snapshot_path,
                   'exactMatch', CASE
                       WHEN matched.quote_context IS NULL OR matched_ra.raw_text IS NULL
                           THEN FALSE
                       ELSE POSITION(matched.quote_context IN matched_ra.raw_text) > 0
                   END
               )
               FROM extracted_claims matched
               JOIN raw_articles matched_ra ON matched_ra.id = matched.article_id
               JOIN raw_urls matched_ru ON matched_ru.id = matched_ra.url_id
               JOIN sources matched_s ON matched_s.id = matched_ru.source_id
               WHERE matched.id::text = cp.neo4j_matched_claim_id
                 AND matched.status = 'GRAPH_COMMITTED'
                 AND matched_ru.project_id = $1
                 AND matched_ru.organization_id = $2
                 AND matched_ru.status <> 'QUARANTINED'
                 AND matched_ra.status <> 'QUARANTINED'
                 AND ($3::integer IS NULL OR matched_ru.investigation_id = $3)
               LIMIT 1
           ) AS matched_passage,
            CASE
                WHEN ec.quote_context IS NULL OR ec.quote_context = '' OR ra.raw_text IS NULL
                    THEN FALSE
                ELSE POSITION(ec.quote_context IN ra.raw_text) > 0
            END AS passage_is_exact,
            NULLIF(POSITION(ec.quote_context IN ra.raw_text), 0) - 1 AS passage_start,
            COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'passage', cc.quote_context,
                    'url', COALESCE(cc.evidence_url, corroboration_ru.url),
                    'publisher', COALESCE(cc.evidence_source, corroboration_s.name),
                    'documentTitle', corroboration_ra.title,
                    'author', corroboration_ra.author,
                    'publicationDate', corroboration_ra.publish_date,
                    'capturedAt', corroboration_ra.scraped_at,
                    'documentSha256', corroboration_ra.content_sha256,
                    'snapshotPath', corroboration_ra.snapshot_path,
                    'exactMatch', CASE
                        WHEN cc.quote_context IS NULL OR corroboration_ra.raw_text IS NULL
                            THEN FALSE
                        ELSE POSITION(cc.quote_context IN corroboration_ra.raw_text) > 0
                    END
                ) ORDER BY cc.discovered_at)
                FROM claim_corroborations cc
                LEFT JOIN raw_articles corroboration_ra ON corroboration_ra.id = cc.raw_article_id
                LEFT JOIN raw_urls corroboration_ru ON corroboration_ru.id = corroboration_ra.url_id
                LEFT JOIN sources corroboration_s
                    ON corroboration_s.id = COALESCE(cc.source_id, corroboration_ru.source_id)
                WHERE cc.claim_id = ec.id
                  AND corroboration_ru.project_id = $1
                  AND corroboration_ru.organization_id = $2
                  AND corroboration_ru.status <> 'QUARANTINED'
                  AND corroboration_ra.status <> 'QUARANTINED'
                  AND ($3::integer IS NULL OR corroboration_ru.investigation_id = $3)
            ), '[]'::jsonb) AS related_passages,
            COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'id', review.id,
                    'reviewerId', review.reviewer_id,
                    'reviewerEmail', review.reviewer_email,
                    'decision', review.decision,
                    'note', review.note,
                    'before', review.claim_before,
                    'after', review.claim_after,
                    'createdAt', review.created_at
                ) ORDER BY review.created_at, review.id)
                FROM claim_review_events review
                WHERE review.claim_id = ec.id
            ), '[]'::jsonb) AS human_reviews,
            COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                    'stage', assessment.assessment_stage,
                    'stance', assessment.stance,
                    'matchedClaimId', CASE WHEN EXISTS (
                        SELECT 1
                        FROM extracted_claims matched
                        JOIN raw_articles matched_ra ON matched_ra.id = matched.article_id
                        JOIN raw_urls matched_ru ON matched_ru.id = matched_ra.url_id
                        WHERE matched.id::text = assessment.matched_claim_id
                          AND matched.status = 'GRAPH_COMMITTED'
                          AND matched_ru.project_id = $1
                          AND matched_ru.organization_id = $2
                          AND matched_ru.status <> 'QUARANTINED'
                          AND matched_ra.status <> 'QUARANTINED'
                          AND ($3::integer IS NULL OR matched_ru.investigation_id = $3)
                    ) THEN assessment.matched_claim_id ELSE NULL END,
                    'similarity', assessment.similarity,
                    'method', assessment.assessment_method,
                    'modelVersion', assessment.model_version,
                    'promptVersion', assessment.prompt_version,
                    'assessedAt', assessment.assessed_at
                ) ORDER BY assessment.assessed_at, assessment.id)
                FROM claim_assessment_events assessment
                WHERE assessment.claim_id = ec.id
            ), '[]'::jsonb) AS assessment_history
         FROM extracted_claims ec
         JOIN raw_articles ra ON ra.id = ec.article_id
         JOIN raw_urls ru ON ru.id = ra.url_id
         LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
         WHERE ec.id::text = $4
           AND ec.status = 'GRAPH_COMMITTED'
           AND ${PROJECT_SOURCE_SCOPE}
           AND ($3::integer IS NULL OR ru.investigation_id = $3)`,
        [...projectScopeParams(req), investigationId, String(claimId)]
    );
    const auditFields = auditResult.rows[0];
    const claim = toProjectGraphClaim(row);
    claim.neo4j_matched_claim_id = auditFields?.matched_claim_id || null;
    const metadata = row.ai_metadata || {};
    const quote = row.quote_context || '';
    const sourcePassageIsExact = Boolean(auditFields?.passage_is_exact || metadata.source_passage_verbatim === true);
    const passageStart = metadata.source_passage_start ?? auditFields?.passage_start ?? null;
    return {
        claim,
        subject: { name: row.subject },
        object: { name: row.object_entity },
        evidence: quote ? [{
            raw_text: quote, article_title: row.article_title,
            published_by: row.source_name, epistemic_conf: row.extraction_confidence,
        }] : [],
        evidences: quote ? [{
            raw_text: quote, article_title: row.article_title,
            published_by: row.source_name, epistemic_conf: row.extraction_confidence,
        }] : [],
        original_source: row.source_name || null,
        published_by: row.source_name || null,
        source_trust: row.epistemic_trust_score,
        article_title: row.article_title,
        supersedes: null,
        superseded_by: null,
        confirmed_by: [],
        audit: {
            sourceDocument: {
                url: row.source_url,
                originalUrl: row.internet_original_url,
                originalSource: row.internet_original_source,
                originalDate: row.internet_original_date,
                title: row.article_title,
                publisher: row.source_name,
                author: row.author,
                publicationDate: row.publish_date,
                capturedAt: row.captured_at,
                ingestedAt: row.ingested_at,
                archivedUrl: row.archive_url,
                sha256: row.content_sha256,
                snapshotPath: row.snapshot_path,
            },
            sourcePassage: {
                text: quote,
                exactMatch: sourcePassageIsExact,
                origin: metadata.source_passage_origin || (
                    sourcePassageIsExact ? 'LEGACY_SOURCE_TEXT_MATCH' : 'LEGACY_UNVERIFIED'
                ),
                start: passageStart,
                end: metadata.source_passage_end ?? (
                    passageStart === null ? null : passageStart + quote.length
                ),
            },
            relatedPassages: auditFields?.related_passages || [],
            assessmentHistory: auditFields?.assessment_history || [],
            extraction: {
                statement: row.claim_statement,
                subject: row.subject,
                predicate: row.predicate,
                object: row.object_entity,
                temporalAnchor: row.temporal_anchor,
                spatialAnchor: row.spatial_anchor,
                extractedAt: row.created_at,
                modelVersion: row.model_version,
                promptVersion: row.prompt_version,
                confidence: row.extraction_confidence,
                passageMatchOrigin: metadata.source_passage_origin || (
                    sourcePassageIsExact ? 'LEGACY_SOURCE_TEXT_MATCH' : 'LEGACY_UNVERIFIED'
                ),
            },
            automatedAssessment: row.neo4j_stance ? {
                stance: row.neo4j_stance,
                matchedClaimId: auditFields?.matched_claim_id || null,
                similarity: row.neo4j_similarity,
                method: row.stance_method || 'MODEL_INFERRED_LEGACY_METHOD_UNKNOWN',
                modelVersion: row.stance_model_version,
                promptVersion: row.stance_prompt_version,
                assessedAt: row.stance_assessed_at,
                matchedPassage: auditFields?.matched_passage || null,
                isSourceVerification: false,
            } : null,
            humanReview: {
                currentStatus: row.status,
                currentLifecycle: row.lifecycle,
                events: auditFields?.human_reviews || [],
            },
        },
    };
}

function toPlain(obj) {
    // Convert neo4j integer types to JS numbers
    if (obj === null || obj === undefined) return obj;
    if (typeof obj.toNumber === 'function') return obj.toNumber();
    if (typeof obj === 'object' && !Array.isArray(obj)) {
        return Object.fromEntries(
            Object.entries(obj).map(([k, v]) => [k, toPlain(v)])
        );
    }
    if (Array.isArray(obj)) return obj.map(toPlain);
    return obj;
}

async function getSystemSettings(pool) {
    const client = await pool.connect();
    try {
        const { rows } = await client.query('SELECT key, value FROM system_settings');
        return rows.reduce((acc, row) => {
            acc[row.key] = row.value;
            return acc;
        }, {});
    } catch(e) {
        return {};
    } finally {
        client.release();
    }
}

// ─── GET /api/search?q=...&type=claim|entity ─────────────────────────────────
router.get('/search', searchLimiter, async (req, res) => {
    const { q, type = 'all' } = req.query;
    if (!q) return res.status(400).json({ error: 'q parameter required' });
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;

    if (!isSystemAdmin(req)) {
        try {
            const results = {};
            const queryText = `%${String(q)}%`;
            if (type === 'all' || type === 'entity') {
                const entities = await pgPool(req).query(
                    `SELECT name, COUNT(*) AS mentions
                     FROM (
                         SELECT ec.subject AS name
                         FROM extracted_claims ec
                         JOIN raw_articles ra ON ra.id = ec.article_id
                         JOIN raw_urls ru ON ru.id = ra.url_id
                         WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                           AND ru.investigation_id = $4
                         UNION ALL
                         SELECT ec.object_entity AS name
                         FROM extracted_claims ec
                         JOIN raw_articles ra ON ra.id = ec.article_id
                         JOIN raw_urls ru ON ru.id = ra.url_id
                         WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                           AND ru.investigation_id = $4
                     ) names
                     WHERE name ILIKE $3
                     GROUP BY name
                     ORDER BY COUNT(*) DESC, name
                     LIMIT 10`,
                    [...projectScopeParams(req), queryText, req.investigationContext.investigationId]
                );
                results.entities = entities.rows;
            }
            if (type === 'all' || type === 'claim') {
                const claims = await queryProjectClaims(
                    req,
                    `AND (ec.subject ILIKE $3 OR ec.object_entity ILIKE $3 OR ec.claim_statement ILIKE $3)`,
                    [queryText],
                    20
                );
                results.claims = claims.map(row => ({
                    id: String(row.id),
                    subject: row.subject,
                    predicate: row.predicate,
                    object: row.object_entity,
                    score: row.epistemic_score,
                    is_current: !['SUPERSEDED', 'STALE', 'RETRACTED', 'REJECTED'].includes(row.lifecycle),
                    lifecycle: row.lifecycle,
                }));
            }
            return res.json(results);
        } catch (error) {
            console.error('[project graph search]', error);
            return res.status(500).json({ error: 'Failed to search project graph' });
        }
    }

    const session = neo4j(req).session();
    try {
        const results = {};

        if (type === 'all' || type === 'entity') {
            const er = await session.run(`
        MATCH (e:Entity)
        WHERE toLower(e.name) CONTAINS toLower($q)
        RETURN e.name AS name, e.mention_count AS mentions
        ORDER BY e.mention_count DESC LIMIT 10
      `, { q });
            results.entities = er.records.map(r => toPlain(r.toObject()));
        }

        if (type === 'all' || type === 'claim') {
            const cr = await session.run(`
        MATCH (c:Claim)
        WHERE toLower(c.subject) CONTAINS toLower($q)
           OR toLower(c.object)  CONTAINS toLower($q)
        RETURN c.id AS id, c.subject AS subject, c.predicate AS predicate,
               c.object AS object, c.epistemic_score AS score,
               c.is_current AS is_current, c.lifecycle AS lifecycle
        ORDER BY c.epistemic_score DESC LIMIT 20
      `, { q });
            results.claims = cr.records.map(r => toPlain(r.toObject()));
        }

        // Check if an entity search was performed and yielded results
        const isEntitySearch = (type === 'all' || type === 'entity');
        if (results.entities && results.entities.length > 0 && isEntitySearch) {
            // Track popularity to prioritize LLM article generation
            try {
                // Use a new session for this update to avoid interfering with the read session
                const updateSession = neo4j(req).session();
                await updateSession.run(`
                    MATCH (e:Entity {name: $name})
                    SET e.search_count = coalesce(e.search_count, 0) + 1
                    // Don't auto-regen an article just because it was searched,
                    // but if it's already missing/stale, it will naturally float to the top
                    // of the article_worker's priority queue due to high search_count.
                `, { name: results.entities[0].name });
                await updateSession.close();
            } catch(e) { /* ignore tracking errors */ }
        }

        res.json(results);
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── Get Entity Article (Living Wikipedia) ──────────────────────────────────
router.get('/entity/:name/article', async (req, res) => {
    if (!requireSystemAdmin(req, res)) return;
    const session = neo4j(req).session(); // Use neo4j(req) consistent with other routes
    try {
        const result = await session.run(`
            MATCH (e:Entity) WHERE toLower(e.name) = toLower($name)
            RETURN e.article AS article,
                   e.article_references AS refs,
                   e.article_generated_at AS generated_at,
                   e.article_stale AS stale,
                   e.article_claim_count AS claim_count
        `, { name: req.params.name });

        if (result.records.length === 0) {
            return res.status(404).json({ error: 'Entity not found in graph' });
        }

        const record = result.records[0];
        const article = record.get('article');

        if (!article) {
            return res.status(202).json({
                status: 'generating',
                message: 'This entity is in the queue for article generation. Check back soon.'
            });
        }

        let references = [];
        try {
            references = JSON.parse(record.get('refs') || '[]');
        } catch(e) { console.error('Error parsing article references', e); }

        res.json({
            status: 'ready',
            article: article,
            references: references,
            metadata: {
                generated_at: record.get('generated_at'),
                stale: record.get('stale'),
                claim_count_at_generation: record.get('claim_count')
            }
        });
    } catch (error) {
        console.error('Error fetching article:', error);
        res.status(500).json({ error: 'Failed to fetch article' });
    } finally {
        await session.close();
    }
});

// ─── Groq Key Rotation Pool ───────────────────────────────────────────────────
const _groqKeys = () => {
    const keys = [];
    if (process.env.GROQ_API_KEY && process.env.GROQ_API_KEY.trim()) {
        keys.push(process.env.GROQ_API_KEY.trim());
    }
    for (const [key, val] of Object.entries(process.env)) {
        if (key.startsWith('GROQ_API_KEY_') && val && val.trim() !== '') {
            keys.push(val.trim());
        }
    }
    return [...new Set(keys)];
};

let _groqKeyIdx = 0;
function getNextGroqKey() {
    const keys = _groqKeys();
    if (!keys.length) throw new Error('No GROQ_API_KEY configured.');
    const key = keys[_groqKeyIdx % keys.length];
    _groqKeyIdx++;
    return key;
}

// ─── POST /api/chat (Supreme AI Agent — ReAct Loop) ──────────────────────────
router.post('/chat', async (req, res) => {
    if (!requireSystemAdmin(req, res)) return;
    const { messages, context } = req.body;
    // context = { current_entity: string, viewport_entities: string[] }
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
        return res.status(400).json({ error: 'messages array required' });
    }

    const session = neo4j(req).session();
    try {
        // ── 1. Tool Definitions ────────────────────────────────────────────────
        const tools = [
            {
                type: "function",
                function: {
                    name: "search_graph",
                    description: "Full-text keyword search across all claims in Truth. Use simple 2-5 keywords. Always try this first.",
                    parameters: {
                        type: "object",
                        properties: {
                            keywords: { type: "string", description: "2-5 keywords, e.g. 'NASA Artemis lunar' or 'Elon Musk Tesla CEO'" }
                        },
                        required: ["keywords"]
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "read_entity_article",
                    description: "Read the synthesized Wikipedia-style narrative article for a named entity. Returns rich prose context. Best for 'who is X?' or 'what is X?' questions. Call after search_graph identifies the right entity name.",
                    parameters: {
                        type: "object",
                        properties: {
                            entity_name: { type: "string", description: "Entity name as it appears in the graph, e.g. 'NASA' or 'Elon Musk'" }
                        },
                        required: ["entity_name"]
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "explore_entity",
                    description: "Load all raw atomic claims connected to a named entity. Use for very specific or recent facts that may not appear in the article.",
                    parameters: {
                        type: "object",
                        properties: {
                            entity_name: { type: "string", description: "Exact entity name, e.g. 'NASA' or 'Artemis Program'" }
                        },
                        required: ["entity_name"]
                    }
                }
            },
            {
                type: "function",
                function: {
                    name: "yield_final_answer",
                    description: "Summarize what retrieved graph evidence supports and state important limits. ALWAYS call this last. Include UI actions to drive the graph interface.",
                    parameters: {
                        type: "object",
                        properties: {
                            answer: {
                                type: "string",
                                description: "Concise evidence-based answer in 2-4 sentences. Distinguish recorded claims from inference; do not call graph content verified or proven. If no data, say that no matching evidence is available in this graph context."
                            },
                            focal_entity: {
                                type: "string",
                                description: "The primary entity to highlight on the graph canvas."
                            },
                            context_entities: {
                                type: "array",
                                items: { type: "string" },
                                description: "Secondary related entity names to show as graph context."
                            },
                            actions: {
                                type: "array",
                                description: "Ordered list of UI actions to execute on the graph interface.",
                                items: {
                                    type: "object",
                                    properties: {
                                        type: {
                                            type: "string",
                                            enum: ["LOAD_ENTITY", "OPEN_INSPECTOR", "SET_TAB", "CLOSE_INSPECTOR"]
                                        },
                                        entity: { type: "string" },
                                        tab: { type: "string", enum: ["article", "facts", "timeline"] }
                                    },
                                    required: ["type"]
                                }
                            },
                            reference_ids: {
                                type: "array",
                                items: { type: "string" },
                                description: "UUIDs of claims or references that back this answer (from article refs or claim IDs)."
                            }
                        },
                        required: ["answer", "focal_entity", "actions"]
                    }
                }
            }
        ];

        // ── 2. Session Context String ──────────────────────────────────────────
        const ctxEntity = context?.current_entity || null;
        const ctxViewport = (context?.viewport_entities || []).slice(0, 8).join(', ');
        const contextBlock = ctxEntity
            ? `\nSESSION CONTEXT: The user currently has "${ctxEntity}" loaded on the graph canvas. Visible related entities: [${ctxViewport}]. For follow-up questions without an explicit subject, assume the subject is "${ctxEntity}".`
            : '';

        // ── 3. System Prompt ───────────────────────────────────────────────────
        const systemPrompt = `You are the Truth Workbench graph evidence navigator. Help analysts locate and inspect recorded claims and sources; the graph is not an independent verifier.
${contextBlock}

TOOL STRATEGY:
1. search_graph(keywords) — find the right entity name (2-5 broad keywords).
2. read_entity_article(entity_name) — get the synthesized narrative. PREFER this for "who/what is X?" questions.
3. explore_entity(entity_name) — get raw atomic facts for precise or time-specific queries.
4. yield_final_answer(...) — ALWAYS the last call.

FOLLOW-UP HANDLING: If the user's question has no explicit subject AND session context has a current_entity, run read_entity_article(current_entity) first — do NOT search_graph again for the same entity.

STRICT ANSWER RULES — violations are unacceptable:
- Answer ONLY the exact question asked. Nothing else.
- NEVER add "The graph also contains...", "Additionally...", "It is worth noting...", or any padding sentences.
- Lead with the core fact in the first sentence.
- Maximum 3 sentences. Be surgical.
- Cite inline when from article: "NASA launched Artemis [¹]". Superscript numbers only.
- If NO data is found after 2 tool loops, state that no matching evidence is available in this graph context. Then stop.
- NEVER hallucinate. Every sentence must come from a tool result.

ACTION RULES (always include in yield_final_answer):
- Entity found → LOAD_ENTITY, then OPEN_INSPECTOR.
- "who/what is X?" → SET_TAB: "article" after OPEN_INSPECTOR.
- Specific fact query → SET_TAB: "facts".
- "close" / "hide" → CLOSE_INSPECTOR only.
- Follow-up on same entity → LOAD_ENTITY (refresh) + OPEN_INSPECTOR.

META-QUESTIONS ("what can I ask?"): yield_final_answer immediately with 2 example questions. actions: [].`;

        // ── 4. Build LLM Message History ──────────────────────────────────────
        const cleanHistory = messages
            .filter(m => m && m.content)
            .map(m => {
                let text = m.content;
                if (typeof text !== 'string') text = JSON.stringify(text);
                const safeRole = (m.role === 'user' || m.role === 'assistant') ? m.role : 'user';
                return { role: safeRole, content: text };
            });

        let llmMessages = [
            { role: 'system', content: systemPrompt },
            ...cleanHistory
        ];

        let finalAnswer = null;
        let focalEntity = null;
        let contextEntities = [];
        let agentActions = [];
        let referenceIds = [];
        // We'll collect article refs during tool execution for later resolution
        const articleRefsMap = {}; // entity_name → refs array
        let loops = 0;
        const MAX_LOOPS = 6;

        // ── 5. ReAct Loop ─────────────────────────────────────────────────────
        while (loops < MAX_LOOPS && !finalAnswer) {
            loops++;

            let groqRes, data;
            try {
                const groqKey = getNextGroqKey();
                groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${groqKey}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        model: 'llama-3.3-70b-versatile',
                        messages: llmMessages,
                        tools: tools,
                        tool_choice: "auto",
                        parallel_tool_calls: false,
                        temperature: 0.1,
                        max_tokens: 1200
                    })
                });

                data = await groqRes.json();

                if (!groqRes.ok) {
                    // Intercept the notorious Llama-3 XML tool format error on Groq
                    if (data?.error?.code === 'tool_use_failed' && data?.error?.failed_generation) {
                        console.warn("[Agent] Intercepted Groq tool_use_failed XML bug. Parsing manually.");
                        const xmlMatch = data.error.failed_generation.match(/<function=(\w+)(.*?)>(?:<\/function>)?/s);
                        if (xmlMatch) {
                            data = {
                                choices: [{
                                    message: {
                                        role: "assistant",
                                        content: null,
                                        tool_calls: [{
                                            id: `call_recovered_${Date.now()}`,
                                            type: "function",
                                            function: { name: xmlMatch[1], arguments: xmlMatch[2] || "{}" }
                                        }]
                                    }
                                }]
                            };
                        } else {
                            throw new Error(`Groq API error: ${JSON.stringify(data.error)}`);
                        }
                    } else {
                        throw new Error(`Groq API error: ${JSON.stringify(data.error)}`);
                    }
                }
            } catch (err) {
                throw err;
            }

            const assistantMsg = data.choices[0].message;
            llmMessages.push(assistantMsg);

            if (!assistantMsg.tool_calls || assistantMsg.tool_calls.length === 0) {
                finalAnswer = assistantMsg.content || "I couldn't deduce an answer from the graph.";
                break;
            }

            for (const toolCall of assistantMsg.tool_calls) {
                const toolName = toolCall.function.name;
                let args;
                try {
                    args = JSON.parse(toolCall.function.arguments);
                } catch (e) {
                    llmMessages.push({ role: 'tool', tool_call_id: toolCall.id, name: toolName, content: 'Error: could not parse tool arguments. Please try again.' });
                    continue;
                }

                let toolResult = "";

                // ── Tool: search_graph ─────────────────────────────────
                if (toolName === 'search_graph') {
                    try {
                        const keywords = String(args.keywords || '').trim();
                        if (!keywords) {
                            toolResult = "Error: keywords cannot be empty.";
                        } else {
                            const ftResult = await session.executeRead(tx => tx.run(`
                                CALL db.index.fulltext.queryNodes('claim_fulltext', $query)
                                YIELD node AS c, score
                                RETURN c.subject AS subject, c.predicate AS predicate,
                                       c.object AS object, c.quote_context AS quote_context,
                                       c.article_title AS article_title, c.source_name AS source,
                                       c.epistemic_score AS epistemic_score, c.id AS id, score
                                ORDER BY score DESC LIMIT 10
                            `, { query: keywords }));

                            const records = ftResult.records.map(r => toPlain(r.toObject()));
                            if (records.length === 0) {
                                toolResult = `search_graph("${keywords}") returned 0 results. Try different or broader keywords.`;
                                console.log(`[Agent] search_graph("${keywords}") → 0 results`);
                            } else {
                                toolResult = JSON.stringify(records);
                                console.log(`[Agent] search_graph("${keywords}") → ${records.length} results`);
                            }
                        }
                    } catch (err) {
                        toolResult = `Error in search_graph: ${err.message}. Try different keywords.`;
                        console.error("[Agent] search_graph error:", err.message);
                    }

                // ── Tool: read_entity_article ──────────────────────────
                } else if (toolName === 'read_entity_article') {
                    try {
                        const entityName = String(args.entity_name || '').trim();
                        if (!entityName) {
                            toolResult = "Error: entity_name cannot be empty.";
                        } else {
                            const artResult = await session.executeRead(tx => tx.run(`
                                MATCH (e:Entity)
                                WHERE toLower(e.name) CONTAINS toLower($name)
                                RETURN e.name AS name,
                                       e.article AS article,
                                       e.article_references AS refs,
                                       e.article_generated_at AS generated_at
                                LIMIT 1
                            `, { name: entityName }));

                            if (artResult.records.length === 0) {
                                toolResult = `No entity matching "${entityName}" found in the graph. Try search_graph first to identify the correct entity name.`;
                            } else {
                                const rec = toPlain(artResult.records[0].toObject());
                                if (!rec.article) {
                                    toolResult = `Entity "${rec.name || entityName}" exists but its article is still being generated. Use explore_entity instead.`;
                                } else {
                                    // Store refs for later resolution
                                    try {
                                        const refs = JSON.parse(rec.refs || '[]');
                                        articleRefsMap[rec.name || entityName] = refs;
                                    } catch(e) { /* ignore parse errors */ }

                                    // Truncate article to 3500 chars to stay within context budget
                                    const articleText = rec.article.length > 3500
                                        ? rec.article.substring(0, 3500) + '... [truncated]'
                                        : rec.article;

                                    toolResult = JSON.stringify({
                                        entity: rec.name || entityName,
                                        generated_at: rec.generated_at,
                                        article: articleText
                                    });
                                    console.log(`[Agent] read_entity_article("${entityName}") → ${articleText.length} chars`);
                                }
                            }
                        }
                    } catch (err) {
                        toolResult = `Error in read_entity_article: ${err.message}.`;
                        console.error("[Agent] read_entity_article error:", err.message);
                    }

                // ── Tool: explore_entity ───────────────────────────────
                } else if (toolName === 'explore_entity') {
                    try {
                        const entityName = String(args.entity_name || '').trim();
                        if (!entityName) {
                            toolResult = "Error: entity_name cannot be empty.";
                        } else {
                            const exploredResult = await session.executeRead(tx => tx.run(`
                                MATCH (e:Entity)
                                WHERE toLower(e.name) CONTAINS toLower($name)
                                WITH e LIMIT 1
                                OPTIONAL MATCH (c:Claim)-[:HAS_SUBJECT]->(e)
                                RETURN e.name AS entity, c.predicate AS predicate,
                                       c.object AS object, c.quote_context AS quote_context,
                                       c.epistemic_score AS score, c.id AS id
                                LIMIT 20
                            `, { name: entityName }));

                            const records = exploredResult.records.map(r => toPlain(r.toObject()));
                            if (records.length === 0 || !records[0].entity) {
                                toolResult = `explore_entity("${entityName}") found no entity. Try search_graph with their name as keywords first.`;
                            } else {
                                toolResult = JSON.stringify(records);
                                console.log(`[Agent] explore_entity("${entityName}") → ${records.length} claims`);
                            }
                        }
                    } catch (err) {
                        toolResult = `Error in explore_entity: ${err.message}.`;
                        console.error("[Agent] explore_entity error:", err.message);
                    }

                // ── Tool: yield_final_answer ───────────────────────────
                } else if (toolName === 'yield_final_answer') {
                    finalAnswer = args.answer || "I couldn't find a clear answer in the graph.";
                    focalEntity = args.focal_entity || null;
                    contextEntities = Array.isArray(args.context_entities) ? args.context_entities : [];
                    agentActions = Array.isArray(args.actions) ? args.actions : [];
                    referenceIds = Array.isArray(args.reference_ids) ? args.reference_ids : [];
                    llmMessages.push({ role: 'tool', tool_call_id: toolCall.id, name: toolName, content: "Answer delivered." });
                    break;
                } else {
                    toolResult = `Unknown tool: ${toolName}.`;
                }

                if (toolName !== 'yield_final_answer') {
                    llmMessages.push({
                        role: 'tool',
                        tool_call_id: toolCall.id,
                        name: toolName,
                        content: toolResult
                    });
                }
            }
        }

        if (!finalAnswer) {
            finalAnswer = "I reached my reasoning limit and couldn't fully process the answer. Please try rephrasing.";
        }

        // ── 6. Resolve Reference IDs to Full Source Objects ────────────────────
        // Collect all refs from all articles fetched during this loop
        const allRefs = Object.values(articleRefsMap).flat();
        const resolvedRefs = referenceIds.length > 0
            ? allRefs.filter(r => referenceIds.includes(r.id))
            : allRefs.slice(0, 5); // If AI didn't specify ref IDs, return top 5 from article

        // ── 7. Build Default Actions if AI forgot ─────────────────────────────
        if (agentActions.length === 0 && focalEntity) {
            agentActions = [
                { type: 'LOAD_ENTITY', entity: focalEntity },
                { type: 'OPEN_INSPECTOR', entity: focalEntity, tab: 'article' }
            ];
        }

        res.json({
            answer: finalAnswer,
            focal_entity: focalEntity,
            context_entities: contextEntities,
            actions: agentActions,
            references: resolvedRefs
        });

    } catch (e) {
        console.error("[/api/chat] Error:", e.message);
        res.status(500).json({ error: e.message });
    } finally {
        await session.close();
    }
});

// ─── GET /api/entity/:name ────────────────────────────────────────────────────



// ─── GET /api/entity/:name ────────────────────────────────────────────────────
router.get('/entity/:name', async (req, res) => {
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;
    if (!isSystemAdmin(req)) {
        try {
            const name = req.params.name;
            const rows = await queryProjectClaims(
                req,
                `AND (LOWER(ec.subject) = LOWER($3) OR LOWER(ec.object_entity) = LOWER($3))`,
                [name],
                200
            );
            if (!rows.length) return res.status(404).json({ error: 'Entity not found' });
            const mentionCount = await pgPool(req).query(
                `SELECT COUNT(DISTINCT ec.id) AS mentions
                 FROM extracted_claims ec
                 JOIN raw_articles ra ON ra.id = ec.article_id
                 JOIN raw_urls ru ON ru.id = ra.url_id
                 WHERE ec.status = 'GRAPH_COMMITTED'
                   AND ${PROJECT_SOURCE_SCOPE}
                   AND ru.investigation_id = $4
                   AND (LOWER(ec.subject) = LOWER($3) OR LOWER(ec.object_entity) = LOWER($3))`,
                [
                    ...projectScopeParams(req),
                    name,
                    req.investigationContext.investigationId,
                ]
            );
            const claims = rows.map(toProjectGraphClaim);
            const resolvedName = rows.find(row => row.subject.toLowerCase() === name.toLowerCase())?.subject
                || rows.find(row => row.object_entity.toLowerCase() === name.toLowerCase())?.object_entity
                || name;
            return res.json({
                entity: resolvedName,
                mentions: Number(mentionCount.rows[0].mentions),
                claims: claims.map(claim => ({
                    id: claim.id,
                    subject: claim.subject,
                    predicate: claim.predicate,
                    object: claim.object,
                    temporal: claim.temporal,
                    lifecycle: claim.lifecycle,
                    is_current: claim.is_current,
                    valid_from: null,
                    valid_until: null,
                    quote_context: claim.quote_context,
                    article_title: claim.article_title,
                    source_url: claim.source_url,
                    source_name: claim.source_name,
                    publish_date: claim.publish_date,
                })),
            });
        } catch (error) {
            console.error('[project graph entity]', error);
            return res.status(500).json({ error: 'Failed to fetch project graph entity' });
        }
    }

    const session = neo4j(req).session();
    try {
        const r = await session.run(`
      MATCH (e:Entity {name: $name})
      OPTIONAL MATCH (c:Claim)-[:HAS_SUBJECT|HAS_OBJECT]->(e)
      RETURN e.name AS entity, e.mention_count AS mentions,
             collect({
               id:              c.id,
               subject:         c.subject,
               predicate:       c.predicate,
               object:          c.object,
               temporal:        c.temporal,
               lifecycle:       c.lifecycle,
               is_current:      c.is_current,
               valid_from:      toString(c.valid_from),
               valid_until:     toString(c.valid_until),
               quote_context:   c.quote_context,
               article_title:   c.article_title,
               source_url:      c.source_url,
               source_name:     c.source_name,
               publish_date:    c.publish_date
             }) AS claims
    `, { name: req.params.name });

        if (!r.records.length)
            return res.status(404).json({ error: 'Entity not found' });

        res.json(toPlain(r.records[0].toObject()));
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── GET /api/claim/:id ───────────────────────────────────────────────────────
router.get('/claim/:id', async (req, res) => {
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;
    if (!isSystemAdmin(req)) {
        if (!/^[1-9]\d*$/.test(req.params.id)) {
            return res.status(400).json({ error: 'Invalid claim id' });
        }
        try {
            const detail = await getProjectClaimDetail(req, req.params.id);
            if (!detail) return res.status(404).json({ error: 'Claim not found' });
            return res.json(detail);
        } catch (error) {
            console.error('[project graph claim]', error);
            return res.status(500).json({ error: 'Failed to fetch project claim' });
        }
    }

    const session = neo4j(req).session();
    try {
        const r = await session.run(`
      MATCH (c:Claim {id: $id})
      OPTIONAL MATCH (c)-[:HAS_SUBJECT]->(subj:Entity)
      OPTIONAL MATCH (c)-[:HAS_OBJECT]->(obj:Entity)
      OPTIONAL MATCH (c)-[:SUPPORTED_BY]->(ev:Evidence)
      OPTIONAL MATCH (c)-[:FIRST_REPORTED_BY]->(orig:Source)
      OPTIONAL MATCH (c)-[:EXTRACTED_FROM]->(a:Article)-[:PUBLISHED_BY]->(src:Source)
      OPTIONAL MATCH (c)-[:SUPERSEDES]->(old:Claim)
      OPTIONAL MATCH (newer:Claim)-[:SUPERSEDES]->(c)
      OPTIONAL MATCH (c)-[:CONFIRMED_BY]->(conf:Source)
      RETURN c {
        .*,
        valid_from:  toString(c.valid_from),
        valid_until: toString(c.valid_until)
      } AS claim,
      head(collect(DISTINCT subj {.*})) AS subject,
      head(collect(DISTINCT obj {.*}))  AS object,
      collect(DISTINCT ev {.*})        AS evidence,
      orig.name                        AS original_source,
      src.name                         AS published_by,
      src.epistemic_trust              AS source_trust,
      a.title                          AS article_title,
      old  { .id, .subject, .predicate, .object, .valid_from, .valid_until } AS supersedes,
      newer { .id, .subject, .predicate, .object, .valid_from }              AS superseded_by,
      collect(DISTINCT conf.name)      AS confirmed_by
    `, { id: req.params.id });

        if (!r.records.length)
            return res.status(404).json({ error: 'Claim not found' });

        const claimDetails = toPlain(r.records[0].toObject());
        const pgClient = await pgPool(req).connect();
        let auditRecord;
        try {
            const auditResult = await pgClient.query(`
                SELECT
                    ec.id,
                    ec.subject,
                    ec.claim_statement,
                    ec.predicate,
                    ec.object_entity,
                    ec.temporal_anchor,
                    ec.spatial_anchor,
                    ec.quote_context,
                    ec.extraction_confidence,
                    ec.model_version,
                    ec.prompt_version,
                    ec.ai_metadata,
                    ec.status,
                    ec.lifecycle,
                    ec.created_at AS extracted_at,
                    ra.title AS document_title,
                    ra.author,
                    ra.publish_date,
                    ra.scraped_at AS captured_at,
                    ra.content_sha256 AS document_sha256,
                    ra.snapshot_path,
                    ru.url AS source_url,
                    ru.archive_url,
                    ru.ingested_at,
                    s.name AS publisher,
                    s.domain AS publisher_domain,
                    cp.internet_original_url,
                    cp.internet_original_source,
                    cp.internet_original_date,
                    cp.neo4j_stance AS automated_stance,
                    cp.neo4j_matched_claim_id AS matched_claim_id,
                    cp.neo4j_similarity AS match_similarity,
                    cp.stance_method,
                    cp.stance_model_version,
                    cp.stance_prompt_version,
                    cp.stance_assessed_at,
                    COALESCE((
                        SELECT jsonb_agg(jsonb_build_object(
                            'stage', assessment.assessment_stage,
                            'stance', assessment.stance,
                            'matchedClaimId', assessment.matched_claim_id,
                            'similarity', assessment.similarity,
                            'method', assessment.assessment_method,
                            'modelVersion', assessment.model_version,
                            'promptVersion', assessment.prompt_version,
                            'assessedAt', assessment.assessed_at
                        ) ORDER BY assessment.assessed_at, assessment.id)
                        FROM claim_assessment_events assessment
                        WHERE assessment.claim_id = ec.id
                    ), '[]'::jsonb) AS assessment_history,
                    matched_ec.quote_context AS matched_passage,
                    matched_ra.title AS matched_document_title,
                    matched_ra.author AS matched_author,
                    matched_ra.publish_date AS matched_publish_date,
                    matched_ra.content_sha256 AS matched_document_sha256,
                    matched_ra.snapshot_path AS matched_snapshot_path,
                    matched_ru.url AS matched_source_url,
                    matched_s.name AS matched_publisher,
                    COALESCE(
                        (ec.ai_metadata->>'source_passage_verbatim')::boolean,
                        ec.quote_context <> ''
                            AND POSITION(ec.quote_context IN ra.raw_text) > 0,
                        FALSE
                    ) AS passage_is_exact,
                    NULLIF(
                        CASE WHEN ec.quote_context <> ''
                            THEN POSITION(ec.quote_context IN ra.raw_text)
                            ELSE 0
                        END,
                        0
                    ) - 1 AS passage_start,
                    COALESCE((
                        SELECT jsonb_agg(jsonb_build_object(
                            'passage', cc.quote_context,
                            'url', COALESCE(cc.evidence_url, corroboration_ru.url),
                            'publisher', COALESCE(cc.evidence_source, corroboration_s.name),
                            'documentTitle', corroboration_ra.title,
                            'author', corroboration_ra.author,
                            'publicationDate', corroboration_ra.publish_date,
                            'capturedAt', corroboration_ra.scraped_at,
                            'documentSha256', corroboration_ra.content_sha256,
                            'snapshotPath', corroboration_ra.snapshot_path,
                            'exactMatch', CASE
                                WHEN cc.quote_context IS NULL OR corroboration_ra.raw_text IS NULL
                                    THEN FALSE
                                ELSE POSITION(cc.quote_context IN corroboration_ra.raw_text) > 0
                            END
                        ) ORDER BY cc.discovered_at)
                        FROM claim_corroborations cc
                        LEFT JOIN raw_articles corroboration_ra
                            ON corroboration_ra.id = cc.raw_article_id
                        LEFT JOIN raw_urls corroboration_ru
                            ON corroboration_ru.id = corroboration_ra.url_id
                        LEFT JOIN sources corroboration_s
                            ON corroboration_s.id = COALESCE(cc.source_id, corroboration_ru.source_id)
                        WHERE cc.claim_id = ec.id
                    ), '[]'::jsonb) AS related_passages,
                    COALESCE((
                        SELECT jsonb_agg(jsonb_build_object(
                            'id', review.id,
                            'reviewerId', review.reviewer_id,
                            'reviewerEmail', review.reviewer_email,
                            'decision', review.decision,
                            'note', review.note,
                            'before', review.claim_before,
                            'after', review.claim_after,
                            'createdAt', review.created_at
                        ) ORDER BY review.created_at, review.id)
                        FROM claim_review_events review
                        WHERE review.claim_id = ec.id
                    ), '[]'::jsonb) AS human_reviews
                FROM extracted_claims ec
                JOIN raw_articles ra ON ra.id = ec.article_id
                JOIN raw_urls ru ON ru.id = ra.url_id
                JOIN sources s ON s.id = ru.source_id
                LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
                LEFT JOIN extracted_claims matched_ec
                    ON matched_ec.id::text = cp.neo4j_matched_claim_id
                LEFT JOIN raw_articles matched_ra ON matched_ra.id = matched_ec.article_id
                LEFT JOIN raw_urls matched_ru ON matched_ru.id = matched_ra.url_id
                LEFT JOIN sources matched_s ON matched_s.id = matched_ru.source_id
                WHERE ec.id::text = $1
            `, [String(claimDetails.claim?.id)]);
            auditRecord = auditResult.rows[0] || null;
        } finally {
            pgClient.release();
        }

        if (!auditRecord) {
            return res.status(404).json({
                error: 'Claim exists in the graph but has no matching PostgreSQL extraction record'
            });
        }

        const metadata = auditRecord.ai_metadata || {};
        const sourcePassage = {
            text: auditRecord.quote_context,
            exactMatch: auditRecord.passage_is_exact,
            origin: metadata.source_passage_origin || (
                auditRecord.passage_is_exact ? 'LEGACY_SOURCE_TEXT_MATCH' : 'LEGACY_UNVERIFIED'
            ),
            start: metadata.source_passage_start ?? auditRecord.passage_start,
            end: metadata.source_passage_end ?? (
                auditRecord.passage_start === null
                    ? null
                    : auditRecord.passage_start + String(auditRecord.quote_context || '').length
            )
        };
        const audit = {
            sourceDocument: {
                url: auditRecord.source_url,
                originalUrl: auditRecord.internet_original_url,
                originalSource: auditRecord.internet_original_source,
                title: auditRecord.document_title,
                publisher: auditRecord.publisher,
                publisherDomain: auditRecord.publisher_domain,
                author: auditRecord.author,
                publicationDate: auditRecord.publish_date,
                ingestedAt: auditRecord.ingested_at,
                capturedAt: auditRecord.captured_at,
                archivedUrl: auditRecord.archive_url,
                sha256: auditRecord.document_sha256,
                snapshotPath: auditRecord.snapshot_path
            },
            sourcePassage,
            relatedPassages: auditRecord.related_passages,
            assessmentHistory: auditRecord.assessment_history,
            extraction: {
                statement: auditRecord.claim_statement,
                subject: auditRecord.subject,
                predicate: auditRecord.predicate,
                object: auditRecord.object_entity,
                temporalAnchor: auditRecord.temporal_anchor,
                spatialAnchor: auditRecord.spatial_anchor,
                extractedAt: auditRecord.extracted_at,
                modelVersion: auditRecord.model_version,
                promptVersion: auditRecord.prompt_version,
                confidence: auditRecord.extraction_confidence,
                passageMatchOrigin: sourcePassage.origin
            },
            automatedAssessment: auditRecord.automated_stance ? {
                stance: auditRecord.automated_stance,
                matchedClaimId: auditRecord.matched_claim_id,
                similarity: auditRecord.match_similarity,
                method: auditRecord.stance_method || 'MODEL_INFERRED_LEGACY_METHOD_UNKNOWN',
                modelVersion: auditRecord.stance_model_version,
                promptVersion: auditRecord.stance_prompt_version,
                assessedAt: auditRecord.stance_assessed_at,
                matchedPassage: auditRecord.matched_passage ? {
                    text: auditRecord.matched_passage,
                    url: auditRecord.matched_source_url,
                    publisher: auditRecord.matched_publisher,
                    title: auditRecord.matched_document_title,
                    author: auditRecord.matched_author,
                    publicationDate: auditRecord.matched_publish_date,
                    documentSha256: auditRecord.matched_document_sha256,
                    snapshotPath: auditRecord.matched_snapshot_path
                } : null,
                isSourceVerification: false
            } : null,
            humanReview: {
                currentStatus: auditRecord.status,
                currentLifecycle: auditRecord.lifecycle,
                events: auditRecord.human_reviews
            }
        };

        res.json({
            ...claimDetails,
            evidences: claimDetails.evidence,
            audit
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

router.get('/claim/:id/source', async (req, res) => {
    const { id } = req.params;
    if (!/^[1-9]\d*$/.test(id)) {
        return res.status(400).json({ error: 'Invalid claim id' });
    }
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;

    const client = await pgPool(req).connect();
    try {
        const scopeSql = isSystemAdmin(req)
            ? ''
            : `AND ${PROJECT_SOURCE_SCOPE} AND ru.investigation_id = $3`;
        const params = isSystemAdmin(req)
            ? [Number(id)]
            : [...projectScopeParams(req), req.investigationContext.investigationId, Number(id)];
        const { rows } = await client.query(`
            SELECT ra.raw_text, ra.content_sha256, ra.snapshot_path,
                   ra.title, ra.author, ra.publish_date, ra.scraped_at,
                   ra.metadata,
                   ru.url, ru.archive_url, ru.ingested_at, s.name AS publisher
            FROM extracted_claims ec
            JOIN raw_articles ra ON ra.id = ec.article_id
            JOIN raw_urls ru ON ru.id = ra.url_id
            JOIN sources s ON s.id = ru.source_id
            WHERE ec.id = $${params.length}
              AND ec.status <> 'QUARANTINED'
              ${scopeSql}
        `, params);

        if (!rows.length) {
            return res.status(404).json({ error: 'Captured source document not found' });
        }

        const source = rows[0];
        const documentMetadata = source.metadata || {};
        const requestedTranscript = req.query?.transcript === 'source';
        const capturedText = requestedTranscript
            ? documentMetadata.source_transcript
            : source.raw_text;
        if (requestedTranscript && !capturedText) {
            return res.status(404).json({ error: 'Original speech-to-text transcript was not captured' });
        }
        res.set({
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `inline; filename="claim-${id}-${requestedTranscript ? 'original-transcript' : 'captured-source'}.txt"`,
            'X-Content-Type-Options': 'nosniff',
            'X-Document-SHA256': source.content_sha256 || '',
            'X-Document-Snapshot': source.snapshot_path || '',
            'X-Document-Text-Origin': requestedTranscript
                ? 'SPEECH_TO_TEXT'
                : documentMetadata.translation_text
                    ? 'TRANSLATED_TRANSCRIPT'
                    : documentMetadata.transcription_origin
                        ? 'CAPTURED_TRANSCRIPT'
                        : 'SOURCE_DOCUMENT',
            'X-Source-URL': source.url || '',
            'X-Source-Archive-URL': source.archive_url || ''
        });
        res.send(capturedText);
    } catch (error) {
        console.error('Error fetching captured claim source:', error);
        res.status(500).json({ error: 'Failed to fetch captured source document' });
    } finally {
        client.release();
    }
});

router.get('/claim/:id/source-file', async (req, res) => {
    const { id } = req.params;
    if (!/^[1-9]\d*$/.test(id)) {
        return res.status(400).json({ error: 'Invalid claim id' });
    }
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;

    const client = await pgPool(req).connect();
    try {
        const scopeSql = isSystemAdmin(req)
            ? ''
            : `AND ${PROJECT_SOURCE_SCOPE} AND ru.investigation_id = $3`;
        const params = isSystemAdmin(req)
            ? [Number(id)]
            : [...projectScopeParams(req), req.investigationContext.investigationId, Number(id)];
        const { rows } = await client.query(`
            SELECT ra.snapshot_path
            FROM extracted_claims ec
            JOIN raw_articles ra ON ra.id = ec.article_id
            JOIN raw_urls ru ON ru.id = ra.url_id
            WHERE ec.id = $${params.length}
              AND ec.status <> 'QUARANTINED'
              ${scopeSql}
        `, params);
        if (!rows.length || !rows[0].snapshot_path) {
            return res.status(404).json({ error: 'Captured source snapshot is not available' });
        }

        const filename = String(rows[0].snapshot_path).replace(/\\/g, '/').split('/').pop();
        if (!/^[a-f0-9]{16}_[a-f0-9]{8}(?:\.html\.gz|\.(?:mp4|webm|mkv|mov|m4v|avi|flv|mpeg|3gp|ts|video))$/i.test(filename)) {
            return res.status(404).json({ error: 'Captured source snapshot path is invalid' });
        }

        const snapshotRoot = path.resolve(__dirname, '../../snapshots');
        const snapshotPath = path.resolve(snapshotRoot, filename);
        if (path.dirname(snapshotPath) !== snapshotRoot) {
            return res.status(404).json({ error: 'Captured source snapshot path is invalid' });
        }
        try {
            const stat = await fs.promises.stat(snapshotPath);
            if (!stat.isFile()) {
                return res.status(404).json({ error: 'Captured source snapshot is not available on this server' });
            }
        } catch (error) {
            if (error.code === 'ENOENT') {
                return res.status(404).json({ error: 'Captured source snapshot is not available on this server' });
            }
            throw error;
        }

        res.download(snapshotPath, filename, error => {
            if (error && !res.headersSent) {
                console.error('Error downloading captured source snapshot:', error);
                res.status(500).json({ error: 'Failed to download captured source snapshot' });
            }
        });
    } catch (error) {
        console.error('Error fetching captured source snapshot:', error);
        res.status(500).json({ error: 'Failed to fetch captured source snapshot' });
    } finally {
        client.release();
    }
});

// ─── GET /api/timeline/:subject/:predicate ────────────────────────────────────
router.get('/timeline/:subject/:predicate', async (req, res) => {
    const { subject, predicate } = req.params;
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;
    if (!isSystemAdmin(req)) {
        try {
            const rows = await queryProjectClaims(
                req,
                `AND LOWER(ec.subject) = LOWER($3) AND LOWER(ec.predicate) = LOWER($4)`,
                [subject, predicate],
                1000
            );
            return res.json({
                subject,
                predicate,
                timeline: rows.map(row => {
                    const claim = toProjectGraphClaim(row);
                    return {
                        id: claim.id,
                        subject: claim.subject,
                        predicate: claim.predicate,
                        score: claim.epistemic_score,
                        is_current: claim.is_current,
                        lifecycle: claim.lifecycle,
                        valid_from: null,
                        valid_until: null,
                        quote_context: claim.quote_context,
                        article_title: claim.article_title,
                        source_url: claim.source_url,
                        source_name: claim.source_name,
                        publish_date: claim.publish_date,
                    };
                }),
            });
        } catch (error) {
            console.error('[project graph timeline]', error);
            return res.status(500).json({ error: 'Failed to fetch project timeline' });
        }
    }

    const session = neo4j(req).session();
    try {
        const r = await session.run(`
      MATCH (tl:Timeline {subject: $subject, predicate: $predicate})
      MATCH (tl)-[:CONTAINS]->(c:Claim)
      RETURN c.id AS id, c.subject AS subject, c.predicate AS predicate,
             c.epistemic_score AS score, c.is_current AS is_current,
             c.lifecycle AS lifecycle,
             toString(c.valid_from)  AS valid_from,
             toString(c.valid_until) AS valid_until,
             c.quote_context AS quote_context,
             c.article_title AS article_title,
             c.source_url AS source_url,
             c.source_name AS source_name,
             c.publish_date AS publish_date
      ORDER BY c.valid_from ASC
    `, { subject, predicate });

        res.json({
            subject, predicate,
            timeline: r.records.map(r => toPlain(r.toObject()))
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── GET /api/contradictions ──────────────────────────────────────────────────
router.get('/contradictions', async (req, res) => {
    const skip = parseInt(req.query.skip || '0');
    const limit = parseInt(req.query.limit || '50');
    if (!isSystemAdmin(req)) {
        if (!requireInvestigationScope(req, res)) return;
        if (!Number.isInteger(skip) || skip < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
            return res.status(400).json({ error: 'Invalid pagination' });
        }
        try {
            const result = await pgPool(req).query(
                `SELECT ec.subject, ec.predicate,
                        COUNT(DISTINCT ec.id) AS claim_count,
                        MAX(ec.created_at) AS created_at,
                        jsonb_agg(DISTINCT jsonb_build_object(
                            'id', ec.id::text,
                            'object', ec.object_entity,
                            'score', ec.epistemic_score,
                            'lifecycle', ec.lifecycle
                        )) AS competing_claims
                 FROM extracted_claims ec
                 JOIN raw_articles ra ON ra.id = ec.article_id
                 JOIN raw_urls ru ON ru.id = ra.url_id
                 JOIN claim_provenance cp ON cp.claim_id = ec.id
                 WHERE ec.status = 'GRAPH_COMMITTED'
                   AND cp.neo4j_stance = 'CONTRADICTS'
                   AND ec.lifecycle = 'DISPUTED'
                   AND ${PROJECT_SOURCE_SCOPE}
                   AND ru.investigation_id = $3
                 GROUP BY ec.subject, ec.predicate
                 ORDER BY MAX(ec.created_at) DESC
                 OFFSET $4 LIMIT $5`,
                [...projectScopeParams(req), req.investigationContext.investigationId, skip, limit]
            );
            const count = await pgPool(req).query(
                `SELECT COUNT(*) AS total
                 FROM (
                     SELECT ec.subject, ec.predicate
                     FROM extracted_claims ec
                     JOIN raw_articles ra ON ra.id = ec.article_id
                     JOIN raw_urls ru ON ru.id = ra.url_id
                     JOIN claim_provenance cp ON cp.claim_id = ec.id
                     WHERE ec.status = 'GRAPH_COMMITTED'
                       AND cp.neo4j_stance = 'CONTRADICTS'
                       AND ec.lifecycle = 'DISPUTED'
                       AND ${PROJECT_SOURCE_SCOPE}
                       AND ru.investigation_id = $3
                     GROUP BY ec.subject, ec.predicate
                 ) controversies`,
                [...projectScopeParams(req), req.investigationContext.investigationId]
            );
            return res.json({
                skip, limit, total: Number(count.rows[0].total),
                items: result.rows.map(row => ({
                    ...row,
                    claim_count: Number(row.claim_count),
                    competing_claims: row.competing_claims || [],
                })),
            });
        } catch (error) {
            console.error('[project graph contradictions]', error);
            return res.status(500).json({ error: 'Failed to fetch project contradictions' });
        }
    }

    const session = neo4j(req).session();
    try {
        const countRes = await session.run(`
            MATCH (cv:Controversy {open: true})
            RETURN count(cv) AS total
        `);
        const total = countRes.records[0].get('total').toNumber();

        const r = await session.run(`
      MATCH (cv:Controversy {open: true})
      OPTIONAL MATCH (cv)-[:INCLUDES]->(c:Claim)
      WITH cv, collect({
        id: c.id, object: c.object,
        score: c.epistemic_score, lifecycle: c.lifecycle
      }) AS competing_claims
      RETURN cv.subject AS subject, cv.predicate AS predicate,
             cv.claim_count AS claim_count,
             toString(cv.created_at) AS created_at,
             competing_claims
      ORDER BY created_at DESC SKIP toInteger($skip) LIMIT toInteger($limit)
    `, { skip, limit });

        res.json({
            skip,
            limit,
            total,
            items: r.records.map(rec => toPlain(rec.toObject()))
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── GET /api/admin/articles ─────────────────────────────────────────────────
router.get('/admin/articles', async (req, res) => {
    if (!requireSystemAdmin(req, res)) return;
    const session = neo4j(req).session();
    try {
        const metricsResult = await session.run(`
            CALL { MATCH (e:Entity) RETURN count(e) AS total_entities }
            CALL { MATCH (e:Entity) WHERE e.article IS NOT NULL RETURN count(e) AS articles_generated }
            CALL { MATCH (c:Claim) WHERE c.status IN ['GRAPH_COMMITTED', 'AUTO_APPROVE'] RETURN count(c) AS total_claims }
            CALL { MATCH (e:Entity) WHERE e.article IS NOT NULL AND e.article_stale = true RETURN count(e) AS stale_articles }
            CALL { MATCH (e:Entity) WHERE e.article IS NULL AND e.mention_count > 0 RETURN count(e) AS missing_articles }
            
            RETURN total_entities, articles_generated, total_claims, stale_articles, missing_articles
        `);
        
        const m = metricsResult.records[0];
        const overview = {
            total_entities: m.get('total_entities').toNumber(),
            articles_generated: m.get('articles_generated').toNumber(),
            total_claims: m.get('total_claims').toNumber(),
            stale_articles: m.get('stale_articles').toNumber(),
            missing_articles: m.get('missing_articles').toNumber(),
            completion_rate: m.get('total_entities').toNumber() > 0 
                ? Math.round((m.get('articles_generated').toNumber() / m.get('total_entities').toNumber()) * 100) 
                : 0
        };

        const entitiesResult = await session.run(`
            MATCH (e:Entity)
            RETURN e.name AS name,
                   e.mention_count AS mentions,
                   e.search_count AS popularity,
                   e.article IS NOT NULL AS has_article,
                   coalesce(e.article_stale, false) AS is_stale,
                   e.article_claim_count AS facts_used
            ORDER BY 
                   (coalesce(e.search_count, 0) * 10) + coalesce(e.mention_count, 0) DESC
            LIMIT 100
        `);

        const entities = entitiesResult.records.map(rec => ({
            name: rec.get('name'),
            mentions: rec.get('mentions')?.toNumber() || 0,
            popularity: rec.get('popularity')?.toNumber() || 0,
            has_article: rec.get('has_article'),
            is_stale: rec.get('is_stale'),
            facts_used: rec.get('facts_used')?.toNumber() || 0
        }));

        res.json({ overview, entities });
    } catch (e) {
        console.error('[admin/articles]', e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── GET /api/human-review?page=1&limit=20&category=ALL ───────────────────────
router.get('/human-review', async (req, res) => {
    const page = parseInt(req.query.page || '1');
    const limit = parseInt(req.query.limit || '20');
    const offset = (page - 1) * limit;
    const category = String(req.query.category || 'ALL').toUpperCase();

    if (!HUMAN_REVIEW_CATEGORIES.has(category)) {
        return res.status(400).json({ error: 'Invalid human review category' });
    }

    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;

    try {
        const client = await pgPool(req).connect();
        try {
            const scopeParams = isSystemAdmin(req)
                ? []
                : [...projectScopeParams(req), req.investigationContext.investigationId];
            const scopeSql = isSystemAdmin(req)
                ? ''
                : `AND ${PROJECT_SOURCE_SCOPE} AND ru.investigation_id = $3`;
            const categoryParams = category === 'ALL' ? [] : [category];
            const categoryFilterSql = category === 'ALL'
                ? ''
                : `AND ${HUMAN_REVIEW_CATEGORY_SQL} = $${scopeParams.length + 1}`;
            const limitParam = scopeParams.length + categoryParams.length + 1;
            const matchedScopeSql = isSystemAdmin(req)
                ? ''
                : `AND matched_ru.project_id = ru.project_id
                   AND matched_ru.organization_id = ru.organization_id
                   AND matched_ru.investigation_id = ru.investigation_id`;
            const { rows } = await client.query(`
        SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
               ec.claim_statement, ec.quote_context, ec.created_at,
               ec.temporal_anchor, ec.extraction_confidence,
               ec.epistemic_score, ec.lifecycle,
               ec.valid_from, ec.valid_until,
               ec.ai_metadata->>'subject_entity_type' AS subject_entity_type,
               ec.ai_metadata->>'object_entity_type' AS object_entity_type,
               ec.ai_metadata->>'human_review_reason' AS human_review_reason,
               ec.ai_metadata->>'red_team_error' AS red_team_error,
               ${HUMAN_REVIEW_CATEGORY_SQL} AS review_category,
               ra.title AS article_title, ra.publish_date, ra.scraped_at AS source_captured_at,
               ru.url AS article_url,
               s.name AS source_name, s.epistemic_trust_score,
               cp.neo4j_stance, cp.neo4j_matched_claim_id,
               matched.id AS matched_claim_id,
               matched.subject AS matched_subject,
               matched.predicate AS matched_predicate,
               matched.object_entity AS matched_object_entity,
               matched.quote_context AS matched_quote_context,
               matched.article_title AS matched_article_title,
               matched.article_url AS matched_article_url,
               matched.source_name AS matched_source_name,
               matched.publish_date AS matched_publish_date
        FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id
        JOIN raw_urls ru     ON ra.url_id = ru.id
        JOIN sources s       ON ru.source_id = s.id
        LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
        LEFT JOIN LATERAL (
            SELECT matched_ec.id, matched_ec.subject, matched_ec.predicate,
                   matched_ec.object_entity, matched_ec.quote_context,
                   matched_ra.title AS article_title, matched_ru.url AS article_url,
                   matched_s.name AS source_name, matched_ra.publish_date
            FROM extracted_claims matched_ec
            JOIN raw_articles matched_ra ON matched_ec.article_id = matched_ra.id
            JOIN raw_urls matched_ru ON matched_ra.url_id = matched_ru.id
            JOIN sources matched_s ON matched_ru.source_id = matched_s.id
            WHERE matched_ec.id::text = cp.neo4j_matched_claim_id
              AND matched_ec.status = 'GRAPH_COMMITTED'
              ${matchedScopeSql}
            LIMIT 1
        ) matched ON TRUE
        WHERE ec.status = 'HUMAN_REVIEW'
          ${scopeSql}
          ${categoryFilterSql}
        ORDER BY ec.epistemic_score DESC NULLS LAST, ec.created_at, ec.id
        LIMIT $${limitParam} OFFSET $${limitParam + 1}
      `, [...scopeParams, ...categoryParams, limit, offset]);

            const groupedCounts = await client.query(`
                SELECT ${HUMAN_REVIEW_CATEGORY_SQL} AS category, COUNT(*) AS count
                FROM extracted_claims ec
                JOIN raw_articles ra ON ec.article_id = ra.id
                JOIN raw_urls ru ON ra.url_id = ru.id
                JOIN sources s ON ru.source_id = s.id
                LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
                WHERE ec.status = 'HUMAN_REVIEW'
                  ${scopeSql}
                GROUP BY 1
            `, scopeParams);
            const counts = {
                ALL: 0,
                EVIDENCE: 0,
                ENTITY: 0,
                CONFLICT: 0,
                ERROR: 0,
                OTHER: 0,
            };
            for (const row of groupedCounts.rows) {
                counts[row.category] = Number.parseInt(row.count, 10);
                counts.ALL += counts[row.category];
            }

            res.json({
                page, limit, category,
                total: counts[category],
                counts,
                items: rows
            });
        } finally {
            client.release();
        }
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    }
});

// ─── POST /api/human-review/:id/resolve ──────────────────────────────────────
// Body: { decision: "APPROVE" | "REJECT" | "RETRACT", note: "..." }
router.post('/human-review/:id/resolve', async (req, res) => {
    const claimId = req.params.id;
    const { decision, note } = req.body;

    if (!/^[1-9]\d*$/.test(claimId)) {
        return res.status(400).json({ error: 'Invalid claim id' });
    }

    if (!['APPROVE', 'REJECT', 'RETRACT', 'RETRY'].includes(decision))
        return res.status(400).json({ error: 'decision must be APPROVE, REJECT, RETRACT, or RETRY' });
    if (decision === 'RETRY' && (typeof note !== 'string' || !note.trim())) {
        return res.status(400).json({ error: 'A reviewer note is required to retry automated review' });
    }
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;

    const client = await pgPool(req).connect();

    try {
        await client.query('BEGIN');
        const scopeSql = isSystemAdmin(req)
            ? ''
            : `AND ${PROJECT_SOURCE_SCOPE} AND ru.investigation_id = $3`;
        const scopeParams = isSystemAdmin(req)
            ? []
            : [...projectScopeParams(req), req.investigationContext.investigationId];
        const idParam = scopeParams.length + 1;
        const existingClaim = await client.query(`
            SELECT ec.id, ec.subject, ec.claim_statement, ec.predicate, ec.object_entity,
                   ec.quote_context, ec.status, ec.lifecycle, ec.ai_metadata
            FROM extracted_claims ec
            JOIN raw_articles ra ON ra.id = ec.article_id
            JOIN raw_urls ru ON ru.id = ra.url_id
            WHERE ec.id = $${idParam}
              ${scopeSql}
            FOR UPDATE OF ec
        `, [...scopeParams, claimId]);
        if (existingClaim.rowCount === 0 || existingClaim.rows[0].status !== 'HUMAN_REVIEW') {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Claim is not pending human review' });
        }
        const isRetry = decision === 'RETRY';
        const reviewMetadata = existingClaim.rows[0].ai_metadata || {};
        if (isRetry && !String(reviewMetadata.red_team_error || '').trim()) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Only red-team processing failures can be retried' });
        }

        const statusMap = {
            APPROVE: 'PROCESSING', REJECT: 'AUTO_REJECT',
            RETRACT: 'RETRACTED', RETRY: 'PROCESSING'
        };
        const stageMap = {
            APPROVE: 'STAGE_6_DEDUP', REJECT: 'STAGE_HELD_FOR_REVIEW',
            RETRACT: 'COMPLETE', RETRY: 'STAGE_8_MUTATION_QUEUE'
        };
        const lifecycleMap = {
            APPROVE: 'ACTIVE', REJECT: 'REJECTED',
            RETRACT: 'RETRACTED', RETRY: existingClaim.rows[0].lifecycle || 'ACTIVE'
        };

        // 1. Update PostgreSQL
        const claimUpdate = await client.query(`
      UPDATE extracted_claims
            SET status         = $1,
                    pipeline_stage = $2,
                  lifecycle      = $3,
                  ai_metadata    = CASE
                        WHEN $5::boolean THEN
                          (COALESCE(ai_metadata, '{}'::jsonb) - 'red_team_error') ||
                          jsonb_build_object(
                            'last_red_team_error', ai_metadata->'red_team_error',
                            'red_team_retry_requested_at', CURRENT_TIMESTAMP,
                            'red_team_retry_count',
                              COALESCE(
                                CASE WHEN ai_metadata->>'red_team_retry_count' ~ '^[0-9]+$'
                                  THEN (ai_metadata->>'red_team_retry_count')::integer
                                END,
                                0
                              ) + 1
                          )
                        WHEN $4::boolean THEN
                          COALESCE(ai_metadata, '{}'::jsonb) || '{"human_review_approved": true}'::jsonb
                      ELSE ai_metadata
                  END
            WHERE id = $6 AND status = 'HUMAN_REVIEW'
            RETURNING id, subject, claim_statement, predicate, object_entity,
                      quote_context, status, lifecycle, ai_metadata
        `, [
            statusMap[decision],
            stageMap[decision],
            lifecycleMap[decision],
            decision === 'APPROVE',
            isRetry,
            claimId
        ]);
        if (claimUpdate.rowCount === 0) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Claim is not pending human review' });
        }

        await client.query(`
            INSERT INTO claim_review_events (
                claim_id, reviewer_id, reviewer_email, decision, note,
                claim_before, claim_after
            )
            VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)
        `, [
            claimId,
            req.user?.id || null,
            req.user?.email || null,
            decision,
            note || null,
            JSON.stringify(existingClaim.rows[0]),
            JSON.stringify(claimUpdate.rows[0])
        ]);

        if (!isRetry) {
            // 2. Persist the graph update intent with the PostgreSQL decision.
            await client.query(`
          INSERT INTO graph_outbox (claim_id, decision, note)
          VALUES ($1, $2, $3)
        `, [claimId, decision, note || null]);
        }

        await client.query('COMMIT');
        res.json({
            success: true, claimId, decision, note,
            message: isRetry
                ? 'Automated red-team review queued for retry.'
                : 'Transaction queued for graph outbox.'
        });
    } catch (e) {
        await client.query('ROLLBACK');
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        client.release();
    }
});

// ─── GET /api/sources ─────────────────────────────────────────────────────────
router.get('/sources', async (req, res) => {
    try {
        const client = await pgPool(req).connect();
        try {
            if (!isSystemAdmin(req)) {
                const { rows } = await client.query(`
                    SELECT s.id, s.name, s.url, s.domain, s.category,
                           ROUND(s.epistemic_trust_score::numeric, 3) AS trust_score,
                           s.trust_updated_at, COUNT(DISTINCT ru.id) AS articles_ingested
                    FROM sources s
                    JOIN raw_urls ru ON ru.source_id = s.id
                    JOIN raw_articles ra ON ra.url_id = ru.id
                    JOIN extracted_claims ec ON ec.article_id = ra.id
                    WHERE ec.status = 'GRAPH_COMMITTED'
                      AND ${PROJECT_SOURCE_SCOPE}
                    GROUP BY s.id, s.name, s.url, s.domain, s.category,
                             s.epistemic_trust_score, s.trust_updated_at
                    ORDER BY s.epistemic_trust_score DESC
                    LIMIT 100
                `, projectScopeParams(req));
                return res.json(rows);
            }
            const { rows } = await client.query(`
        SELECT id, name, url, domain, category,
               ROUND(epistemic_trust_score::numeric, 3) AS trust_score,
               trust_updated_at,
               COUNT(ru.id) AS articles_ingested
        FROM sources s
        LEFT JOIN raw_urls ru ON ru.source_id = s.id
        GROUP BY s.id, s.name, s.url, s.domain, s.category,
                 s.epistemic_trust_score, s.trust_updated_at
        ORDER BY s.epistemic_trust_score DESC
        LIMIT 100
      `);
            res.json(rows);
        } finally {
            client.release();
        }
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    }
});

// ─── GET /api/entities ────────────────────────────────────────────────────────
// Paginated list for ER Human-in-the-loop interface
router.get('/entities', async (req, res) => {
    const skip = parseInt(req.query.skip || '0');
    const limit = parseInt(req.query.limit || '50');
    if (!isSystemAdmin(req)) {
        if (!requireInvestigationScope(req, res)) return;
        if (!Number.isInteger(skip) || skip < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) {
            return res.status(400).json({ error: 'Invalid pagination' });
        }
        try {
            const params = [
                ...projectScopeParams(req),
                skip,
                limit,
                req.investigationContext.investigationId,
            ];
            const result = await pgPool(req).query(
                `SELECT name, COUNT(*) AS mentions
                 FROM (
                     SELECT ec.subject AS name
                     FROM extracted_claims ec
                     JOIN raw_articles ra ON ra.id = ec.article_id
                     JOIN raw_urls ru ON ru.id = ra.url_id
                     WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                       AND ru.investigation_id = $5
                     UNION ALL
                     SELECT ec.object_entity AS name
                     FROM extracted_claims ec
                     JOIN raw_articles ra ON ra.id = ec.article_id
                     JOIN raw_urls ru ON ru.id = ra.url_id
                     WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                       AND ru.investigation_id = $5
                 ) names
                 GROUP BY name
                 ORDER BY COUNT(*) DESC, name
                 OFFSET $3 LIMIT $4`,
                params
            );
            const count = await pgPool(req).query(
                `SELECT COUNT(*) FROM (
                     SELECT name FROM (
                         SELECT ec.subject AS name
                         FROM extracted_claims ec
                         JOIN raw_articles ra ON ra.id = ec.article_id
                         JOIN raw_urls ru ON ru.id = ra.url_id
                         WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                         UNION
                         SELECT ec.object_entity AS name
                         FROM extracted_claims ec
                         JOIN raw_articles ra ON ra.id = ec.article_id
                         JOIN raw_urls ru ON ru.id = ra.url_id
                         WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                     ) entity_names
                 ) visible_entities`,
                projectScopeParams(req)
            );
            return res.json({
                skip, limit, total: Number(count.rows[0].count), items: result.rows,
            });
        } catch (error) {
            console.error('[project graph entities]', error);
            return res.status(500).json({ error: 'Failed to list project graph entities' });
        }
    }

    const session = neo4j(req).session();
    try {
        const countRes = await session.run('MATCH (e:Entity) RETURN count(e) AS total');
        const total = countRes.records[0].get('total').toNumber();

        const r = await session.run(`
            MATCH (e:Entity)
            RETURN e.name AS name, e.mention_count AS mentions
            ORDER BY e.mention_count DESC, e.name ASC
            SKIP toInteger($skip) LIMIT toInteger($limit)
        `, { skip, limit });

        res.json({
            skip, limit, total,
            items: r.records.map(rec => toPlain(rec.toObject()))
        });
    } catch (e) {
        console.error(e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── POST /api/entities/merge ─────────────────────────────────────────────────
// Body: { targetEntity: "Apple Inc.", sourceEntities: ["Apple", "Apple (Company)"] }
router.post('/entities/merge', async (req, res) => {
    if (!requireSystemAdmin(req, res)) return;
    const { targetEntity, sourceEntities } = req.body;
    if (!targetEntity || !Array.isArray(sourceEntities) || !sourceEntities.length) {
        return res.status(400).json({ error: 'Need targetEntity (str) and sourceEntities (array).' });
    }

    const session = neo4j(req).session();
    try {
        // 1. Ensure target entity exists (or create it)
        await session.run(`MERGE (t:Entity {name: $targetEntity})`, { targetEntity });

        // 2. Rewrite all HAS_SUBJECT and HAS_OBJECT relationships pointing to sources
        // then delete the source entity nodes
        const result = await session.run(`
            MATCH (s:Entity) WHERE s.name IN $sourceEntities
            MATCH (t:Entity {name: $targetEntity})
            
            // Move HAS_SUBJECT
            OPTIONAL MATCH (c1:Claim)-[rel1:HAS_SUBJECT]->(s)
            CALL { WITH c1, t, rel1 MERGE (c1)-[:HAS_SUBJECT]->(t) }
            
            // Move HAS_OBJECT
            OPTIONAL MATCH (c2:Claim)-[rel2:HAS_OBJECT]->(s)
            CALL { WITH c2, t, rel2 MERGE (c2)-[:HAS_OBJECT]->(t) }
            
            // Delete old relationships and the source nodes themselves
            DETACH DELETE s
            
            RETURN count(s) AS merged_count
        `, { targetEntity, sourceEntities });

        res.json({ success: true, merged: result.records[0].get('merged_count').toNumber() });
    } catch (e) {
        console.error("Entity merge failed:", e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

// ─── GET /api/stats ───────────────────────────────────────────────────────────
router.get('/stats', async (req, res) => {
    if (!isSystemAdmin(req)) {
        try {
            const result = await pgPool(req).query(
                `WITH visible AS (
                   SELECT ec.id, ec.subject, ec.predicate, ec.object_entity, ec.status, ec.lifecycle,
                          ec.pipeline_stage, ec.article_id, ru.source_id, cp.neo4j_stance
                    FROM extracted_claims ec
                    JOIN raw_articles ra ON ra.id = ec.article_id
                    JOIN raw_urls ru ON ru.id = ra.url_id
                    LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
                    WHERE ${PROJECT_SOURCE_SCOPE}
                 ),
                 entities AS (
                    SELECT subject AS name FROM visible WHERE status = 'GRAPH_COMMITTED'
                    UNION
                    SELECT object_entity AS name FROM visible WHERE status = 'GRAPH_COMMITTED'
                 ),
                 controversies AS (
                    SELECT subject, predicate, neo4j_stance
                    FROM visible
                    WHERE status = 'GRAPH_COMMITTED' AND neo4j_stance = 'CONTRADICTS'
                    GROUP BY subject, predicate, neo4j_stance
                 )
                 SELECT
                    (SELECT COUNT(*) FROM visible WHERE status = 'GRAPH_COMMITTED') AS claims,
                    (SELECT COUNT(*) FROM entities) AS entities,
                    (SELECT COUNT(DISTINCT source_id) FROM visible WHERE status = 'GRAPH_COMMITTED') AS sources,
                    (SELECT COUNT(DISTINCT article_id) FROM visible WHERE status = 'GRAPH_COMMITTED') AS articles,
                    (SELECT COUNT(*) FROM controversies) AS open_controversies,
                    (SELECT COUNT(*) FROM visible WHERE status = 'GRAPH_COMMITTED' AND lifecycle = 'ACTIVE') AS active_claims,
                    COUNT(*) FILTER (WHERE status = 'HUMAN_REVIEW') AS human_review_pending,
                    COUNT(*) FILTER (WHERE lifecycle = 'SUPERSEDED') AS superseded_claims,
                    COUNT(*) FILTER (WHERE lifecycle = 'STALE') AS stale_claims,
                    COUNT(*) FILTER (WHERE lifecycle = 'DISPUTED') AS disputed_claims,
                    COUNT(*) FILTER (WHERE pipeline_stage = 'COMPLETE') AS complete
                 FROM visible`,
                projectScopeParams(req)
            );
            const row = result.rows[0];
            return res.json({
                graph: {
                    claims: Number(row.claims),
                    entities: Number(row.entities),
                    sources: Number(row.sources),
                    articles: Number(row.articles),
                    open_controversies: Number(row.open_controversies),
                    active_claims: Number(row.active_claims),
                },
                pipeline: {
                    human_review_pending: Number(row.human_review_pending),
                    superseded_claims: Number(row.superseded_claims),
                    stale_claims: Number(row.stale_claims),
                    disputed_claims: Number(row.disputed_claims),
                    complete: Number(row.complete),
                },
                generated_at: new Date().toISOString(),
            });
        } catch (error) {
            console.error('[project graph stats]', error);
            return res.status(500).json({ error: 'Failed to fetch project graph statistics' });
        }
    }

    const session = neo4j(req).session();
    const timeout = setTimeout(() => {
        console.warn('[/api/stats] Request timeout after 10s');
        if (!res.headersSent) {
            res.status(504).json({ error: 'Database query timeout' });
        }
    }, 10000);

    try {
        const neo4jStats = await session.run(`
      CALL { MATCH (c:Claim) RETURN count(c) AS claims }
      CALL { MATCH (e:Entity) RETURN count(e) AS entities }
      CALL { MATCH (s:Source) RETURN count(s) AS sources }
      CALL { MATCH (a:Article) RETURN count(a) AS articles }
      CALL { MATCH (cv:Controversy {open: true}) RETURN count(cv) AS open_controversies }
      CALL { MATCH (c2:Claim {is_current: true}) RETURN count(c2) AS active_claims }
      RETURN claims, entities, sources, articles, open_controversies, active_claims
    `);

        const client = await pgPool(req).connect();
        const pgStats = await client.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'HUMAN_REVIEW')   AS human_review_pending,
        COUNT(*) FILTER (WHERE lifecycle = 'SUPERSEDED')  AS superseded_claims,
        COUNT(*) FILTER (WHERE lifecycle = 'STALE')       AS stale_claims,
        COUNT(*) FILTER (WHERE lifecycle = 'DISPUTED')    AS disputed_claims,
        COUNT(*) FILTER (WHERE pipeline_stage = 'COMPLETE') AS complete
      FROM extracted_claims
    `);
        client.release();

        clearTimeout(timeout);
        const neo4j_row = toPlain(neo4jStats.records[0]?.toObject() || {});
        const pg_row = pgStats.rows[0];

        res.json({
            graph: neo4j_row,
            pipeline: pg_row,
            generated_at: new Date().toISOString()
        });
    } catch (e) {
        clearTimeout(timeout);
        console.error('[/api/stats] Error:', e.message);
        if (!res.headersSent) {
            res.status(500).json({ error: String(e) });
        }
    } finally {
        await session.close();
    }
});

// ─── GET /api/graph/neighborhood/:name ───────────────────────────────────────
// Returns a typed graph { focal, nodes, edges } for the ExplorerPane.
// ?show_all=true  includes non-current claims (superseded, retracted)
// ?limit=N        max claims to return (default 60)
router.get('/graph/neighborhood/:name', async (req, res) => {
    const { name } = req.params;
    const showAll = req.query.show_all === 'true';
    const limit = Math.min(parseInt(req.query.limit || '60'), 200);
    if (!isSystemAdmin(req) && !requireInvestigationScope(req, res)) return;

    if (!isSystemAdmin(req)) {
        if (!Number.isInteger(limit) || limit < 1) {
            return res.status(400).json({ error: 'Invalid neighborhood limit' });
        }
        try {
            const rows = await queryProjectClaims(
                req,
                `AND (LOWER(ec.subject) = LOWER($3) OR LOWER(ec.object_entity) = LOWER($3))
                 AND ($4::boolean OR ec.lifecycle = 'ACTIVE')`,
                [name, showAll],
                limit
            );
            if (!rows.length) {
                return res.status(404).json({ error: `Entity '${name}' not found` });
            }
            const entityNames = Array.from(new Set(rows.flatMap(row => [row.subject, row.object_entity]).filter(Boolean)));
            const mentionResult = await pgPool(req).query(
                `SELECT name, COUNT(*) AS mentions
                 FROM (
                     SELECT ec.subject AS name
                     FROM extracted_claims ec
                     JOIN raw_articles ra ON ra.id = ec.article_id
                     JOIN raw_urls ru ON ru.id = ra.url_id
                     WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                     UNION ALL
                     SELECT ec.object_entity AS name
                     FROM extracted_claims ec
                     JOIN raw_articles ra ON ra.id = ec.article_id
                     JOIN raw_urls ru ON ru.id = ra.url_id
                     WHERE ec.status = 'GRAPH_COMMITTED' AND ${PROJECT_SOURCE_SCOPE}
                       AND ru.investigation_id = $4
                 ) names
                 WHERE name = ANY($3::text[])
                 GROUP BY name`,
                [...projectScopeParams(req), entityNames, req.investigationContext.investigationId]
            );
            const mentionCounts = new Map(mentionResult.rows.map(row => [row.name, Number(row.mentions)]));
            return res.json(buildProjectNeighborhood(name, rows, mentionCounts));
        } catch (error) {
            console.error('[project graph neighborhood]', error);
            return res.status(500).json({ error: 'Failed to fetch project graph neighborhood' });
        }
    }

    const session = neo4j(req).session();
    try {
        const result = await session.run(`
            MATCH (focal:Entity {name: $name})

            // 1-hop: Claims that have this entity as subject or object
            OPTIONAL MATCH (c:Claim)-[:HAS_SUBJECT|HAS_OBJECT]->(focal)
            WHERE $showAll = true OR c.is_current = true

            // Linked entities via the claim
            OPTIONAL MATCH (c)-[:HAS_SUBJECT]->(subj:Entity)
            OPTIONAL MATCH (c)-[:HAS_OBJECT]->(obj:Entity)

            // Evidence attached to each claim
            OPTIONAL MATCH (c)-[:SUPPORTED_BY]->(ev:Evidence)

            // Visual Media attached to each claim
            OPTIONAL MATCH (c)-[m_rel:SUPPORTED_BY]->(m:Media)

            // Stance edges between claims
            OPTIONAL MATCH (c)-[stance:EVOLVES|CORROBORATED_BY|CONTRADICTS]->(other:Claim)
            WHERE other IS NULL OR $showAll = true OR other.is_current = true

            // Ontology Edges: Pure structural graph connections missing from "Claims"
            OPTIONAL MATCH (focal)-[e_rel:CONTAINS|PART_OF|IS_A|SUBCLASS_OF]-(linked_e:Entity)

            WITH focal,
                 collect(DISTINCT properties(c))    AS claims,
                 collect(DISTINCT properties(subj)) AS subjects,
                 collect(DISTINCT properties(obj))  AS objects,
                 collect(DISTINCT properties(ev))   AS evidences,
                 collect(DISTINCT {
                     claim_id:               c.id,
                     url:                    m.url,
                     phash:                  m.phash,
                     synthetic_probability:  m_rel.synthetic_probability,
                     cross_modal_similarity: m_rel.cross_modal_similarity
                 }) AS media_items,
                 collect(DISTINCT {
                     fromId:      c.id,
                     toId:        other.id,
                     type:        type(stance),
                     similarity:  stance.similarity
                 }) AS stanceEdges,
                 collect(DISTINCT {
                     fromName: startNode(e_rel).name,
                     toName:   endNode(e_rel).name,
                     type:     type(e_rel)
                 }) AS entityEdges,
                 collect(DISTINCT properties(linked_e)) AS structured_entities

            RETURN focal   { .name, .mention_count }                         AS focal,
                   claims  [0..$limit]                                       AS claims,
                   subjects,
                   objects,
                   evidences,
                   media_items,
                   stanceEdges,
                   entityEdges,
                   structured_entities
        `, { name, showAll, limit });

        if (!result.records.length || !result.records[0].get('focal')) {
            return res.status(404).json({ error: `Entity '${name}' not found` });
        }

        const rec = result.records[0];
        const focalRaw = toPlain(rec.get('focal'));
        const claimsRaw = toPlain(rec.get('claims') || []);
        const subjectsRaw = toPlain(rec.get('subjects') || []);
        const objectsRaw = toPlain(rec.get('objects') || []);
        const evidRaw = toPlain(rec.get('evidences') || []);
        const mediaRaw = toPlain(rec.get('media_items') || []).filter(m => m.url);
        const stanceRaw = toPlain(rec.get('stanceEdges') || []);
        const entityEdgesRaw = toPlain(rec.get('entityEdges') || []);
        const strEntitiesRaw = toPlain(rec.get('structured_entities') || []);

        // ── Build typed node list ─────────────────────────────────────────
        const nodesMap = new Map();
        const edgesList = [];

        // Focal entity node
        nodesMap.set(`e:${focalRaw.name}`, {
            id: `e:${focalRaw.name}`,
            type: 'Entity',
            role: 'focal',
            label: focalRaw.name,
            mention_count: focalRaw.mention_count || 0,
        });

        // Claim nodes + their HAS_SUBJECT / HAS_OBJECT / SUPPORTED_BY edges
        for (const c of claimsRaw) {
            if (!c || !c.id) continue;
            const claimNodeId = `c:${c.id}`;

            nodesMap.set(claimNodeId, {
                id: claimNodeId,
                type: 'Claim',
                label: c.predicate || '',
                subject: c.subject || '',
                predicate: c.predicate || '',
                object: c.object || '',
                temporal: c.temporal || '',
                spatial: c.spatial || '',
                score: c.epistemic_score ?? null,
                lifecycle: c.lifecycle || 'ACTIVE',
                is_current: c.is_current,
                quote_context: c.quote_context || '',
                article_title: c.article_title || '',
                source_url: c.source_url || '',
                source_name: c.source_name || '',
                publish_date: c.publish_date || '',
            });

            // Edge: Entity → Claim (HAS_SUBJECT means this entity is the subject)
            edgesList.push({
                id: `hs-${c.id}`,
                source: `e:${c.subject}`,
                target: claimNodeId,
                type: 'HAS_SUBJECT',
                label: '',
            });
            // Edge: Claim → Entity (HAS_OBJECT)
            edgesList.push({
                id: `ho-${c.id}`,
                source: claimNodeId,
                target: `e:${c.object}`,
                type: 'HAS_OBJECT',
                label: '',
            });
        }

        // Linked entity nodes (subjects + objects + structured_entities, deduplicated)
        const allLinkedEntities = [...subjectsRaw, ...objectsRaw, ...strEntitiesRaw].filter(Boolean);
        for (const ent of allLinkedEntities) {
            if (!ent || !ent.name) continue;
            const eId = `e:${ent.name}`;
            if (!nodesMap.has(eId)) {
                nodesMap.set(eId, {
                    id: eId,
                    type: 'Entity',
                    role: 'linked',
                    label: ent.name,
                    mention_count: ent.mention_count || 0,
                });
            }
        }

        // Ontology Universal Hierarchy Edges
        for (const eRel of entityEdgesRaw) {
            if (!eRel || !eRel.fromName || !eRel.toName || !eRel.type) continue;
            const src = `e:${eRel.fromName}`;
            const tgt = `e:${eRel.toName}`;
            // Only add if both sides of the hierarchy are visible to the user
            if (nodesMap.has(src) && nodesMap.has(tgt)) {
                edgesList.push({
                    id: `hier-${src}-${tgt}-${eRel.type}`,
                    source: src,
                    target: tgt,
                    type: eRel.type,
                    label: eRel.type.replace(/_/g, ' ')
                });
            }
        }

        // Evidence nodes
        for (const ev of evidRaw) {
            if (!ev || !ev.claim_id) continue;
            const evId = `ev:${ev.claim_id}`;
            if (!nodesMap.has(evId)) {
                nodesMap.set(evId, {
                    id: evId,
                    type: 'Evidence',
                    label: 'Evidence',
                    raw_text: ev.raw_text || '',
                    article_title: ev.article_title || '',
                    published_by: ev.published_by || '',
                    epistemic_conf: ev.epistemic_conf || 0,
                });
                edgesList.push({
                    id: `sb-${ev.claim_id}`,
                    source: `c:${ev.claim_id}`,
                    target: evId,
                    type: 'SUPPORTED_BY',
                    label: '',
                });
            }
        }

        // Media nodes
        for (const m of mediaRaw) {
            if (!m || !m.claim_id || !m.url) continue;
            const mediaId = `m:${m.claim_id}:${m.url}`;
            if (!nodesMap.has(mediaId)) {
                nodesMap.set(mediaId, {
                    id: mediaId,
                    type: 'Media',
                    label: 'Media',
                    url: m.url,
                    phash: m.phash,
                    synthetic_probability: m.synthetic_probability ?? null,
                    cross_modal_similarity: m.cross_modal_similarity ?? null,
                });
                edgesList.push({
                    id: `msb-${m.claim_id}-${m.url}`,
                    source: `c:${m.claim_id}`,
                    target: mediaId,
                    type: 'SUPPORTED_BY',
                    label: '',
                });
                
                // also stick the media objects on the claim node for easy inspector access
                const cNode = nodesMap.get(`c:${m.claim_id}`);
                if (cNode) {
                    if (!cNode.media_items) cNode.media_items = [];
                    cNode.media_items.push(m);
                }
            }
        }

        // Stance edges between Claims
        for (const s of stanceRaw) {
            if (!s || !s.fromId || !s.toId || !s.type) continue;
            edgesList.push({
                id: `st-${s.fromId}-${s.toId}`,
                source: `c:${s.fromId}`,
                target: `c:${s.toId}`,
                type: s.type,
                similarity: s.similarity || 0,
                label: s.type.toLowerCase().replace(/_/g, ' '),
            });
        }

        const localNodes = Array.from(nodesMap.values());
        const localEdges = edgesList.filter(e => nodesMap.has(e.source) && nodesMap.has(e.target));
        
        localNodes.forEach(n => n.origin = 'internal');
        localEdges.forEach(e => e.origin = 'internal');

        let mergedNodes = [...localNodes];
        let mergedEdges = [...localEdges];

        const scope = req.query.scope || 'internal';
        if (scope === 'external' || scope === 'both') {
            try {
                const settings = await getSystemSettings(req.app.locals.pgPool);
                if (settings.EXTERNAL_B2B_API_URL && settings.EXTERNAL_B2B_API_KEY) {
                    const baseUrl = settings.EXTERNAL_B2B_API_URL.replace(/\/$/, '');
                    const fetchRes = await fetch(`${baseUrl}/graph/neighborhood/${encodeURIComponent(name)}?show_all=${showAll}&limit=${limit}&scope=internal`, {
                        headers: { 'Authorization': `Bearer ${settings.EXTERNAL_B2B_API_KEY}` }
                    });
                    if (fetchRes.ok) {
                        const extData = await fetchRes.json();
                        if (extData && extData.nodes && extData.edges) {
                            if (scope === 'external') {
                                mergedNodes = [];
                                mergedEdges = [];
                            }
                            extData.nodes.forEach(n => {
                                n.id = `${n.id}_ext`;
                                n.origin = 'external';
                                mergedNodes.push(n);
                            });
                            extData.edges.forEach(e => {
                                e.id = `${e.id}_ext`;
                                e.source = `${e.source}_ext`;
                                e.target = `${e.target}_ext`;
                                e.origin = 'external';
                                mergedEdges.push(e);
                            });
                            
                            if (scope === 'both') {
                                const intEntities = localNodes.filter(n => n.type === 'Entity');
                                intEntities.forEach(intE => {
                                    const extE = extData.nodes.find(e => e.id === `${intE.id}_ext`);
                                    if (extE) {
                                        mergedEdges.push({
                                            id: `same_as_${intE.id}`,
                                            source: intE.id,
                                            target: extE.id,
                                            type: 'SAME_AS',
                                            label: 'SAME AS',
                                            origin: 'system'
                                        });
                                    }
                                });
                            }
                        }
                    } else {
                        console.error('[External Graph API] Error:', fetchRes.statusText);
                    }
                }
            } catch (err) {
                console.error('[External Graph API] Fetch failed:', err.message);
            }
        }

        res.json({
            focal: focalRaw.name,
            nodes: mergedNodes,
            edges: mergedEdges,
        });
    } catch (e) {
        console.error('[neighborhood]', e);
        res.status(500).json({ error: String(e) });
    } finally {
        await session.close();
    }
});

module.exports = router;

