-- Add tenant member roles and scoped, email-bound invitations.

ALTER TABLE organization_memberships
    DROP CONSTRAINT IF EXISTS organization_memberships_role_check;
ALTER TABLE organization_memberships
    ADD CONSTRAINT organization_memberships_role_check
    CHECK (role IN ('owner', 'admin', 'member'));

ALTER TABLE project_memberships
    DROP CONSTRAINT IF EXISTS project_memberships_role_check;
ALTER TABLE project_memberships
    ADD CONSTRAINT project_memberships_role_check
    CHECK (role IN ('manager', 'analyst', 'viewer'));

ALTER TABLE auth_invites
    ADD COLUMN IF NOT EXISTS email TEXT,
    ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS organization_role VARCHAR(16) NOT NULL DEFAULT 'member';
ALTER TABLE auth_invites
    DROP CONSTRAINT IF EXISTS auth_invites_scope_pair_check;
ALTER TABLE auth_invites
    DROP CONSTRAINT IF EXISTS auth_invites_project_role_check;
ALTER TABLE auth_invites
    ADD CONSTRAINT auth_invites_project_role_check
    CHECK (project_role IN ('manager', 'analyst', 'viewer'));
ALTER TABLE auth_invites
    ADD CONSTRAINT auth_invites_organization_role_check
    CHECK (organization_role IN ('owner', 'admin', 'member'));
ALTER TABLE auth_invites
    ADD CONSTRAINT auth_invites_project_requires_organization_check
    CHECK (project_id IS NULL OR organization_id IS NOT NULL);
ALTER TABLE auth_invites
    ALTER COLUMN project_role DROP NOT NULL;
ALTER TABLE auth_invites
    ALTER COLUMN project_role DROP DEFAULT;
ALTER TABLE auth_users
    ALTER COLUMN role SET DEFAULT 'user';

UPDATE auth_invites
SET used = TRUE
WHERE used = FALSE AND email IS NULL;

INSERT INTO organization_memberships (organization_id, user_id, role)
SELECT DISTINCT p.organization_id, pm.user_id, 'member'
FROM project_memberships pm
JOIN projects p ON p.id = pm.project_id
ON CONFLICT (organization_id, user_id) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_organization_memberships_user
    ON organization_memberships (user_id, organization_id);
CREATE INDEX IF NOT EXISTS idx_auth_invites_email_org
    ON auth_invites (LOWER(email), organization_id, expires_at)
    WHERE used = FALSE;
