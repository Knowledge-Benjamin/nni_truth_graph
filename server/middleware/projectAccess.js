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
            if (req.user.role === 'admin') {
                let project = null;
                if (requested.id !== null) {
                    const result = await req.app.locals.pgPool.query(
                        'SELECT id, organization_id FROM projects WHERE id = $1',
                        [requested.id]
                    );
                    project = result.rows[0] || null;
                    if (!project) return res.status(404).json({ error: 'Project not found' });
                }
                req.projectContext = {
                    projectId: project ? Number(project.id) : null,
                    organizationId: project ? Number(project.organization_id) : null,
                    role: 'admin',
                    systemAdmin: true,
                };
                if (requireProject && !project) {
                    return res.status(400).json({ error: 'Select a project using X-Project-Id' });
                }
                return next();
            }

            const result = await req.app.locals.pgPool.query(
                `SELECT p.id AS project_id, p.organization_id,
                        COALESCE(om.role, pm.role) AS project_role
                 FROM projects p
                 LEFT JOIN organization_memberships om
                   ON om.organization_id = p.organization_id
                  AND om.user_id = $1
                 LEFT JOIN project_memberships pm
                   ON pm.project_id = p.id
                  AND pm.user_id = $1
                 WHERE (om.role IN ('owner', 'admin') OR pm.user_id IS NOT NULL)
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
                systemAdmin: false,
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
