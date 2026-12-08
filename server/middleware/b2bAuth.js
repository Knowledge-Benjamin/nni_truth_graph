const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');

// Rate limiters based on B2B tier
const rateLimiters = {
    enterprise: rateLimit({
        windowMs: 60 * 1000, // 1 minute
        max: 5000, // 5000 requests per minute
        message: { error: 'Tier limit exceeded' }
    }),
    pro: rateLimit({
        windowMs: 60 * 1000, 
        max: 1000, 
        message: { error: 'Tier limit exceeded' }
    }),
    basic: rateLimit({
        windowMs: 60 * 1000,
        max: 100,
        message: { error: 'Tier limit exceeded' }
    })
};

// Middleware to authenticate B2B API Keys
const b2bAuth = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    const match = typeof authHeader === 'string' ? /^Bearer ([^\s]+)$/i.exec(authHeader) : null;
    if (!match) {
        return res.status(401).json({ error: 'Missing or malformed Authorization header' });
    }

    const token = match[1];
    if (token.length < 32) {
        return res.status(401).json({ error: 'Invalid token format' });
    }

    const [prefix, rawKey] = [token.slice(0, 8), token]; // Assuming token structure
    
    // Hash the incoming key to compare with DB
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');

    try {
        const client = await req.app.locals.pgPool.connect();
        try {
            const { rows } = await client.query(
                `SELECT k.user_id, k.tier, k.active, k.organization_id, k.project_id,
                        u.role
                 FROM api_keys k
                 JOIN auth_users u ON u.id = k.user_id
                 LEFT JOIN organization_memberships om
                   ON om.organization_id = k.organization_id AND om.user_id = k.user_id
                 LEFT JOIN project_memberships pm
                   ON pm.project_id = k.project_id AND pm.user_id = k.user_id
                 WHERE k.prefix = $1 AND k.api_key_hash = $2 AND k.active = TRUE
                   AND u.is_active = TRUE
                   AND k.organization_id IS NOT NULL AND k.project_id IS NOT NULL
                   AND (
                       u.role = 'admin'
                       OR om.role IN ('owner', 'admin')
                       OR pm.user_id IS NOT NULL
                   )`,
                [prefix, keyHash]
            );

            if (rows.length === 0) {
                return res.status(401).json({ error: 'Invalid, revoked, or unauthorized API key' });
            }

            req.b2bUser = {
                userId: rows[0].user_id,
                tier: rows[0].tier,
                organizationId: rows[0].organization_id,
                projectId: rows[0].project_id,
                isSystemAdmin: rows[0].role === 'admin',
            };
            
            // Apply dynamic rate limiting based on tier
            const limiter = rateLimiters[rows[0].tier] || rateLimiters.basic;
            return limiter(req, res, next);
            
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('[B2B Auth Error]', err);
        return res.status(500).json({ error: 'Internal Server Error during authentication' });
    }
};

module.exports = { b2bAuth, rateLimiters };
