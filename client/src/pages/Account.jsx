import React, { useEffect, useMemo, useState } from 'react';
import {
    Archive, Building2, Copy, Link as LinkIcon, Pause,
    RotateCcw, Settings, ShieldCheck, Trash2, Users,
} from 'lucide-react';
import { authApi } from '../api/auth';

const roleLabel = role =>
    ({
        owner: 'Owner',
        admin: 'Organization admin',
        member: 'Member',
        manager: 'Project manager',
        analyst: 'Analyst',
        viewer: 'Viewer',
    }[role] || role);

export default function Account() {
    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [message, setMessage] = useState({ text: '', type: '' });
    const [loading, setLoading] = useState(false);
    const [workspaces, setWorkspaces] = useState([]);
    const [organizations, setOrganizations] = useState([]);
    const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
    const [organizationId, setOrganizationId] = useState('');
    const [organizationProjects, setOrganizationProjects] = useState([]);
    const [organizationMembers, setOrganizationMembers] = useState([]);
    const [pendingInvitations, setPendingInvitations] = useState([]);
    const [platformOwnerInvitations, setPlatformOwnerInvitations] = useState([]);
    const [projectMembers, setProjectMembers] = useState([]);
    const [projectId, setProjectId] = useState('');
    const [memberToAssign, setMemberToAssign] = useState('');
    const [assignmentRole, setAssignmentRole] = useState('analyst');
    const [loadingWorkspace, setLoadingWorkspace] = useState(false);
    const [organizationStatusFilter, setOrganizationStatusFilter] = useState('all');
    const [lifecycleUpdatingId, setLifecycleUpdatingId] = useState('');
    const [organizationName, setOrganizationName] = useState('');
    const [ownerEmail, setOwnerEmail] = useState('');
    const [ownerInviteLink, setOwnerInviteLink] = useState('');
    const [ownerInviteId, setOwnerInviteId] = useState('');
    const [ownerInviteOrganizationId, setOwnerInviteOrganizationId] = useState('');
    const [projectName, setProjectName] = useState('');
    const [inviteEmail, setInviteEmail] = useState('');
    const [inviteOrganizationRole, setInviteOrganizationRole] = useState('member');
    const [inviteProjectId, setInviteProjectId] = useState('');
    const [inviteProjectRole, setInviteProjectRole] = useState('analyst');
    const [inviteLink, setInviteLink] = useState('');
    const [inviteId, setInviteId] = useState('');
    const [inviteCopied, setInviteCopied] = useState(false);
    const [inviteLoading, setInviteLoading] = useState(false);

    const selectedOrganization = organizations.find(
        item => String(item.id) === organizationId
    );
    const manageableOrganizations = organizations.filter(
        organization =>
            ['owner', 'admin'].includes(organization.role) ||
            workspaces.some(
                project =>
                    String(project.organization_id) === String(organization.id) &&
                    project.role === 'manager'
            )
    );
    const canManageOrganization =
        selectedOrganization?.status === 'active' &&
        ['owner', 'admin'].includes(selectedOrganization?.role);

    const managedProjects = useMemo(() => {
        if (canManageOrganization) return organizationProjects;
        return workspaces.filter(
            project =>
                String(project.organization_id) === organizationId &&
                project.role === 'manager'
        );
    }, [canManageOrganization, organizationId, organizationProjects, workspaces]);

    // Reset invite fields when org changes
    useEffect(() => {
        setInviteProjectId('');
        setInviteOrganizationRole('member');
        setInviteLink('');
        setInviteId('');
    }, [organizationId]);

    // Auto-select first project for project-managers
    useEffect(() => {
        if (!canManageOrganization && !inviteProjectId && managedProjects.length) {
            setInviteProjectId(
                String(managedProjects[0].id || managedProjects[0].project_id)
            );
        }
    }, [canManageOrganization, inviteProjectId, managedProjects]);

    // Initial load
    useEffect(() => {
        let cancelled = false;
        const loadWorkspace = async () => {
            try {
                const [user, available, orgs] = await Promise.all([
                    authApi.getMe(),
                    authApi.getWorkspaces(),
                    authApi.getOrganizations(),
                ]);
                if (cancelled) return;
                setIsPlatformAdmin(user.role === 'admin');
                setWorkspaces(available);
                setOrganizations(orgs);
                if (user.role === 'admin') {
                    try {
                        const invitations = await authApi.getPlatformOwnerInvitations();
                        if (!cancelled) setPlatformOwnerInvitations(invitations);
                    } catch (err) {
                        if (!cancelled) {
                            console.error('Failed to load platform owner invitations:', err);
                            setMessage({ text: err.message || 'Unable to load pending owner invitations.', type: 'error' });
                        }
                    }
                }
                if (cancelled) return;
                setOrganizationId(current => {
                    const currentOrg = orgs.find(item => String(item.id) === current);
                    const currentIsManageable =
                        ['owner', 'admin'].includes(currentOrg?.role) ||
                        available.some(
                            project =>
                                String(project.organization_id) === current &&
                                project.role === 'manager'
                        );
                    if (currentOrg && (user.role !== 'admin' || currentIsManageable)) return current;
                    const selectedProjectId = window.localStorage.getItem('selectedProjectId');
                    const selected = available.find(item => String(item.project_id) === selectedProjectId);
                    const orgManager = orgs.find(item => ['owner', 'admin'].includes(item.role));
                    const projManager = available.find(item => item.role === 'manager');
                    if (user.role === 'admin') {
                        return orgManager
                            ? String(orgManager.id)
                            : projManager ? String(projManager.organization_id) : '';
                    }
                    return selected
                        ? String(selected.organization_id)
                        : orgManager
                            ? String(orgManager.id)
                            : projManager
                                ? String(projManager.organization_id)
                                : orgs.length ? String(orgs[0].id) : '';
                });
            } catch (err) {
                if (!cancelled) {
                    console.error('Failed to load account workspace:', err);
                    setMessage({ text: err.message || 'Unable to load account and organization access.', type: 'error' });
                }
            }
        };
        loadWorkspace();
        return () => { cancelled = true; };
    }, []);

    // Load org details when org changes
    useEffect(() => {
        let cancelled = false;
        const loadOrganization = async () => {
            setOrganizationProjects([]);
            setOrganizationMembers([]);
            setPendingInvitations([]);
            setProjectMembers([]);
            if (!organizationId) return;
            try {
                const projectManagerIds = workspaces
                    .filter(project =>
                        String(project.organization_id) === organizationId &&
                        project.role === 'manager'
                    )
                    .map(project => project.project_id);

                const invitationRequest = canManageOrganization
                    ? authApi.getOrganizationInvitations(organizationId)
                    : Promise.all(
                        projectManagerIds.map(id => authApi.getProjectInvitations(id))
                      ).then(groups => groups.flat());

                const [projects, members, invitations] = await Promise.all([
                    canManageOrganization
                        ? authApi.getOrganizationProjects(organizationId)
                        : Promise.resolve(
                            workspaces.filter(
                                project =>
                                    String(project.organization_id) === organizationId &&
                                    project.role === 'manager'
                            )
                          ),
                    canManageOrganization
                        ? authApi.getOrganizationMembers(organizationId)
                        : Promise.resolve([]),
                    invitationRequest,
                ]);
                if (cancelled) return;
                setOrganizationProjects(projects);
                setOrganizationMembers(members);
                setPendingInvitations(invitations);
                setProjectId(current =>
                    projects.some(item => String(item.id || item.project_id) === current)
                        ? current
                        : projects.length
                            ? String(projects[0].id || projects[0].project_id)
                            : ''
                );
            } catch (err) {
                if (!cancelled) {
                    console.error('Failed to load organization access:', err);
                    setMessage({ text: err.message || 'Unable to load organization members and projects.', type: 'error' });
                }
            }
        };
        loadOrganization();
        return () => { cancelled = true; };
    }, [canManageOrganization, organizationId, workspaces]);

    // Load project members
    useEffect(() => {
        let cancelled = false;
        if (
            !projectId ||
            (!canManageOrganization &&
                !managedProjects.some(item => String(item.id || item.project_id) === projectId))
        ) {
            setProjectMembers([]);
            return undefined;
        }
        authApi
            .getProjectMembers(projectId)
            .then(members => {
                if (!cancelled) setProjectMembers(members);
            })
            .catch(err => {
                if (!cancelled) {
                    console.error('Failed to load project members:', err);
                    setMessage({ text: err.message || 'Unable to load project members.', type: 'error' });
                }
            });
        return () => { cancelled = true; };
    }, [canManageOrganization, managedProjects, projectId]);

    // ── Handlers ───────────────────────────────────────────────────────────────
    const handlePasswordChange = async event => {
        event.preventDefault();
        setLoading(true);
        setMessage({ text: '', type: '' });
        try {
            await authApi.changePassword(currentPassword, newPassword);
            setMessage({ text: 'Password successfully updated.', type: 'success' });
            setCurrentPassword('');
            setNewPassword('');
        } catch (err) {
            setMessage({ text: err.message || 'Failed to update password.', type: 'error' });
        } finally {
            setLoading(false);
        }
    };

    const handleCreateOrganization = async event => {
        event.preventDefault();
        setLoadingWorkspace(true);
        setMessage({ text: '', type: '' });
        try {
            const organization = await authApi.createOrganization(organizationName, ownerEmail);
            const available = await authApi.getOrganizations();
            setOrganizations(available);
            setOrganizationId(String(organization.id));
            setOwnerInviteLink(organization.invite_link);
            setOwnerInviteId(String(organization.owner_invite_id));
            setOwnerInviteOrganizationId(String(organization.id));
            setPlatformOwnerInvitations(current => [
                {
                    id: organization.owner_invite_id,
                    email: organization.owner_email,
                    organization_id: organization.id,
                    organization_name: organization.name,
                    link: organization.invite_link,
                },
                ...current,
            ]);
            setOrganizationName('');
            setOwnerEmail('');
            setMessage({
                text: `Organization "${organization.name}" created. Share the owner invitation with ${organization.owner_email}.`,
                type: 'success',
            });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to create organization.', type: 'error' });
        } finally {
            setLoadingWorkspace(false);
        }
    };

    const handleOrganizationStatusChange = async (organization, status) => {
        const isSuspending = status === 'suspended';
        const isArchiving = status === 'archived';
        const confirmation = isSuspending
            ? `Suspend "${organization.name}"? Members will lose access and all active investigations will pause.`
            : isArchiving
                ? `Archive "${organization.name}"? Access will be disabled and data retained. You can restore it later.`
                : `Restore access to "${organization.name}"? Investigations paused during suspension will remain paused.`;
        if (!window.confirm(confirmation)) return;

        setLifecycleUpdatingId(String(organization.id));
        setMessage({ text: '', type: '' });
        try {
            const result = await authApi.updateOrganizationStatus(organization.id, status);
            const [availableOrgs, pendingInvs] = await Promise.all([
                authApi.getOrganizations(),
                authApi.getPlatformOwnerInvitations(),
            ]);
            setOrganizations(availableOrgs);
            setPlatformOwnerInvitations(pendingInvs);
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            if (status === 'active') {
                setMessage({
                    text: `${organization.name} restored. Its investigations remain paused until manually resumed.`,
                    type: 'success',
                });
            } else {
                const paused = result.paused_investigations || 0;
                setMessage({
                    text: `${organization.name} ${status}. Access is blocked; ${paused} active investigation${paused === 1 ? '' : 's'} paused.`,
                    type: 'success',
                });
            }
        } catch (err) {
            setMessage({ text: err.message || 'Failed to update organization status.', type: 'error' });
        } finally {
            setLifecycleUpdatingId('');
        }
    };

    const handleCreateProject = async event => {
        event.preventDefault();
        setLoadingWorkspace(true);
        setMessage({ text: '', type: '' });
        try {
            const project = await authApi.createProject(organizationId, projectName);
            const [projects, available] = await Promise.all([
                canManageOrganization ? authApi.getOrganizationProjects(organizationId) : Promise.resolve([]),
                authApi.getWorkspaces(),
            ]);
            setOrganizationProjects(projects);
            setWorkspaces(available);
            setProjectId(String(project.id));
            setProjectName('');
            window.localStorage.setItem('selectedProjectId', String(project.id));
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            setMessage({ text: `Project "${project.name}" created. You are its first project manager.`, type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to create project.', type: 'error' });
        } finally {
            setLoadingWorkspace(false);
        }
    };

    const handleGenerateInvite = async event => {
        event.preventDefault();
        setInviteLoading(true);
        setInviteLink('');
        setInviteId('');
        setMessage({ text: '', type: '' });
        try {
            const projectRole = inviteProjectId ? inviteProjectRole : null;
            const invitation = await authApi.generateInvite({
                email: inviteEmail,
                organization_id: Number(organizationId),
                organization_role: canManageOrganization ? inviteOrganizationRole : 'member',
                project_id: inviteProjectId ? Number(inviteProjectId) : null,
                project_role: projectRole,
            });
            setInviteId(String(invitation.invite_id));
            setInviteLink(invitation.link);
            if (canManageOrganization) {
                const project = managedProjects.find(
                    item => String(item.id || item.project_id) === inviteProjectId
                );
                setPendingInvitations(current => [
                    {
                        id: invitation.invite_id,
                        email: invitation.email,
                        organization_role: canManageOrganization ? inviteOrganizationRole : 'member',
                        project_role: projectRole,
                        project_name: project?.name || project?.project_name || null,
                        link: invitation.link,
                    },
                    ...current,
                ]);
            }
            setInviteEmail('');
            setMessage({ text: `Invitation created for ${invitation.email}. It expires in seven days.`, type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to create invitation.', type: 'error' });
        } finally {
            setInviteLoading(false);
        }
    };

    const handleCopyInvite = async link => {
        try {
            await navigator.clipboard.writeText(link);
            setInviteCopied(true);
            setTimeout(() => setInviteCopied(false), 1800);
        } catch {
            setMessage({ text: 'Could not copy the invitation link. Copy it from the field instead.', type: 'error' });
        }
    };

    const handleRevokeInvitation = async invitationIdToRevoke => {
        try {
            await authApi.revokeInvitation(invitationIdToRevoke);
            setPendingInvitations(current =>
                current.filter(item => String(item.id) !== String(invitationIdToRevoke))
            );
            setPlatformOwnerInvitations(current =>
                current.filter(item => String(item.id) !== String(invitationIdToRevoke))
            );
            if (String(invitationIdToRevoke) === ownerInviteId) {
                setOwnerInviteId(''); setOwnerInviteLink(''); setOwnerInviteOrganizationId('');
            }
            if (String(invitationIdToRevoke) === inviteId) {
                setInviteId(''); setInviteLink('');
            }
            setMessage({ text: 'Invitation revoked. Its link can no longer be used.', type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to revoke invitation.', type: 'error' });
        }
    };

    const handleOrganizationRoleChange = async (member, role) => {
        try {
            await authApi.updateOrganizationMemberRole(organizationId, member.user_id, role);
            setOrganizationMembers(current =>
                current.map(item => item.user_id === member.user_id ? { ...item, role } : item)
            );
            setOrganizations(await authApi.getOrganizations());
            setMessage({ text: `${member.email} is now an organization ${role}.`, type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to update organization role.', type: 'error' });
        }
    };

    const handleRemoveOrganizationMember = async member => {
        if (!window.confirm(`Remove ${member.email} from this organization and its projects?`)) return;
        try {
            await authApi.removeOrganizationMember(organizationId, member.user_id);
            setOrganizationMembers(current => current.filter(item => item.user_id !== member.user_id));
            const [available, orgs] = await Promise.all([
                authApi.getWorkspaces(),
                authApi.getOrganizations(),
            ]);
            setWorkspaces(available);
            setOrganizations(orgs);
            if (!orgs.some(item => String(item.id) === organizationId)) {
                setOrganizationId(orgs.length ? String(orgs[0].id) : '');
            }
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            setMessage({ text: `${member.email} was removed from the organization.`, type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to remove organization member.', type: 'error' });
        }
    };

    const handleProjectRoleChange = async (member, role) => {
        try {
            await authApi.updateProjectMemberRole(projectId, member.user_id, role);
            setProjectMembers(current =>
                current.map(item => item.user_id === member.user_id ? { ...item, role } : item)
            );
            setWorkspaces(await authApi.getWorkspaces());
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            setMessage({ text: `${member.email} is now a project ${role}.`, type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to update project role.', type: 'error' });
        }
    };

    const handleAssignProjectMember = async event => {
        event.preventDefault();
        try {
            await authApi.assignProjectMember(projectId, Number(memberToAssign), assignmentRole);
            setProjectMembers(await authApi.getProjectMembers(projectId));
            setMemberToAssign('');
            setWorkspaces(await authApi.getWorkspaces());
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            setMessage({ text: 'Organization member assigned to the project.', type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to assign the project member.', type: 'error' });
        }
    };

    const handleRemoveProjectMember = async member => {
        if (!window.confirm(`Remove ${member.email} from this project?`)) return;
        try {
            await authApi.removeProjectMember(projectId, member.user_id);
            setProjectMembers(current => current.filter(item => item.user_id !== member.user_id));
            setWorkspaces(await authApi.getWorkspaces());
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            setMessage({ text: `${member.email} was removed from the project.`, type: 'success' });
        } catch (err) {
            setMessage({ text: err.message || 'Failed to remove project member.', type: 'error' });
        }
    };

    const mayGrantOrganizationAdmin = selectedOrganization?.role === 'owner';
    const isProjectManager =
        !canManageOrganization &&
        managedProjects.some(
            item =>
                String(item.id || item.project_id) === projectId &&
                selectedOrganization?.status === 'active'
        );
    const visibleOrganizations = organizations.filter(
        organization =>
            organizationStatusFilter === 'all' || organization.status === organizationStatusFilter
    );

    // ── Render ─────────────────────────────────────────────────────────────────
    return (
        <div className="account-page">
            {/* Page header */}
            <header className="account-page-header">
                <span className="account-page-icon">
                    <Settings size={17} />
                </span>
                <div>
                    <p className="account-eyebrow">Workspace settings</p>
                    <h1>
                        {isPlatformAdmin ? 'Platform administration' : 'Account & access'}
                    </h1>
                    <p>
                        {isPlatformAdmin
                            ? 'Provision organizations and appoint first owners. Project data access is always assigned separately.'
                            : 'Manage sign-in security and the organization or project access you have been granted.'}
                    </p>
                </div>
            </header>

            {/* Status messages */}
            {message.text && (
                <div
                    className={`account-message ${message.type}`}
                    role={message.type === 'error' ? 'alert' : 'status'}
                >
                    {message.text}
                </div>
            )}

            {/* Suspended / archived org warning */}
            {selectedOrganization && selectedOrganization.status !== 'active' && !isPlatformAdmin && (
                <div className="account-message error" role="status">
                    This organization is {selectedOrganization.status}. Project access is blocked;
                    suspended investigations remain paused if access is restored.
                </div>
            )}

            {/* ── Sign-in security ──────────────────────────────────────────── */}
            <section className="account-card">
                <div className="account-card-heading">
                    <div>
                        <h2>Sign-in security</h2>
                        <p>Update the password used to access your workspace.</p>
                    </div>
                    <ShieldCheck size={17} />
                </div>
                <form onSubmit={handlePasswordChange} className="account-form">
                    <label htmlFor="current-password">Current password</label>
                    <input
                        id="current-password"
                        type="password"
                        autoComplete="current-password"
                        required
                        value={currentPassword}
                        onChange={e => setCurrentPassword(e.target.value)}
                    />
                    <label htmlFor="new-password">New password</label>
                    <input
                        id="new-password"
                        type="password"
                        autoComplete="new-password"
                        required
                        minLength={8}
                        value={newPassword}
                        onChange={e => setNewPassword(e.target.value)}
                    />
                    <div className="account-form-actions">
                        <button type="submit" className="btn btn-primary" disabled={loading}>
                            {loading ? 'Updating…' : 'Update password'}
                        </button>
                    </div>
                </form>
            </section>

            {/* ── Platform admin: provision organizations ───────────────────── */}
            {isPlatformAdmin && (
                <section className="account-card">
                    <div className="account-card-heading">
                        <div>
                            <h2>Provision an organization</h2>
                            <p>
                                Create a tenant and designate its first owner. The
                                platform account does not become an organization member.
                            </p>
                        </div>
                        <Building2 size={17} />
                    </div>

                    <form onSubmit={handleCreateOrganization} className="account-inline-form">
                        <label className="account-field">
                            <span>Organization name</span>
                            <input
                                required
                                maxLength={200}
                                value={organizationName}
                                onChange={e => setOrganizationName(e.target.value)}
                            />
                        </label>
                        <label className="account-field">
                            <span>First owner email</span>
                            <input
                                required
                                type="email"
                                autoComplete="email"
                                value={ownerEmail}
                                onChange={e => setOwnerEmail(e.target.value)}
                            />
                        </label>
                        <button type="submit" className="btn btn-primary" disabled={loadingWorkspace}>
                            {loadingWorkspace ? 'Creating…' : 'Create organization'}
                        </button>
                    </form>

                    {ownerInviteLink && ownerInviteOrganizationId === organizationId && (
                        <div className="account-invite-link">
                            <input
                                aria-label="Owner invitation link"
                                readOnly
                                value={ownerInviteLink}
                            />
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => handleCopyInvite(ownerInviteLink)}
                            >
                                <Copy size={13} /> {inviteCopied ? 'Copied' : 'Copy owner link'}
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => handleRevokeInvitation(ownerInviteId)}
                            >
                                Revoke
                            </button>
                        </div>
                    )}

                    {platformOwnerInvitations.length > 0 && (
                        <div className="account-pending-invitations">
                            <h3>Pending first-owner invitations</h3>
                            {platformOwnerInvitations.map(invitation => (
                                <div className="account-invitation-row" key={invitation.id}>
                                    <div>
                                        <strong>{invitation.email}</strong>
                                        <span>{invitation.organization_name}</span>
                                    </div>
                                    <input
                                        aria-label={`Owner invitation link for ${invitation.email}`}
                                        readOnly
                                        value={invitation.link}
                                    />
                                    <button
                                        type="button"
                                        className="btn btn-secondary"
                                        onClick={() => handleCopyInvite(invitation.link)}
                                    >
                                        <Copy size={13} /> Copy
                                    </button>
                                    <button
                                        type="button"
                                        className="account-icon-button"
                                        aria-label={`Revoke owner invitation for ${invitation.email}`}
                                        onClick={() => handleRevokeInvitation(invitation.id)}
                                    >
                                        <Trash2 size={14} />
                                    </button>
                                </div>
                            ))}
                        </div>
                    )}

                    {/* Organization directory */}
                    <div className="account-organization-directory">
                        <div className="account-directory-heading">
                            <div>
                                <h3>Organizations</h3>
                                <p>
                                    Manage tenant access and lifecycle. Archive retains data
                                    and can be reversed; permanent deletion is disabled.
                                </p>
                            </div>
                            <label className="account-field">
                                <span>Status</span>
                                <select
                                    value={organizationStatusFilter}
                                    onChange={e => setOrganizationStatusFilter(e.target.value)}
                                >
                                    <option value="all">All statuses</option>
                                    <option value="active">Active</option>
                                    <option value="suspended">Suspended</option>
                                    <option value="archived">Archived</option>
                                </select>
                            </label>
                        </div>

                        {visibleOrganizations.length === 0 ? (
                            <p className="account-empty-state">
                                No organizations match this status.
                            </p>
                        ) : (
                            visibleOrganizations.map(organization => (
                                <div
                                    key={organization.id}
                                    className="account-organization-row"
                                >
                                    <div className="account-organization-name">
                                        <strong>{organization.name}</strong>
                                        <span
                                            className={`account-status-pill ${organization.status}`}
                                            title={
                                                organization.status === 'suspended' && organization.suspended_at
                                                    ? `Suspended ${new Date(organization.suspended_at).toLocaleString()}`
                                                    : organization.status === 'archived' && organization.archived_at
                                                        ? `Archived ${new Date(organization.archived_at).toLocaleString()}`
                                                        : undefined
                                            }
                                        >
                                            {organization.status}
                                        </span>
                                    </div>
                                    <div className="account-organization-stats">
                                        <span>Owner: {organization.owner_emails || 'Not appointed'}</span>
                                        <span>{organization.project_count || 0} projects</span>
                                        <span>{organization.member_count || 0} members</span>
                                        <span>{organization.investigation_count || 0} investigations</span>
                                    </div>
                                    <div className="account-organization-actions">
                                        {organization.status === 'active' ? (
                                            <button
                                                type="button"
                                                className="btn btn-secondary"
                                                disabled={lifecycleUpdatingId === String(organization.id)}
                                                onClick={() => handleOrganizationStatusChange(organization, 'suspended')}
                                            >
                                                <Pause size={13} /> Suspend
                                            </button>
                                        ) : (
                                            <button
                                                type="button"
                                                className="btn btn-secondary"
                                                disabled={lifecycleUpdatingId === String(organization.id)}
                                                onClick={() => handleOrganizationStatusChange(organization, 'active')}
                                            >
                                                <RotateCcw size={13} />
                                                {organization.status === 'archived' ? 'Restore' : 'Reactivate'}
                                            </button>
                                        )}
                                        {organization.status !== 'archived' && (
                                            <button
                                                type="button"
                                                className="btn btn-danger"
                                                disabled={lifecycleUpdatingId === String(organization.id)}
                                                onClick={() => handleOrganizationStatusChange(organization, 'archived')}
                                            >
                                                <Archive size={13} /> Archive
                                            </button>
                                        )}
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </section>
            )}

            {/* ── Organization & project access ─────────────────────────────── */}
            {manageableOrganizations.length > 0 && (
                <>
                    <section className="account-card">
                        <div className="account-card-heading">
                            <div>
                                <h2>Organization and project access</h2>
                                <p>
                                    Organization membership manages the team. Investigation data
                                    remains restricted to assigned projects.
                                </p>
                            </div>
                            <Users size={17} />
                        </div>

                        <div className="account-inline-form">
                            <label className="account-field">
                                <span>Organization</span>
                                <select
                                    value={organizationId}
                                    onChange={e => setOrganizationId(e.target.value)}
                                >
                                    {manageableOrganizations.map(item => (
                                        <option key={item.id} value={String(item.id)}>
                                            {item.name}
                                            {item.role ? ` · ${roleLabel(item.role)}` : ''}
                                        </option>
                                    ))}
                                </select>
                            </label>

                            {canManageOrganization && (
                                <form
                                    onSubmit={handleCreateProject}
                                    className="account-inline-form account-nested-form"
                                >
                                    <label className="account-field">
                                        <span>New project</span>
                                        <input
                                            required
                                            maxLength={200}
                                            value={projectName}
                                            onChange={e => setProjectName(e.target.value)}
                                        />
                                    </label>
                                    <button
                                        type="submit"
                                        className="btn btn-secondary"
                                        disabled={loadingWorkspace}
                                    >
                                        Create project
                                    </button>
                                </form>
                            )}
                        </div>
                    </section>

                    {(canManageOrganization || isProjectManager) && (
                        <>
                            {/* Invite a colleague */}
                            <section className="account-card">
                                <div className="account-card-heading">
                                    <div>
                                        <h2>Invite a colleague</h2>
                                        <p>
                                            Links are email-bound, single-use, and expire after
                                            seven days. Share them only with the invited person.
                                        </p>
                                    </div>
                                    <LinkIcon size={17} />
                                </div>

                                <form
                                    onSubmit={handleGenerateInvite}
                                    className="account-inline-form"
                                >
                                    <label className="account-field">
                                        <span>Work email</span>
                                        <input
                                            required
                                            type="email"
                                            autoComplete="email"
                                            value={inviteEmail}
                                            onChange={e => setInviteEmail(e.target.value)}
                                        />
                                    </label>

                                    {canManageOrganization && (
                                        <label className="account-field role-field">
                                            <span>Organization role</span>
                                            <select
                                                value={inviteOrganizationRole}
                                                onChange={e => setInviteOrganizationRole(e.target.value)}
                                            >
                                                <option value="member">Member</option>
                                                {mayGrantOrganizationAdmin && (
                                                    <option value="admin">Organization admin</option>
                                                )}
                                            </select>
                                        </label>
                                    )}

                                    <label className="account-field">
                                        <span>
                                            {canManageOrganization ? 'Project (optional)' : 'Project'}
                                        </span>
                                        <select
                                            value={inviteProjectId}
                                            onChange={e => setInviteProjectId(e.target.value)}
                                        >
                                            {canManageOrganization && (
                                                <option value="">Organization only</option>
                                            )}
                                            {managedProjects.map(item => (
                                                <option
                                                    key={item.id || item.project_id}
                                                    value={String(item.id || item.project_id)}
                                                >
                                                    {item.name || item.project_name}
                                                </option>
                                            ))}
                                        </select>
                                    </label>

                                    {inviteProjectId && (
                                        <label className="account-field role-field">
                                            <span>Project role</span>
                                            <select
                                                value={inviteProjectRole}
                                                onChange={e => setInviteProjectRole(e.target.value)}
                                            >
                                                {canManageOrganization && (
                                                    <option value="manager">Project manager</option>
                                                )}
                                                <option value="analyst">Analyst</option>
                                                <option value="viewer">Viewer</option>
                                            </select>
                                        </label>
                                    )}

                                    <button
                                        type="submit"
                                        className="btn btn-primary"
                                        disabled={
                                            inviteLoading ||
                                            !organizationId ||
                                            (!canManageOrganization && !inviteProjectId)
                                        }
                                    >
                                        {inviteLoading ? 'Creating link…' : 'Create invitation'}
                                    </button>
                                </form>

                                {inviteLink && (
                                    <div className="account-invite-link">
                                        <input
                                            aria-label="Invitation link"
                                            readOnly
                                            value={inviteLink}
                                        />
                                        <button
                                            type="button"
                                            className="btn btn-secondary"
                                            onClick={() => handleCopyInvite(inviteLink)}
                                        >
                                            <Copy size={13} /> {inviteCopied ? 'Copied' : 'Copy link'}
                                        </button>
                                        <button
                                            type="button"
                                            className="btn btn-secondary"
                                            onClick={() => handleRevokeInvitation(inviteId)}
                                        >
                                            Revoke
                                        </button>
                                    </div>
                                )}

                                <div className="account-pending-invitations">
                                    <h3>Pending invitations</h3>
                                    {pendingInvitations.map(invitation => (
                                        <div
                                            className="account-invitation-row"
                                            key={invitation.id}
                                        >
                                            <div>
                                                <strong>{invitation.email}</strong>
                                                <span>
                                                    {roleLabel(invitation.organization_role)}
                                                    {invitation.project_name
                                                        ? ` · ${invitation.project_name}: ${roleLabel(invitation.project_role)}`
                                                        : ''}
                                                </span>
                                            </div>
                                            <input
                                                aria-label={`Invitation link for ${invitation.email}`}
                                                readOnly
                                                value={invitation.link}
                                            />
                                            <button
                                                type="button"
                                                className="btn btn-secondary"
                                                onClick={() => handleCopyInvite(invitation.link)}
                                            >
                                                <Copy size={13} /> Copy
                                            </button>
                                            <button
                                                type="button"
                                                className="account-icon-button"
                                                aria-label={`Revoke invitation for ${invitation.email}`}
                                                onClick={() => handleRevokeInvitation(invitation.id)}
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </div>
                                    ))}
                                    {pendingInvitations.length === 0 && (
                                        <p className="account-empty-state">
                                            No pending invitations.
                                        </p>
                                    )}
                                </div>
                            </section>

                            {/* Organization members */}
                            {canManageOrganization && (
                                <section className="account-card">
                                    <div className="account-card-heading">
                                        <div>
                                            <h2>Organization members</h2>
                                            <p>
                                                Org roles manage people and projects; they do not
                                                grant investigation access.
                                            </p>
                                        </div>
                                        <Users size={17} />
                                    </div>
                                    <div className="account-member-list">
                                        {organizationMembers.map(member => (
                                            <div
                                                className="account-member-row"
                                                key={member.user_id}
                                            >
                                                <span>{member.email}</span>
                                                <span className="account-role-label">
                                                    {roleLabel(member.role)}
                                                </span>
                                                {selectedOrganization?.role === 'owner' && (
                                                    <select
                                                        aria-label={`Organization role for ${member.email}`}
                                                        value={member.role}
                                                        onChange={e =>
                                                            handleOrganizationRoleChange(member, e.target.value)
                                                        }
                                                    >
                                                        <option value="owner">Owner</option>
                                                        <option value="admin">Organization admin</option>
                                                        <option value="member">Member</option>
                                                    </select>
                                                )}
                                                {(selectedOrganization?.role === 'owner' ||
                                                    member.role === 'member') && (
                                                    <button
                                                        type="button"
                                                        className="account-icon-button"
                                                        aria-label={`Remove ${member.email} from organization`}
                                                        onClick={() =>
                                                            handleRemoveOrganizationMember(member)
                                                        }
                                                    >
                                                        <Trash2 size={13} />
                                                    </button>
                                                )}
                                            </div>
                                        ))}
                                        {organizationMembers.length === 0 && (
                                            <p className="account-empty-state">
                                                No organization members yet.
                                            </p>
                                        )}
                                    </div>

                                    {/* Duplicate pending list in org members card */}
                                    <div className="account-pending-invitations">
                                        <h3>Pending invitations</h3>
                                        {pendingInvitations.map(invitation => (
                                            <div
                                                className="account-member-row"
                                                key={invitation.id}
                                            >
                                                <span>{invitation.email}</span>
                                                <span className="account-role-label">
                                                    {roleLabel(invitation.organization_role)}
                                                    {invitation.project_name
                                                        ? ` · ${invitation.project_name}: ${roleLabel(invitation.project_role)}`
                                                        : ''}
                                                </span>
                                                <span />
                                                <button
                                                    type="button"
                                                    className="account-icon-button"
                                                    aria-label={`Revoke invitation for ${invitation.email}`}
                                                    onClick={() =>
                                                        handleRevokeInvitation(invitation.id)
                                                    }
                                                >
                                                    <Trash2 size={13} />
                                                </button>
                                            </div>
                                        ))}
                                        {pendingInvitations.length === 0 && (
                                            <p className="account-empty-state">
                                                No pending invitations.
                                            </p>
                                        )}
                                    </div>
                                </section>
                            )}

                            {/* Project members */}
                            <section className="account-card">
                                <div className="account-card-heading">
                                    <div>
                                        <h2>Project members</h2>
                                        <p>
                                            Project roles determine who can investigate or view case
                                            data.
                                        </p>
                                    </div>
                                    <Users size={17} />
                                </div>

                                <label className="account-field account-project-select">
                                    <span>Project</span>
                                    <select
                                        value={projectId}
                                        onChange={e => setProjectId(e.target.value)}
                                    >
                                        <option value="">Select a project</option>
                                        {managedProjects.map(item => (
                                            <option
                                                key={item.id || item.project_id}
                                                value={String(item.id || item.project_id)}
                                            >
                                                {item.name || item.project_name}
                                            </option>
                                        ))}
                                    </select>
                                </label>

                                {canManageOrganization && projectId && (
                                    <form
                                        onSubmit={handleAssignProjectMember}
                                        className="account-inline-form"
                                    >
                                        <label className="account-field">
                                            <span>Organization member</span>
                                            <select
                                                required
                                                value={memberToAssign}
                                                onChange={e => setMemberToAssign(e.target.value)}
                                            >
                                                <option value="">Select a person</option>
                                                {organizationMembers
                                                    .filter(
                                                        member =>
                                                            !projectMembers.some(
                                                                current =>
                                                                    current.user_id === member.user_id
                                                            )
                                                    )
                                                    .map(member => (
                                                        <option
                                                            key={member.user_id}
                                                            value={String(member.user_id)}
                                                        >
                                                            {member.email} · {roleLabel(member.role)}
                                                        </option>
                                                    ))}
                                            </select>
                                        </label>
                                        <label className="account-field role-field">
                                            <span>Project role</span>
                                            <select
                                                value={assignmentRole}
                                                onChange={e => setAssignmentRole(e.target.value)}
                                            >
                                                <option value="manager">Project manager</option>
                                                <option value="analyst">Analyst</option>
                                                <option value="viewer">Viewer</option>
                                            </select>
                                        </label>
                                        <button
                                            type="submit"
                                            className="btn btn-secondary"
                                            disabled={!memberToAssign}
                                        >
                                            Assign access
                                        </button>
                                    </form>
                                )}

                                <div className="account-member-list">
                                    {projectMembers.map(member => (
                                        <div
                                            className="account-member-row"
                                            key={member.user_id}
                                        >
                                            <span>{member.email}</span>
                                            {canManageOrganization ? (
                                                <select
                                                    aria-label={`Project role for ${member.email}`}
                                                    value={member.role}
                                                    onChange={e =>
                                                        handleProjectRoleChange(member, e.target.value)
                                                    }
                                                >
                                                    <option value="manager">Project manager</option>
                                                    <option value="analyst">Analyst</option>
                                                    <option value="viewer">Viewer</option>
                                                </select>
                                            ) : (
                                                <span className="account-role-label">
                                                    {roleLabel(member.role)}
                                                </span>
                                            )}
                                            <span />
                                            <button
                                                type="button"
                                                className="account-icon-button"
                                                aria-label={`Remove ${member.email} from project`}
                                                onClick={() => handleRemoveProjectMember(member)}
                                            >
                                                <Trash2 size={13} />
                                            </button>
                                        </div>
                                    ))}
                                    {projectId && projectMembers.length === 0 && (
                                        <p className="account-empty-state">
                                            No project members yet.
                                        </p>
                                    )}
                                </div>
                            </section>
                        </>
                    )}
                </>
            )}
        </div>
    );
}
