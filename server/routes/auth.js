const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || Buffer.byteLength(JWT_SECRET, 'utf8') < 32) {
    throw new Error('JWT_SECRET must be configured with at least 32 bytes before starting the API');
}
const PUBLIC_APP_ORIGIN = process.env.PUBLIC_APP_ORIGIN ||
    (process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).find(Boolean) ||
    (process.env.NODE_ENV === 'production' ? null : 'http://localhost:5173');

function requestToken(req) {
    const authorization = req.get('authorization');
    if (authorization !== undefined) {
        const match = /^Bearer ([^\s]+)$/i.exec(authorization);
        return match ? match[1] : null;
    }
    return typeof req.cookies?.token === 'string' ? req.cookies.token : null;
}

// ── Authentication Middleware ────────────────────────────────────────────────
const authenticateAdmin = async (req, res, next) => {
    const token = requestToken(req);
    if (!token) {
        return res.status(401).json({ error: 'Authentication required' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired authentication token' });
    }

    const userId = Number(decoded.id);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        return res.status(401).json({ error: 'Invalid authentication subject' });
    }

    try {
        const result = await req.app.locals.pgPool.query(
            'SELECT id, email, role FROM auth_users WHERE id = $1 AND is_active = TRUE',
            [userId]
        );
        if (!result.rows.length) {
            return res.status(401).json({ error: 'Account is inactive or no longer exists' });
        }

        const user = result.rows[0];
        req.user = { id: Number(user.id), email: user.email, role: user.role };
        return next();
    } catch (err) {
        console.error('[Authentication] User lookup failed:', err);
        return res.status(503).json({ error: 'Authentication service unavailable' });
    }
};

// Stricter middleware: requires a valid JWT AND role === 'admin'
const requireAdmin = (req, res, next) => {
    authenticateAdmin(req, res, () => {
        if (req.user?.role !== 'admin') {
            return res.status(403).json({ error: 'Forbidden: Admin access required' });
        }
        next();
    });
};

// ── 1. LOGIN ────────────────────────────────────────────────────────────────
// Validates credentials against PostgreSQL and issues HttpOnly JWT
router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const userRes = await pgClient.query(
                'SELECT id, email, password_hash, role FROM auth_users WHERE LOWER(email) = LOWER($1) AND is_active = TRUE',
                [email.trim()]
            );
            if (userRes.rows.length === 0) {
                return res.status(401).json({ error: 'Invalid email or password' });
            }

            const user = userRes.rows[0];
            const match = await bcrypt.compare(password, user.password_hash);

            if (!match) {
                return res.status(401).json({ error: 'Invalid email or password' });
            }

            // Issue JWT
            const token = jwt.sign(
                { id: user.id },
                JWT_SECRET,
                { expiresIn: '24h', algorithm: 'HS256' }
            );

            res.cookie('token', token, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax',
                maxAge: 24 * 60 * 60 * 1000 // 24 hours
            });

            res.json({ message: 'Logged in successfully', user: { id: user.id, email: user.email, role: user.role }, token });
        } finally {
            pgClient.release();
        }
    } catch (error) {
        console.error('Login error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// ── 2. LOGOUT ───────────────────────────────────────────────────────────────
router.post('/logout', (req, res) => {
    res.clearCookie('token', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax'
    });
    res.json({ message: 'Logged out successfully' });
});

// ── 3. GET CURRENT USER ─────────────────────────────────────────────────────
router.get('/me', authenticateAdmin, (req, res) => {
    res.json({ user: req.user });
});

router.get('/workspaces', authenticateAdmin, async (req, res) => {
    try {
        const query = req.user.role === 'admin'
            ? `SELECT p.id AS project_id, p.organization_id, o.name AS organization_name,
                      p.name AS project_name, 'admin' AS role
               FROM projects p
               JOIN organizations o ON o.id = p.organization_id
               ORDER BY o.name, p.name`
            : `SELECT p.id AS project_id, p.organization_id, o.name AS organization_name,
                      p.name AS project_name, COALESCE(om.role, pm.role) AS role
               FROM projects p
               JOIN organizations o ON o.id = p.organization_id
               LEFT JOIN organization_memberships om
                 ON om.organization_id = p.organization_id AND om.user_id = $1
               LEFT JOIN project_memberships pm
                 ON pm.project_id = p.id AND pm.user_id = $1
               WHERE om.role IN ('owner', 'admin') OR pm.user_id IS NOT NULL
               ORDER BY o.name, p.name`;
        const params = req.user.role === 'admin' ? [] : [req.user.id];
        const result = await req.app.locals.pgPool.query(query, params);
        res.json({ workspaces: result.rows });
    } catch (error) {
        console.error('[Auth API] Workspace listing failed:', error);
        res.status(500).json({ error: 'Failed to list workspaces' });
    }
});

router.get('/organizations', requireAdmin, async (req, res) => {
    try {
        const result = await req.app.locals.pgPool.query(
            'SELECT id, name FROM organizations ORDER BY name, id'
        );
        res.json({ organizations: result.rows });
    } catch (error) {
        console.error('[Auth API] Organization listing failed:', error);
        res.status(500).json({ error: 'Failed to list organizations' });
    }
});

router.post('/organizations', requireAdmin, async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > 200) {
        return res.status(400).json({ error: 'Organization name must contain 1 to 200 characters' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const organization = await client.query(
            `INSERT INTO organizations (name, created_by_user_id)
             VALUES ($1, $2) RETURNING id, name`,
            [name, req.user.id]
        );
        await client.query(
            `INSERT INTO organization_memberships (organization_id, user_id, role)
             VALUES ($1, $2, 'owner')`,
            [organization.rows[0].id, req.user.id]
        );
        await client.query('COMMIT');
        res.status(201).json(organization.rows[0]);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Organization creation failed:', error);
        res.status(500).json({ error: 'Failed to create organization' });
    } finally {
        client.release();
    }
});

router.post('/organizations/:organizationId/projects', requireAdmin, async (req, res) => {
    const organizationId = Number(req.params.organizationId);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!Number.isSafeInteger(organizationId) || organizationId <= 0 ||
        !name || name.length > 200) {
        return res.status(400).json({ error: 'A valid organization id and project name are required' });
    }

    try {
        const result = await req.app.locals.pgPool.query(
            `INSERT INTO projects (organization_id, name, created_by_user_id)
             VALUES ($1, $2, $3)
             RETURNING id, organization_id, name`,
            [organizationId, name, req.user.id]
        );
        res.status(201).json(result.rows[0]);
    } catch (error) {
        if (error.code === '23503') return res.status(404).json({ error: 'Organization not found' });
        if (error.code === '23505') return res.status(409).json({ error: 'Project name already exists in this organization' });
        console.error('[Auth API] Project creation failed:', error);
        res.status(500).json({ error: 'Failed to create project' });
    }
});

// ── 4. ADMIN GENERATE INVITE ────────────────────────────────────────────────
// Requires authentication to create a registration token
router.post('/invite', requireAdmin, async (req, res) => {
    try {
        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const projectId = req.body?.project_id === undefined
                ? null
                : Number(req.body.project_id);
            const projectRole = req.body?.project_role || 'analyst';
            if ((projectId !== null && (!Number.isSafeInteger(projectId) || projectId <= 0)) ||
                !['analyst', 'viewer'].includes(projectRole)) {
                return res.status(400).json({ error: 'Invalid project_id or project_role' });
            }
            let organizationId = null;
            if (projectId !== null) {
                const project = await pgClient.query(
                    'SELECT organization_id FROM projects WHERE id = $1',
                    [projectId]
                );
                if (!project.rows.length) return res.status(404).json({ error: 'Project not found' });
                organizationId = project.rows[0].organization_id;
            }

            const token = crypto.randomBytes(32).toString('hex');
            // Valid for 7 days
            const expiresAt = new Date();
            expiresAt.setDate(expiresAt.getDate() + 7);

            await pgClient.query(
                `INSERT INTO auth_invites
                    (token, expires_at, created_by_user_id, organization_id, project_id, project_role)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [token, expiresAt, req.user.id, organizationId, projectId, projectRole]
            );

            // Construct the signup link based on origin
            if (!PUBLIC_APP_ORIGIN) {
                throw new Error('PUBLIC_APP_ORIGIN or ALLOWED_ORIGINS must be configured');
            }
            const inviteLink = `${PUBLIC_APP_ORIGIN.replace(/\/+$/, '')}/signup?invite=${token}`;

            res.json({ message: 'Invite generated', token, link: inviteLink });
        } finally {
            pgClient.release();
        }
    } catch (error) {
        console.error('Invite error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

// ── 5. VERIFY INVITE (to show email field on load) ──────────────────────────
router.get('/verify-invite', async (req, res) => {
    const { token } = req.query;
    if (!token) return res.status(400).json({ error: 'Token required' });

    try {
        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const result = await pgClient.query('SELECT * FROM auth_invites WHERE token = $1 AND used = false AND expires_at > NOW()', [token]);
            if (result.rows.length === 0) {
                return res.status(400).json({ error: 'Invalid or expired invite token' });
            }
            res.json({ valid: true });
        } finally {
            pgClient.release();
        }
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ── 6. REGISTER ─────────────────────────────────────────────────────────────
// Consumes the invite token and creates the new user
router.post('/register', async (req, res) => {
    try {
        const { token, email, password } = req.body;
        if (!token || !email || !password) return res.status(400).json({ error: 'Missing fields' });

        const pgClient = await req.app.locals.pgPool.connect();
        try {
            await pgClient.query('BEGIN'); // Start transaction

            // 1. Validate invite
            const inviteRes = await pgClient.query(
                `SELECT id, organization_id, project_id, project_role
                 FROM auth_invites
                 WHERE token = $1 AND used = false AND expires_at > NOW()
                 FOR UPDATE`,
                [token]
            );
            if (inviteRes.rows.length === 0) {
                await pgClient.query('ROLLBACK');
                return res.status(400).json({ error: 'Invalid or expired invite' });
            }

            // 2. Hash new user's password
            const password_hash = await bcrypt.hash(password, 10);

            // Invitations never grant platform administration.
            const userRes = await pgClient.query(
                'INSERT INTO auth_users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id',
                [email.trim().toLowerCase(), password_hash, 'user']
            );
            const invite = inviteRes.rows[0];
            if (invite.project_id !== null) {
                await pgClient.query(
                    `INSERT INTO project_memberships (project_id, user_id, role)
                     VALUES ($1, $2, $3)`,
                    [invite.project_id, userRes.rows[0].id, invite.project_role]
                );
            }

            // 4. Mark invite as used
            await pgClient.query('UPDATE auth_invites SET used = true, email = $1 WHERE id = $2', [email, inviteRes.rows[0].id]);

            await pgClient.query('COMMIT');

            // Log them in immediately
            const user_id = userRes.rows[0].id;
            const jwtToken = jwt.sign({ id: user_id }, JWT_SECRET, { expiresIn: '24h', algorithm: 'HS256' });
            res.cookie('token', jwtToken, {
                httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax', maxAge: 24 * 60 * 60 * 1000
            });

            res.json({ message: 'Registration successful', token: jwtToken, role: 'user' });
        } catch (err) {
            await pgClient.query('ROLLBACK');
            throw err;
        } finally {
            pgClient.release();
        }
    } catch (error) {
        console.error('Registration error:', error);
        if (error.code === '23505') { // Postgres unique violation (email)
            return res.status(400).json({ error: 'Email already registered' });
        }
        res.status(500).json({ error: 'Internal server error' });
    }
});

// ── 7. CHANGE PASSWORD ──────────────────────────────────────────────────────
router.post('/change-password', authenticateAdmin, async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;
        if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Missing fields' });

        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const userRes = await pgClient.query('SELECT password_hash FROM auth_users WHERE id = $1', [req.user.id]);
            if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

            const match = await bcrypt.compare(currentPassword, userRes.rows[0].password_hash);
            if (!match) return res.status(400).json({ error: 'Incorrect current password' });

            const newHash = await bcrypt.hash(newPassword, 10);
            await pgClient.query('UPDATE auth_users SET password_hash = $1 WHERE id = $2', [newHash, req.user.id]);

            res.json({ message: 'Password updated successfully' });
        } finally {
            pgClient.release();
        }
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ── 8. PUBLIC REGISTER (No invite required, assigns 'user' role) ─────────────
router.post('/register-public', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) return res.status(400).json({ error: 'Missing fields' });

        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const password_hash = await bcrypt.hash(password, 10);

            // Assign standard 'user' role natively so they don't get Admin privileges
            const userRes = await pgClient.query(
                'INSERT INTO auth_users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id',
                [email.trim().toLowerCase(), password_hash, 'user']
            );

            const user_id = userRes.rows[0].id;
            const jwtToken = jwt.sign({ id: user_id }, JWT_SECRET, { expiresIn: '24h', algorithm: 'HS256' });
            
            res.cookie('token', jwtToken, {
                httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: process.env.NODE_ENV === 'production' ? 'none' : 'lax', maxAge: 24 * 60 * 60 * 1000
            });

            res.json({ message: 'Registration successful', token: jwtToken });
        } catch (err) {
            if (err.code === '23505') return res.status(400).json({ error: 'Email already registered' });
            throw err;
        } finally {
            pgClient.release();
        }
    } catch (error) {
        console.error('Public Registration error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

module.exports = {
    router,
    authenticateAdmin,
    requireAdmin,
    JWT_SECRET
};
