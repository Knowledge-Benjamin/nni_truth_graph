function parseProjectId(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value);
    if (!/^[1-9]\d*$/.test(text)) return null;
    const id = Number(text);
    return Number.isSafeInteger(id) ? id : null;
}

function requestedProjectId(req) {
    const value = req.get('x-project-id') || req.query?.project_id || req.body?.project_id;
    if (value === undefined) return { id: null, invalid: false };
    const id = parseProjectId(value);
    return { id, invalid: id === null };
}

function requireProjectAccess({ requireProject = false, write = false } = {}) {
    return async (req, res, next) => {
        const requested = requestedProjectId(req);
        if (requested.invalid) {
            return res.status(400).json({ error: 'X-Project-Id must be a positive integer' });
        }

        try {
            const result = await req.app.locals.pgPool.query(
                `SELECT p.id AS project_id, p.organization_id,
                        pm.role AS project_role
                 FROM projects p
                   JOIN organizations o ON o.id = p.organization_id
                 LEFT JOIN project_memberships pm
                   ON pm.project_id = p.id
                  AND pm.user_id = $1
                   WHERE pm.user_id IS NOT NULL AND o.status = 'active'
                   AND ($2::integer IS NULL OR p.id = $2)
                 ORDER BY p.id
                 LIMIT 2`,
                [req.user.id, requested.id]
            );
            if (result.rows.length === 0) {
                return res.status(403).json({ error: 'Project access denied' });
            }
            if (result.rows.length > 1) {
                return res.status(400).json({
                    error: 'Select a project using X-Project-Id when you belong to multiple projects',
                });
            }

            const project = result.rows[0];
            if (write && project.project_role === 'viewer') {
                return res.status(403).json({ error: 'Project write permission required' });
            }
            req.projectContext = {
                projectId: Number(project.project_id),
                organizationId: Number(project.organization_id),
                role: project.project_role,
                systemAdmin: req.user.role === 'admin',
            };
            if (requireProject && !req.projectContext.projectId) {
                return res.status(403).json({ error: 'Project access required' });
            }
            return next();
        } catch (error) {
            console.error('[Project Access] Membership lookup failed:', error);
            return res.status(503).json({ error: 'Project authorization service unavailable' });
        }
    };
}

module.exports = { parseProjectId, requireProjectAccess };
