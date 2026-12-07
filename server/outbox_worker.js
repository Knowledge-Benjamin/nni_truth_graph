require('dotenv').config();
const { Pool } = require('pg');
const neo4j = require('neo4j-driver');

function getReviewResolutionUpdate(decision) {
    if (decision === 'APPROVE') {
        return {
            sql: `
                UPDATE extracted_claims
                SET pipeline_stage = 'STAGE_6_DEDUP',
                    status = 'PROCESSING'
                WHERE id = $1
            `,
            pipelineStage: 'STAGE_6_DEDUP',
            status: 'PROCESSING'
        };
    }

    if (decision === 'REJECT') {
        return {
            sql: `
                UPDATE extracted_claims
                SET status = 'AUTO_REJECT'
                WHERE id = $1
            `,
            pipelineStage: null,
            status: 'AUTO_REJECT'
        };
    }

    if (decision === 'RETRACT') {
        return {
            sql: `
                UPDATE extracted_claims
                SET status = 'RETRACTED',
                    lifecycle = 'RETRACTED',
                    valid_until = CURRENT_TIMESTAMP
                WHERE id = $1
            `,
            pipelineStage: null,
            status: 'RETRACTED'
        };
    }

    throw new Error(`Unsupported graph review decision: ${decision}`);
}

const pgPool = new Pool({
    connectionString: process.env.DATABASE_URL
});

const POLL_INTERVAL_MS = 5000;
let neo4jDriver;

function getNeo4jDriver() {
    if (!neo4jDriver) {
        if (!process.env.NEO4J_URI || !process.env.NEO4J_USER || !process.env.NEO4J_PASSWORD) {
            throw new Error('Neo4j connection settings are required to process review decisions');
        }
        neo4jDriver = neo4j.driver(
            process.env.NEO4J_URI,
            neo4j.auth.basic(process.env.NEO4J_USER, process.env.NEO4J_PASSWORD)
        );
    }
    return neo4jDriver;
}

async function applyGraphReviewDecision(claimId, decision) {
    const lifecycle = decision === 'RETRACT' ? 'RETRACTED' : 'REJECTED';
    const driver = getNeo4jDriver();
    const session = driver.session();

    try {
        await session.executeWrite(async tx => {
            await tx.run(`
                MATCH (c:Claim {id: $claim_id})
                SET c.lifecycle = $lifecycle,
                    c.is_current = false,
                    c.valid_until = datetime()
                WITH c
                OPTIONAL MATCH (c)-[:HAS_SUBJECT]->(s:Entity)
                OPTIONAL MATCH (c)-[:HAS_OBJECT]->(o:Entity)
                OPTIONAL MATCH (s)-[r:PREDICATE]->(o)
                WHERE r.type = c.predicate
                  AND (
                      r.claim_id = c.id
                      OR (r.claim_id IS NULL AND (r.claim_key = c.claim_key OR r.claim_key IS NULL))
                  )
                SET r.is_current = false,
                    r.valid_until = datetime()
            `, { claim_id: String(claimId), lifecycle });

            if (decision === 'RETRACT') {
                await tx.run(`
                    MATCH (c:Claim {id: $claim_id})
                    MERGE (flag:RetractedFlag {claim_id: $claim_id})
                    MERGE (c)-[:RETRACTED]->(flag)
                `, { claim_id: String(claimId) });
            }
        });
    } finally {
        await session.close();
    }
}

async function processOutbox(pool = pgPool) {
    let client;
    let transactionOpen = false;

    try {
        client = await pool.connect();
        for (let processed = 0; processed < 10; processed += 1) {
            await client.query('BEGIN');
            transactionOpen = true;
            const { rows } = await client.query(`
                SELECT id, claim_id, decision, note
                FROM graph_outbox
                WHERE processed = FALSE
                ORDER BY created_at ASC
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            `);

            if (rows.length === 0) {
                await client.query('COMMIT');
                transactionOpen = false;
                break;
            }

            const { id, claim_id, decision, note } = rows[0];
            console.log(`[Outbox Worker] Processing review decision for claim ${claim_id}.`);

            const update = getReviewResolutionUpdate(decision);
            await client.query(update.sql, [claim_id]);

            if (decision === 'REJECT' || decision === 'RETRACT') {
                await applyGraphReviewDecision(claim_id, decision);
            }

            if (decision === 'RETRACT') {
                await client.query(`
                    UPDATE sources s
                    SET epistemic_trust_score = LEAST(
                            1.0, GREATEST(0.0, COALESCE(s.epistemic_trust_score, 0.5) - 0.05)
                        ),
                        trust_updated_at = CURRENT_TIMESTAMP
                    FROM extracted_claims ec
                    JOIN raw_articles ra ON ec.article_id = ra.id
                    JOIN raw_urls ru ON ra.url_id = ru.id
                    WHERE ec.id = $1 AND ru.source_id = s.id
                `, [claim_id]);
            }

            await client.query(
                'UPDATE graph_outbox SET processed = TRUE WHERE id = $1',
                [id]
            );
            await client.query('COMMIT');
            transactionOpen = false;

            if (decision === 'APPROVE') {
                console.log(`  -> Re-enqueued Claim ${claim_id} to Stage 6 for deduplication.`);
            } else {
                console.log(`  -> Applied ${decision} to Claim ${claim_id}.`);
            }
            if (note) console.log(`  -> Reviewer note: ${note}`);
        }
    } catch (err) {
        if (transactionOpen && client) {
            try {
                await client.query('ROLLBACK');
            } catch (rollbackError) {
                console.error('[Outbox Worker] Rollback failed:', rollbackError);
            }
        }
        console.error('[Outbox Worker] Failed to process review decision; event remains pending:', err);
    } finally {
        if (client) client.release();
    }
}

async function loop() {
    console.log(`[Outbox Worker] Started. Polling for dual-write transactions every ${POLL_INTERVAL_MS}ms...`);
    while (true) {
        await processOutbox();
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }
}

if (require.main === module) {
    process.on('SIGINT', async () => {
        console.log("\n[Outbox Worker] Shutting down...");
        if (neo4jDriver) await neo4jDriver.close();
        await pgPool.end();
        process.exit(0);
    });

    loop();
}

module.exports = {
    getReviewResolutionUpdate,
    applyGraphReviewDecision,
    processOutbox
};
