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

function invitationLink(token) {
    if (!PUBLIC_APP_ORIGIN) {
        throw new Error('PUBLIC_APP_ORIGIN or ALLOWED_ORIGINS must be configured');
    }
    return `${PUBLIC_APP_ORIGIN.replace(/\/+$/, '')}/signup?invite=${token}`;
}

function createInvitationToken() {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    return { token, expiresAt };
}

function normalizeEmail(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function validEmail(value) {
    return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function requireOrganizationManager(parameter = 'organizationId') {
    return async (req, res, next) => {
        const organizationId = Number(req.params[parameter]);
        if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
            return res.status(400).json({ error: 'A valid organization id is required' });
        }
        try {
            const result = await req.app.locals.pgPool.query(
                `SELECT om.role, o.status
                 FROM organization_memberships om
                 JOIN organizations o ON o.id = om.organization_id
                 WHERE om.organization_id = $1 AND om.user_id = $2`,
                [organizationId, req.user.id]
            );
            const role = result.rows[0]?.role;
            if (!['owner', 'admin'].includes(role)) {
                return res.status(403).json({ error: 'Organization owner or admin access required' });
            }
            if (result.rows[0].status !== 'active') {
                return res.status(423).json({ error: 'Organization is suspended or archived' });
            }
            req.organizationRole = role;
            return next();
        } catch (error) {
            console.error('[Auth API] Organization authorization failed:', error);
            return res.status(503).json({ error: 'Organization authorization service unavailable' });
        }
    };
}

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
        const query = `SELECT p.id AS project_id, p.organization_id, o.name AS organization_name,
                      p.name AS project_name, pm.role AS role
               FROM projects p
               JOIN organizations o ON o.id = p.organization_id
               LEFT JOIN project_memberships pm
                 ON pm.project_id = p.id AND pm.user_id = $1
               WHERE pm.user_id IS NOT NULL AND o.status = 'active'
               ORDER BY o.name, p.name`;
        const result = await req.app.locals.pgPool.query(query, [req.user.id]);
        res.json({ workspaces: result.rows });
    } catch (error) {
        console.error('[Auth API] Workspace listing failed:', error);
        res.status(500).json({ error: 'Failed to list workspaces' });
    }
});

router.get('/organizations', authenticateAdmin, async (req, res) => {
    try {
        const summary = `
            o.status, o.created_at, o.suspended_at, o.archived_at, o.updated_at,
            (SELECT COUNT(*)::integer FROM projects p
             WHERE p.organization_id = o.id) AS project_count,
            (SELECT COUNT(DISTINCT om.user_id)::integer FROM organization_memberships om
             WHERE om.organization_id = o.id) AS member_count,
            (SELECT string_agg(u.email, ', ' ORDER BY LOWER(u.email))
             FROM organization_memberships om
             JOIN auth_users u ON u.id = om.user_id
             WHERE om.organization_id = o.id AND om.role = 'owner') AS owner_emails,
            (SELECT COUNT(*)::integer FROM investigations i
             WHERE i.organization_id = o.id) AS investigation_count`;
        const result = req.user.role === 'admin'
            ? await req.app.locals.pgPool.query(
                `SELECT o.id, o.name, om.role, ${summary}
                 FROM organizations o
                 LEFT JOIN organization_memberships om
                   ON om.organization_id = o.id AND om.user_id = $1
                 ORDER BY o.name, o.id`,
                [req.user.id]
            )
            : await req.app.locals.pgPool.query(
                `SELECT o.id, o.name, om.role, ${summary}
                 FROM organizations o
                 JOIN organization_memberships om ON om.organization_id = o.id
                 WHERE om.user_id = $1
                 ORDER BY o.name, o.id`,
                [req.user.id]
            );
        res.json({ organizations: result.rows });
    } catch (error) {
        console.error('[Auth API] Organization listing failed:', error);
        res.status(500).json({ error: 'Failed to list organizations' });
    }
});

router.patch('/platform/organizations/:organizationId/status', requireAdmin, async (req, res) => {
    const organizationId = Number(req.params.organizationId);
    const status = req.body?.status;
    if (!Number.isSafeInteger(organizationId) || organizationId <= 0 ||
        !['active', 'suspended', 'archived'].includes(status)) {
        return res.status(400).json({ error: 'A valid organization id and lifecycle status are required' });
    }

    let client;
    try {
        client = await req.app.locals.pgPool.connect();
        await client.query('BEGIN');
        const organization = await client.query(
            'SELECT id, status FROM organizations WHERE id = $1 FOR UPDATE',
            [organizationId]
        );
        if (!organization.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Organization not found' });
        }

        let pausedInvestigations = 0;
        if (status !== 'active') {
            const paused = await client.query(
                `UPDATE investigations SET status = 'PAUSED'
                 WHERE organization_id = $1 AND status = 'ACTIVE'`,
                [organizationId]
            );
            pausedInvestigations = paused.rowCount;
            await client.query(
                `UPDATE auth_invites SET revoked_at = NOW()
                 WHERE organization_id = $1 AND used = FALSE AND revoked_at IS NULL`,
                [organizationId]
            );
        }

        const updated = await client.query(
            `UPDATE organizations
             SET status = $2,
                 suspended_at = CASE WHEN $2 = 'suspended'
                     THEN COALESCE(suspended_at, NOW()) ELSE NULL END,
                 archived_at = CASE WHEN $2 = 'archived'
                     THEN COALESCE(archived_at, NOW()) ELSE NULL END,
                 updated_at = NOW()
             WHERE id = $1
             RETURNING id, name, status, suspended_at, archived_at, updated_at`,
            [organizationId, status]
        );
        await client.query('COMMIT');
        res.json({
            organization: updated.rows[0],
            paused_investigations: pausedInvestigations,
        });
    } catch (error) {
        if (client) await client.query('ROLLBACK');
        console.error('[Auth API] Organization lifecycle update failed:', error);
        res.status(500).json({ error: 'Failed to update organization status' });
    } finally {
        client?.release();
    }
});

router.get('/platform/owner-invitations', requireAdmin, async (req, res) => {
    try {
        const result = await req.app.locals.pgPool.query(
            `SELECT i.id, i.token, i.email, i.expires_at, i.created_at,
                    o.id AS organization_id, o.name AS organization_name
             FROM auth_invites i
             JOIN organizations o ON o.id = i.organization_id
             WHERE i.created_by_user_id = $1 AND i.organization_role = 'owner'
               AND i.project_id IS NULL AND i.used = FALSE
               AND i.revoked_at IS NULL AND i.expires_at > NOW()
             ORDER BY i.created_at DESC`,
            [req.user.id]
        );
        res.json({
            invitations: result.rows.map(({ token, ...invite }) => ({
                ...invite,
                link: invitationLink(token),
            })),
        });
    } catch (error) {
        console.error('[Auth API] Platform owner invitation listing failed:', error);
        res.status(500).json({ error: 'Failed to list pending owner invitations' });
    }
});

router.post('/organizations', requireAdmin, async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const ownerEmail = normalizeEmail(req.body?.owner_email);
    if (!name || name.length > 200 || !validEmail(ownerEmail)) {
        return res.status(400).json({
            error: 'An organization name (1 to 200 characters) and a valid first-owner email are required',
        });
    }
    if (!PUBLIC_APP_ORIGIN) {
        return res.status(503).json({ error: 'Invitation links are not configured' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        const { token, expiresAt } = createInvitationToken();
        await client.query('BEGIN');
        const organization = await client.query(
            `INSERT INTO organizations (name, created_by_user_id)
             VALUES ($1, $2) RETURNING id, name`,
            [name, req.user.id]
        );
        const invite = await client.query(
             `INSERT INTO auth_invites
                 (token, email, expires_at, created_by_user_id, organization_id,
                  project_id, project_role, organization_role)
              VALUES ($1, $2, $3, $4, $5, NULL, NULL, 'owner')
              RETURNING id`,
             [token, ownerEmail, expiresAt, req.user.id, organization.rows[0].id]
        );
        await client.query('COMMIT');
        res.status(201).json({
             ...organization.rows[0],
             owner_email: ownerEmail,
             owner_invite_id: invite.rows[0].id,
             invite_link: invitationLink(token),
        });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Organization creation failed:', error);
        res.status(500).json({ error: 'Failed to create organization' });
    } finally {
        client.release();
    }
});

router.get('/organizations/:organizationId/members', authenticateAdmin,
    requireOrganizationManager(), async (req, res) => {
        const organizationId = Number(req.params.organizationId);
        try {
            const result = await req.app.locals.pgPool.query(
                `SELECT u.id AS user_id, u.email, om.role, om.created_at
                 FROM organization_memberships om
                 JOIN auth_users u ON u.id = om.user_id
                 WHERE om.organization_id = $1
                 ORDER BY CASE om.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                          LOWER(u.email)`,
                [organizationId]
            );
            res.json({ members: result.rows });
        } catch (error) {
            console.error('[Auth API] Organization member listing failed:', error);
            res.status(500).json({ error: 'Failed to list organization members' });
        }
    });

router.get('/organizations/:organizationId/projects', authenticateAdmin,
    requireOrganizationManager(), async (req, res) => {
        const organizationId = Number(req.params.organizationId);
        try {
            const result = await req.app.locals.pgPool.query(
                `SELECT p.id, p.organization_id, p.name,
                        pm.role AS project_role
                 FROM projects p
                 LEFT JOIN project_memberships pm
                   ON pm.project_id = p.id AND pm.user_id = $2
                 WHERE p.organization_id = $1
                 ORDER BY p.name, p.id`,
                [organizationId, req.user.id]
            );
            res.json({ projects: result.rows });
        } catch (error) {
            console.error('[Auth API] Organization project listing failed:', error);
            res.status(500).json({ error: 'Failed to list organization projects' });
        }
    });

router.get('/organizations/:organizationId/invitations', authenticateAdmin,
    requireOrganizationManager(), async (req, res) => {
        const organizationId = Number(req.params.organizationId);
        try {
            const result = await req.app.locals.pgPool.query(
                `SELECT i.id, i.token, i.email, i.organization_role, i.project_role,
                        i.project_id, p.name AS project_name, i.expires_at, i.created_at
                 FROM auth_invites i
                 LEFT JOIN projects p ON p.id = i.project_id
                 WHERE i.organization_id = $1 AND i.used = FALSE
                   AND i.revoked_at IS NULL AND i.expires_at > NOW()
                 ORDER BY i.created_at DESC`,
                [organizationId]
            );
            res.json({
                invitations: result.rows.map(({ token, ...invite }) => ({
                    ...invite,
                    link: invitationLink(token),
                })),
            });
        } catch (error) {
            console.error('[Auth API] Organization invitation listing failed:', error);
            res.status(500).json({ error: 'Failed to list pending invitations' });
        }
    });

router.patch('/organizations/:organizationId/members/:userId', authenticateAdmin,
    requireOrganizationManager(), async (req, res) => {
        const organizationId = Number(req.params.organizationId);
        const targetUserId = Number(req.params.userId);
        const role = req.body?.role;
        if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0 ||
            !['owner', 'admin', 'member'].includes(role)) {
            return res.status(400).json({ error: 'A valid user id and organization role are required' });
        }
        if (role === 'owner' && req.organizationRole !== 'owner') {
            return res.status(403).json({ error: 'Only an organization owner can appoint another owner' });
        }
        if (role === 'admin' && req.organizationRole !== 'owner') {
            return res.status(403).json({ error: 'Only an organization owner can appoint an admin' });
        }

        const client = await req.app.locals.pgPool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
            const current = await client.query(
                `SELECT role FROM organization_memberships
                 WHERE organization_id = $1 AND user_id = $2 FOR UPDATE`,
                [organizationId, targetUserId]
            );
            if (!current.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Organization member not found' });
            }
            if (current.rows[0].role === 'owner' && role !== 'owner' &&
                req.organizationRole !== 'owner') {
                await client.query('ROLLBACK');
                return res.status(403).json({ error: 'Only an organization owner can change an owner role' });
            }
            if (current.rows[0].role === 'admin' && role !== 'admin' &&
                req.organizationRole !== 'owner') {
                await client.query('ROLLBACK');
                return res.status(403).json({ error: 'Only an organization owner can change an admin role' });
            }
            if (current.rows[0].role === 'owner' && role !== 'owner') {
                const owners = await client.query(
                    `SELECT COUNT(*)::integer AS count FROM organization_memberships
                     WHERE organization_id = $1 AND role = 'owner'`,
                    [organizationId]
                );
                if (owners.rows[0].count <= 1) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: 'An organization must always have at least one owner' });
                }
            }
            await client.query(
                `UPDATE organization_memberships SET role = $1
                 WHERE organization_id = $2 AND user_id = $3`,
                [role, organizationId, targetUserId]
            );
            await client.query('COMMIT');
            res.json({ message: 'Organization role updated', role });
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('[Auth API] Organization role update failed:', error);
            res.status(500).json({ error: 'Failed to update organization role' });
        } finally {
            client.release();
        }
    });

router.delete('/organizations/:organizationId/members/:userId', authenticateAdmin,
    requireOrganizationManager(), async (req, res) => {
        const organizationId = Number(req.params.organizationId);
        const targetUserId = Number(req.params.userId);
        if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
            return res.status(400).json({ error: 'A valid user id is required' });
        }

        const client = await req.app.locals.pgPool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT id FROM organizations WHERE id = $1 FOR UPDATE', [organizationId]);
            const current = await client.query(
                `SELECT role FROM organization_memberships
                 WHERE organization_id = $1 AND user_id = $2 FOR UPDATE`,
                [organizationId, targetUserId]
            );
            if (!current.rows.length) {
                await client.query('ROLLBACK');
                return res.status(404).json({ error: 'Organization member not found' });
            }
            const targetRole = current.rows[0].role;
            if (targetRole === 'owner' && req.organizationRole !== 'owner') {
                await client.query('ROLLBACK');
                return res.status(403).json({ error: 'Only an organization owner can remove an owner' });
            }
            if (targetRole !== 'member' && req.organizationRole !== 'owner') {
                await client.query('ROLLBACK');
                return res.status(403).json({ error: 'Only an organization owner can remove an admin' });
            }
            if (targetRole === 'owner') {
                const owners = await client.query(
                    `SELECT COUNT(*)::integer AS count FROM organization_memberships
                     WHERE organization_id = $1 AND role = 'owner'`,
                    [organizationId]
                );
                if (owners.rows[0].count <= 1) {
                    await client.query('ROLLBACK');
                    return res.status(409).json({ error: 'An organization must always have at least one owner' });
                }
            }
            await client.query(
                `DELETE FROM project_memberships pm USING projects p
                 WHERE pm.project_id = p.id AND p.organization_id = $1 AND pm.user_id = $2`,
                [organizationId, targetUserId]
            );
            await client.query(
                'DELETE FROM organization_memberships WHERE organization_id = $1 AND user_id = $2',
                [organizationId, targetUserId]
            );
            await client.query('COMMIT');
            res.json({ message: 'Member removed from organization' });
        } catch (error) {
            await client.query('ROLLBACK');
            console.error('[Auth API] Organization member removal failed:', error);
            res.status(500).json({ error: 'Failed to remove organization member' });
        } finally {
            client.release();
        }
    });

router.post('/organizations/:organizationId/projects', authenticateAdmin,
    requireOrganizationManager(), async (req, res) => {
    const organizationId = Number(req.params.organizationId);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!Number.isSafeInteger(organizationId) || organizationId <= 0 ||
        !name || name.length > 200) {
        return res.status(400).json({ error: 'A valid organization id and project name are required' });
    }

    try {
        const client = await req.app.locals.pgPool.connect();
        let result;
        try {
            await client.query('BEGIN');
            result = await client.query(
            `INSERT INTO projects (organization_id, name, created_by_user_id)
             VALUES ($1, $2, $3)
             RETURNING id, organization_id, name`,
            [organizationId, name, req.user.id]
            );
            await client.query(
                `INSERT INTO project_memberships (project_id, user_id, role)
                 VALUES ($1, $2, 'manager')`,
                [result.rows[0].id, req.user.id]
            );
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }
        res.status(201).json(result.rows[0]);
    } catch (error) {
        if (error.code === '23503') return res.status(404).json({ error: 'Organization not found' });
        if (error.code === '23505') return res.status(409).json({ error: 'Project name already exists in this organization' });
        console.error('[Auth API] Project creation failed:', error);
        res.status(500).json({ error: 'Failed to create project' });
    }
});

router.get('/projects/:projectId/members', authenticateAdmin, async (req, res) => {
    const projectId = Number(req.params.projectId);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) {
        return res.status(400).json({ error: 'A valid project id is required' });
    }

    try {
        const project = await req.app.locals.pgPool.query(
            `SELECT p.organization_id, o.status AS organization_status,
                    om.role AS organization_role,
                    requester.role AS project_role
             FROM projects p
             JOIN organizations o ON o.id = p.organization_id
             LEFT JOIN organization_memberships om
               ON om.organization_id = p.organization_id AND om.user_id = $2
             LEFT JOIN project_memberships requester
               ON requester.project_id = p.id AND requester.user_id = $2
             WHERE p.id = $1`,
            [projectId, req.user.id]
        );
        if (!project.rows.length) return res.status(404).json({ error: 'Project not found' });
        const access = project.rows[0];
        if (access.organization_status !== 'active') {
            return res.status(423).json({ error: 'Organization is suspended or archived' });
        }
        if (!['owner', 'admin'].includes(access.organization_role) &&
            access.project_role !== 'manager') {
            return res.status(403).json({ error: 'Project manager access required' });
        }
        const members = await req.app.locals.pgPool.query(
            `SELECT u.id AS user_id, u.email, pm.role, pm.created_at
             FROM project_memberships pm
             JOIN auth_users u ON u.id = pm.user_id
             WHERE pm.project_id = $1
             ORDER BY CASE pm.role WHEN 'manager' THEN 0 WHEN 'analyst' THEN 1 ELSE 2 END,
                      LOWER(u.email)`,
            [projectId]
        );
        res.json({ members: members.rows });
    } catch (error) {
        console.error('[Auth API] Project member listing failed:', error);
        res.status(500).json({ error: 'Failed to list project members' });
    }
});

router.get('/projects/:projectId/invitations', authenticateAdmin, async (req, res) => {
    const projectId = Number(req.params.projectId);
    if (!Number.isSafeInteger(projectId) || projectId <= 0) {
        return res.status(400).json({ error: 'A valid project id is required' });
    }

    try {
        const access = await req.app.locals.pgPool.query(
            `SELECT p.organization_id, o.status AS organization_status,
                    om.role AS organization_role,
                    pm.role AS project_role
             FROM projects p
             JOIN organizations o ON o.id = p.organization_id
             LEFT JOIN organization_memberships om
               ON om.organization_id = p.organization_id AND om.user_id = $2
             LEFT JOIN project_memberships pm
               ON pm.project_id = p.id AND pm.user_id = $2
             WHERE p.id = $1`,
            [projectId, req.user.id]
        );
        if (!access.rows.length) return res.status(404).json({ error: 'Project not found' });
        const role = access.rows[0];
        if (role.organization_status !== 'active') {
            return res.status(423).json({ error: 'Organization is suspended or archived' });
        }
        if (!['owner', 'admin'].includes(role.organization_role) &&
            role.project_role !== 'manager') {
            return res.status(403).json({ error: 'Project manager access required' });
        }
        const result = await req.app.locals.pgPool.query(
            `SELECT i.id, i.token, i.email, i.organization_role, i.project_role,
                    i.project_id, p.name AS project_name, i.expires_at, i.created_at
             FROM auth_invites i
             JOIN projects p ON p.id = i.project_id
             WHERE i.project_id = $1 AND i.used = FALSE
               AND i.revoked_at IS NULL AND i.expires_at > NOW()
             ORDER BY i.created_at DESC`,
            [projectId]
        );
        res.json({
            invitations: result.rows.map(({ token, ...invite }) => ({
                ...invite,
                link: invitationLink(token),
            })),
        });
    } catch (error) {
        console.error('[Auth API] Project invitation listing failed:', error);
        res.status(500).json({ error: 'Failed to list pending project invitations' });
    }
});

router.post('/projects/:projectId/members', authenticateAdmin, async (req, res) => {
    const projectId = Number(req.params.projectId);
    const targetUserId = Number(req.body?.user_id);
    const role = req.body?.role;
    if (!Number.isSafeInteger(projectId) || projectId <= 0 ||
        !Number.isSafeInteger(targetUserId) || targetUserId <= 0 ||
        !['manager', 'analyst', 'viewer'].includes(role)) {
        return res.status(400).json({ error: 'Valid project, organization member, and project role are required' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const project = await client.query(
            `SELECT p.organization_id, o.status AS organization_status,
                    om.role AS organization_role,
                    requester.role AS project_role
             FROM projects p
             JOIN organizations o ON o.id = p.organization_id
             LEFT JOIN organization_memberships om
               ON om.organization_id = p.organization_id AND om.user_id = $2
             LEFT JOIN project_memberships requester
               ON requester.project_id = p.id AND requester.user_id = $2
             WHERE p.id = $1 FOR UPDATE OF p`,
            [projectId, req.user.id]
        );
        if (!project.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Project not found' });
        }
        const access = project.rows[0];
        if (access.organization_status !== 'active') {
            await client.query('ROLLBACK');
            return res.status(423).json({ error: 'Organization is suspended or archived' });
        }
        const orgManager = ['owner', 'admin'].includes(access.organization_role);
        const projectManager = access.project_role === 'manager';
        if (!orgManager && !projectManager) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Project manager access required' });
        }
        if (role === 'manager' && !orgManager) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Only an organization owner or admin can appoint project managers' });
        }
        const target = await client.query(
            `SELECT 1 FROM organization_memberships
             WHERE organization_id = $1 AND user_id = $2`,
            [access.organization_id, targetUserId]
        );
        if (!target.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Add this person to the organization before assigning a project' });
        }
        const existing = await client.query(
            `SELECT role FROM project_memberships
             WHERE project_id = $1 AND user_id = $2 FOR UPDATE`,
            [projectId, targetUserId]
        );
        if (existing.rows[0]?.role === 'manager' && role !== 'manager') {
            const managers = await client.query(
                `SELECT COUNT(*)::integer AS count FROM project_memberships
                 WHERE project_id = $1 AND role = 'manager'`,
                [projectId]
            );
            if (managers.rows[0].count <= 1) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'A project must always have at least one manager' });
            }
        }
        const member = await client.query(
            `INSERT INTO project_memberships (project_id, user_id, role)
             VALUES ($1, $2, $3)
             ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role
             RETURNING project_id, user_id, role`,
            [projectId, targetUserId, role]
        );
        await client.query('COMMIT');
        res.status(201).json(member.rows[0]);
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Project member assignment failed:', error);
        res.status(500).json({ error: 'Failed to assign project member' });
    } finally {
        client.release();
    }
});

router.patch('/projects/:projectId/members/:userId', authenticateAdmin, async (req, res) => {
    const projectId = Number(req.params.projectId);
    const targetUserId = Number(req.params.userId);
    const role = req.body?.role;
    if (!Number.isSafeInteger(projectId) || projectId <= 0 ||
        !Number.isSafeInteger(targetUserId) || targetUserId <= 0 ||
        !['manager', 'analyst', 'viewer'].includes(role)) {
        return res.status(400).json({ error: 'Valid project, user, and project role are required' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const project = await client.query(
            `SELECT p.organization_id, o.status AS organization_status,
                    om.role AS organization_role,
                    requester.role AS project_role
             FROM projects p
             JOIN organizations o ON o.id = p.organization_id
             LEFT JOIN organization_memberships om
               ON om.organization_id = p.organization_id AND om.user_id = $2
             LEFT JOIN project_memberships requester
               ON requester.project_id = p.id AND requester.user_id = $2
             WHERE p.id = $1 FOR UPDATE OF p`,
            [projectId, req.user.id]
        );
        if (!project.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Project not found' });
        }
        const access = project.rows[0];
        if (access.organization_status !== 'active') {
            await client.query('ROLLBACK');
            return res.status(423).json({ error: 'Organization is suspended or archived' });
        }
        const orgManager = ['owner', 'admin'].includes(access.organization_role);
        const projectManager = access.project_role === 'manager';
        if (!orgManager && !projectManager) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Project manager access required' });
        }
        if (role === 'manager' && !orgManager) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Only an organization owner or admin can appoint project managers' });
        }
        const target = await client.query(
            `SELECT role FROM project_memberships
             WHERE project_id = $1 AND user_id = $2 FOR UPDATE`,
            [projectId, targetUserId]
        );
        if (!target.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Project member not found' });
        }
        if (target.rows[0].role === 'manager' && role !== 'manager') {
            const managers = await client.query(
                `SELECT COUNT(*)::integer AS count FROM project_memberships
                 WHERE project_id = $1 AND role = 'manager'`,
                [projectId]
            );
            if (managers.rows[0].count <= 1) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'A project must always have at least one manager' });
            }
        }
        await client.query(
            `UPDATE project_memberships SET role = $1
             WHERE project_id = $2 AND user_id = $3`,
            [role, projectId, targetUserId]
        );
        await client.query('COMMIT');
        res.json({ message: 'Project role updated', role });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Project role update failed:', error);
        res.status(500).json({ error: 'Failed to update project role' });
    } finally {
        client.release();
    }
});

router.delete('/projects/:projectId/members/:userId', authenticateAdmin, async (req, res) => {
    const projectId = Number(req.params.projectId);
    const targetUserId = Number(req.params.userId);
    if (!Number.isSafeInteger(projectId) || projectId <= 0 ||
        !Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({ error: 'Valid project and user ids are required' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const project = await client.query(
            `SELECT p.organization_id, o.status AS organization_status,
                    om.role AS organization_role,
                    requester.role AS project_role
             FROM projects p
             JOIN organizations o ON o.id = p.organization_id
             LEFT JOIN organization_memberships om
               ON om.organization_id = p.organization_id AND om.user_id = $2
             LEFT JOIN project_memberships requester
               ON requester.project_id = p.id AND requester.user_id = $2
             WHERE p.id = $1 FOR UPDATE OF p`,
            [projectId, req.user.id]
        );
        if (!project.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Project not found' });
        }
        const access = project.rows[0];
        if (access.organization_status !== 'active') {
            await client.query('ROLLBACK');
            return res.status(423).json({ error: 'Organization is suspended or archived' });
        }
        if (!['owner', 'admin'].includes(access.organization_role) &&
            access.project_role !== 'manager') {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Project manager access required' });
        }
        const target = await client.query(
            `SELECT role FROM project_memberships
             WHERE project_id = $1 AND user_id = $2 FOR UPDATE`,
            [projectId, targetUserId]
        );
        if (!target.rows.length) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Project member not found' });
        }
        if (target.rows[0].role === 'manager') {
            const managers = await client.query(
                `SELECT COUNT(*)::integer AS count FROM project_memberships
                 WHERE project_id = $1 AND role = 'manager'`,
                [projectId]
            );
            if (managers.rows[0].count <= 1) {
                await client.query('ROLLBACK');
                return res.status(409).json({ error: 'A project must always have at least one manager' });
            }
        }
        await client.query(
            'DELETE FROM project_memberships WHERE project_id = $1 AND user_id = $2',
            [projectId, targetUserId]
        );
        await client.query('COMMIT');
        res.json({ message: 'Member removed from project' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Project member removal failed:', error);
        res.status(500).json({ error: 'Failed to remove project member' });
    } finally {
        client.release();
    }
});

router.delete('/invitations/:invitationId', authenticateAdmin, async (req, res) => {
    const invitationId = Number(req.params.invitationId);
    if (!Number.isSafeInteger(invitationId) || invitationId <= 0) {
        return res.status(400).json({ error: 'A valid invitation id is required' });
    }

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `SELECT id, organization_id, project_id, organization_role,
                    created_by_user_id, used, revoked_at
             FROM auth_invites WHERE id = $1 FOR UPDATE`,
            [invitationId]
        );
        const invite = result.rows[0];
        if (!invite) {
            await client.query('ROLLBACK');
            return res.status(404).json({ error: 'Invitation not found' });
        }
        if (invite.used || invite.revoked_at) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'Invitation has already been used or revoked' });
        }

        let allowed = false;
        if (!allowed && invite.organization_id !== null) {
            const organizationMembership = await client.query(
                `SELECT role FROM organization_memberships
                 WHERE organization_id = $1 AND user_id = $2`,
                [invite.organization_id, req.user.id]
            );
            allowed = ['owner', 'admin'].includes(organizationMembership.rows[0]?.role);
        }
        if (!allowed && invite.project_id !== null) {
            const projectMembership = await client.query(
                `SELECT role FROM project_memberships
                 WHERE project_id = $1 AND user_id = $2`,
                [invite.project_id, req.user.id]
            );
            allowed = projectMembership.rows[0]?.role === 'manager';
        }
        if (!allowed && req.user.role === 'admin' &&
            invite.organization_role === 'owner' && invite.project_id === null &&
            Number(invite.created_by_user_id) === req.user.id) {
            allowed = true;
        }
        if (!allowed) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'Organization or project manager access required' });
        }

        await client.query(
            'UPDATE auth_invites SET revoked_at = NOW() WHERE id = $1',
            [invitationId]
        );
        await client.query('COMMIT');
        res.json({ message: 'Invitation revoked' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Invitation revocation failed:', error);
        res.status(500).json({ error: 'Failed to revoke invitation' });
    } finally {
        client.release();
    }
});

router.post('/invite', authenticateAdmin, async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const organizationId = Number(req.body?.organization_id);
    const projectId = req.body?.project_id == null || req.body.project_id === ''
        ? null
        : Number(req.body.project_id);
    const organizationRole = req.body?.organization_role || 'member';
    const projectRole = req.body?.project_role || null;
    if (!validEmail(email) ||
        !Number.isSafeInteger(organizationId) || organizationId <= 0 ||
        (projectId !== null && (!Number.isSafeInteger(projectId) || projectId <= 0)) ||
        !['owner', 'admin', 'member'].includes(organizationRole) ||
        (projectRole !== null && !['manager', 'analyst', 'viewer'].includes(projectRole)) ||
        ((projectId === null) !== (projectRole === null))) {
        return res.status(400).json({ error: 'Valid email, organization, and matching access roles are required' });
    }

    if (!PUBLIC_APP_ORIGIN) {
        console.error('[Auth API] Invitation creation failed: PUBLIC_APP_ORIGIN or ALLOWED_ORIGINS must be configured');
        return res.status(503).json({ error: 'Invitation links are not configured' });
    }

    try {
        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const membership = (await pgClient.query(
                `SELECT om.role, o.status
                 FROM organizations o
                 LEFT JOIN organization_memberships om
                   ON om.organization_id = o.id AND om.user_id = $2
                 WHERE o.id = $1`,
                [organizationId, req.user.id]
            )).rows[0];
            if (!membership) return res.status(404).json({ error: 'Organization not found' });
            let project = null;
            if (projectId !== null) {
                project = (await pgClient.query(
                    `SELECT p.organization_id, o.status,
                            pm.role AS project_role
                     FROM projects p
                     JOIN organizations o ON o.id = p.organization_id
                     LEFT JOIN project_memberships pm
                       ON pm.project_id = p.id AND pm.user_id = $2
                     WHERE p.id = $1`,
                    [projectId, req.user.id]
                )).rows[0];
                if (!project || Number(project.organization_id) !== organizationId) {
                    return res.status(404).json({ error: 'Project not found in this organization' });
                }
            }

            if (membership.status !== 'active' || (project && project.status !== 'active')) {
                return res.status(423).json({ error: 'Organization is suspended or archived' });
            }
            const orgManager = ['owner', 'admin'].includes(membership?.role);
            const projectManager = project?.project_role === 'manager';
            if (!orgManager && !projectManager) {
                return res.status(403).json({ error: 'Organization or project manager access required' });
            }
            if (organizationRole === 'owner' && membership?.role !== 'owner') {
                return res.status(403).json({ error: 'Only an organization owner can invite another owner' });
            }
            if (organizationRole === 'admin' && membership?.role !== 'owner') {
                return res.status(403).json({ error: 'Only an organization owner can invite an admin' });
            }
            if (projectManager && !orgManager &&
                (projectId === null || !['member'].includes(organizationRole) ||
                    !['analyst', 'viewer'].includes(projectRole))) {
                return res.status(403).json({ error: 'Project managers can invite analysts or viewers to their project' });
            }

            const { token, expiresAt } = createInvitationToken();
            const result = await pgClient.query(
                `INSERT INTO auth_invites
                    (token, email, expires_at, created_by_user_id, organization_id,
                     project_id, project_role, organization_role)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                 RETURNING id`,
                [token, email, expiresAt, req.user.id, organizationId, projectId, projectRole, organizationRole]
            );
            return res.status(201).json({
                message: 'Invitation link created',
                invite_id: result.rows[0].id,
                email,
                link: invitationLink(token),
            });
        } finally {
            pgClient.release();
        }
    } catch (error) {
        console.error('[Auth API] Invitation creation failed:', error);
        res.status(500).json({ error: 'Failed to create invitation link' });
    }
});

// ── 5. VERIFY INVITE (to show email field on load) ──────────────────────────
router.get('/verify-invite', async (req, res) => {
    const { token } = req.query;
    if (!token) return res.status(400).json({ error: 'Token required' });

    try {
        const pgClient = await req.app.locals.pgPool.connect();
        try {
            const result = await pgClient.query(
                `SELECT i.email, i.organization_role, i.project_id, i.project_role,
                        o.name AS organization_name, p.name AS project_name
                 FROM auth_invites i
                 JOIN organizations o
                   ON o.id = i.organization_id AND o.status = 'active'
                 LEFT JOIN projects p ON p.id = i.project_id
                 WHERE i.token = $1 AND i.used = FALSE
                   AND i.revoked_at IS NULL AND i.expires_at > NOW()`,
                [token]
            );
            if (result.rows.length === 0) {
                return res.status(400).json({ error: 'Invalid or expired invite token' });
            }
            res.json({ valid: true, invitation: result.rows[0] });
        } finally {
            pgClient.release();
        }
    } catch (error) {
        console.error('[Auth API] Invitation verification failed:', error);
        res.status(500).json({ error: 'Server error' });
    }
});

router.post('/accept-invite', authenticateAdmin, async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!token) return res.status(400).json({ error: 'Invitation token is required' });

    const client = await req.app.locals.pgPool.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `SELECT i.id, i.email, i.organization_id, i.organization_role,
                    i.project_id, i.project_role
             FROM auth_invites i
             WHERE i.token = $1 AND i.used = FALSE AND i.revoked_at IS NULL AND i.expires_at > NOW()
               AND EXISTS (
                   SELECT 1 FROM organizations o
                   WHERE o.id = i.organization_id AND o.status = 'active'
               )
             FOR UPDATE`,
            [token]
        );
        const invite = result.rows[0];
        if (!invite) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: 'Invalid or expired invitation' });
        }
        if (invite.email && normalizeEmail(invite.email) !== normalizeEmail(req.user.email)) {
            await client.query('ROLLBACK');
            return res.status(403).json({ error: 'This invitation belongs to a different email address' });
        }
        if (invite.organization_id !== null) {
            await client.query(
                `INSERT INTO organization_memberships (organization_id, user_id, role)
                 VALUES ($1, $2, $3) ON CONFLICT (organization_id, user_id) DO NOTHING`,
                [invite.organization_id, req.user.id, invite.organization_role]
            );
        }
        if (invite.project_id !== null && invite.project_role) {
            await client.query(
                `INSERT INTO project_memberships (project_id, user_id, role)
                 VALUES ($1, $2, $3) ON CONFLICT (project_id, user_id) DO NOTHING`,
                [invite.project_id, req.user.id, invite.project_role]
            );
        }
        await client.query('UPDATE auth_invites SET used = TRUE WHERE id = $1', [invite.id]);
        await client.query('COMMIT');
        res.json({ message: 'Invitation accepted' });
    } catch (error) {
        await client.query('ROLLBACK');
        console.error('[Auth API] Invitation acceptance failed:', error);
        res.status(500).json({ error: 'Failed to accept invitation' });
    } finally {
        client.release();
    }
});

// ── REGISTER ────────────────────────────────────────────────────────────────
router.post('/register', async (req, res) => {
    try {
        const { token, email, password } = req.body;
        const normalizedEmail = normalizeEmail(email);
        if (!token || !validEmail(normalizedEmail) || typeof password !== 'string' ||
            password.length < 8 || password.length > 200) {
            return res.status(400).json({ error: 'A valid email, invitation, and password of at least 8 characters are required' });
        }

        const pgClient = await req.app.locals.pgPool.connect();
        try {
            await pgClient.query('BEGIN');

            const inviteRes = await pgClient.query(
                `SELECT i.id, i.email, i.organization_id, i.organization_role,
                        i.project_id, i.project_role
                 FROM auth_invites i
                 WHERE i.token = $1 AND used = false
                   AND i.revoked_at IS NULL AND i.expires_at > NOW()
                   AND EXISTS (
                       SELECT 1 FROM organizations o
                       WHERE o.id = i.organization_id AND o.status = 'active'
                   )
                 FOR UPDATE`,
                [token]
            );
            if (inviteRes.rows.length === 0) {
                await pgClient.query('ROLLBACK');
                return res.status(400).json({ error: 'Invalid or expired invite' });
            }
            const invite = inviteRes.rows[0];
            if (invite.email && normalizeEmail(invite.email) !== normalizedEmail) {
                await pgClient.query('ROLLBACK');
                return res.status(403).json({ error: 'Use the email address this invitation was sent to' });
            }

            const passwordHash = await bcrypt.hash(password, 10);
            const userRes = await pgClient.query(
                'INSERT INTO auth_users (email, password_hash, role) VALUES ($1, $2, $3) RETURNING id',
                [normalizedEmail, passwordHash, 'user']
            );
            if (invite.organization_id !== null) {
                await pgClient.query(
                    `INSERT INTO organization_memberships (organization_id, user_id, role)
                     VALUES ($1, $2, $3)`,
                    [invite.organization_id, userRes.rows[0].id, invite.organization_role]
                );
            }
            if (invite.project_id !== null && invite.project_role) {
                await pgClient.query(
                    `INSERT INTO project_memberships (project_id, user_id, role)
                     VALUES ($1, $2, $3)`,
                    [invite.project_id, userRes.rows[0].id, invite.project_role]
                );
            }

            await pgClient.query('UPDATE auth_invites SET used = TRUE WHERE id = $1', [invite.id]);
            await pgClient.query('COMMIT');

            const userId = userRes.rows[0].id;
            const jwtToken = jwt.sign({ id: userId }, JWT_SECRET, { expiresIn: '24h', algorithm: 'HS256' });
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
        if (error.code === '23505') {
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

module.exports = {
    router,
    authenticateAdmin,
    requireAdmin,
    JWT_SECRET
};
