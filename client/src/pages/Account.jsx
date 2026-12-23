import React, { useEffect, useMemo, useState } from 'react';
import {
    Archive, Building2, Copy, Key, Link as LinkIcon, Pause,
    Plus, RotateCcw, Settings, ShieldCheck, Trash2, Users, X,
} from 'lucide-react';
import { authApi } from '../api/auth';
import { api } from '../api';

const roleLabel = r => ({
    owner: 'Owner', admin: 'Org admin', member: 'Member',
    manager: 'Manager', analyst: 'Analyst', viewer: 'Viewer',
}[r] || r);

function copyText(text) {
    if (navigator.clipboard) {
        navigator.clipboard.writeText(text).catch(() => {});
    } else {
        const el = document.createElement('textarea');
        el.value = text;
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
    }
}

export default function Account() {
    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword]         = useState('');
    const [pwMessage, setPwMessage]             = useState({ text: '', type: '' });
    const [pwLoading, setPwLoading]             = useState(false);

    const [workspaces, setWorkspaces]         = useState([]);
    const [organizations, setOrganizations]   = useState([]);
    const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);

    const [organizationId, setOrganizationId]           = useState('');
    const [organizationProjects, setOrganizationProjects] = useState([]);
    const [organizationMembers, setOrganizationMembers]   = useState([]);
    const [pendingInvitations, setPendingInvitations]     = useState([]);
    const [platformOwnerInvitations, setPlatformOwnerInvitations] = useState([]);

    const [projectId, setProjectId]                   = useState('');
    const [projectMembers, setProjectMembers]         = useState([]);
    const [memberToAssign, setMemberToAssign]         = useState('');
    const [assignmentRole, setAssignmentRole]         = useState('analyst');

    const [organizationName, setOrganizationName]       = useState('');
    const [ownerEmail, setOwnerEmail]                   = useState('');
    const [ownerInviteLink, setOwnerInviteLink]         = useState('');
    const [ownerInviteCopied, setOwnerInviteCopied]     = useState(false);

    const [projectName, setProjectName]           = useState('');
    const [inviteEmail, setInviteEmail]           = useState('');
    const [inviteOrgRole, setInviteOrgRole]       = useState('member');
    const [inviteProjectId, setInviteProjectId]   = useState('');
    const [inviteProjectRole, setInviteProjectRole] = useState('analyst');
    const [inviteLink, setInviteLink]             = useState('');
    const [inviteCopied, setInviteCopied]         = useState(false);
    const [inviteLoading, setInviteLoading]       = useState(false);

    const [orgStatusFilter, setOrgStatusFilter]   = useState('all');
    const [lifecycleUpdating, setLifecycleUpdating] = useState('');

    const [message, setMessage] = useState({ text: '', type: '' });
    const [loadingWorkspace, setLoadingWorkspace] = useState(false);

    // Developer API keys
    const [apiKeys, setApiKeys]       = useState([]);
    const [keysLoading, setKeysLoading] = useState(false);
    const [newKeyValue, setNewKeyValue] = useState('');
    const [keyCopied, setKeyCopied]   = useState(false);

    const selectedOrg = organizations.find(o => String(o.id) === organizationId);
    const manageableOrgs = organizations.filter(o =>
        ['owner', 'admin'].includes(o.role) ||
        workspaces.some(p => String(p.organization_id) === String(o.id) && p.role === 'manager')
    );
    const canManageOrg = selectedOrg?.status === 'active' && ['owner', 'admin'].includes(selectedOrg?.role);

    const managedProjects = useMemo(() => {
        if (canManageOrg) return organizationProjects;
        return workspaces.filter(p => String(p.organization_id) === organizationId && p.role === 'manager');
    }, [canManageOrg, organizationId, organizationProjects, workspaces]);

    const msg = (text, type = 'success') => setMessage({ text, type });
    const clearMsg = () => setMessage({ text: '', type: '' });

    // Load everything on mount
    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            setLoadingWorkspace(true);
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
                        const invites = await authApi.getPlatformOwnerInvitations();
                        if (!cancelled) setPlatformOwnerInvitations(invites);
                    } catch {}
                }
                if (cancelled) return;

                const stored = window.localStorage.getItem('selectedProjectId');
                const selected = available.find(p => String(p.project_id) === stored);
                const orgManager = orgs.find(o => ['owner', 'admin'].includes(o.role));
                const orgId = selected
                    ? String(selected.organization_id)
                    : orgManager ? String(orgManager.id) : (orgs[0] ? String(orgs[0].id) : '');
                setOrganizationId(orgId);
            } catch (e) {
                if (!cancelled) msg(e.message || 'Failed to load workspace data.', 'error');
            } finally {
                if (!cancelled) setLoadingWorkspace(false);
            }
        };
        load();
        return () => { cancelled = true; };
    }, []);

    // Load org details when org changes
    useEffect(() => {
        if (!organizationId) return;
        const load = async () => {
            try {
                const [members, projects, invitations] = await Promise.all([
                    authApi.getOrganizationMembers(organizationId),
                    authApi.getOrganizationProjects(organizationId),
                    authApi.getOrganizationInvitations(organizationId),
                ]);
                setOrganizationMembers(members);
                setOrganizationProjects(projects);
                setPendingInvitations(invitations.filter(i => !i.used));
                setProjectId('');
                setProjectMembers([]);
                setMemberToAssign('');
            } catch (e) {
                msg(e.message || 'Failed to load org details.', 'error');
            }
        };
        load();
    }, [organizationId]);

    // Load project members when project changes
    useEffect(() => {
        if (!projectId) return;
        authApi.getProjectMembers(projectId)
            .then(setProjectMembers)
            .catch(e => msg(e.message, 'error'));
    }, [projectId]);

    // Load API keys
    useEffect(() => {
        if (!isPlatformAdmin) return;
        setKeysLoading(true);
        api.getApiKeys()
            .then(data => setApiKeys(data?.keys || []))
            .catch(() => {})
            .finally(() => setKeysLoading(false));
    }, [isPlatformAdmin]);

    const handlePasswordChange = async (e) => {
        e.preventDefault();
        if (!newPassword || newPassword.length < 8) {
            setPwMessage({ text: 'New password must be at least 8 characters.', type: 'error' });
            return;
        }
        setPwLoading(true);
        setPwMessage({ text: '', type: '' });
        try {
            await authApi.changePassword(currentPassword, newPassword);
            setPwMessage({ text: 'Password updated successfully.', type: 'success' });
            setCurrentPassword('');
            setNewPassword('');
        } catch (e) {
            setPwMessage({ text: e.message || 'Failed to update password.', type: 'error' });
        } finally {
            setPwLoading(false);
        }
    };

    const handleCreateOrg = async (e) => {
        e.preventDefault();
        if (!organizationName.trim()) return;
        try {
            await authApi.createOrganization(organizationName.trim(), ownerEmail.trim() || undefined);
            const orgs = await authApi.getOrganizations();
            setOrganizations(orgs);
            setOrganizationName('');
            setOwnerEmail('');
            msg('Organization created.');
            window.dispatchEvent(new Event('truth:workspaces-changed'));
        } catch (e) {
            msg(e.message || 'Failed to create organization.', 'error');
        }
    };

    const handleCreateProject = async (e) => {
        e.preventDefault();
        if (!organizationId || !projectName.trim()) return;
        try {
            await authApi.createProject(organizationId, projectName.trim());
            const projects = await authApi.getOrganizationProjects(organizationId);
            setOrganizationProjects(projects);
            setProjectName('');
            msg('Project created.');
            window.dispatchEvent(new Event('truth:workspaces-changed'));
        } catch (e) {
            msg(e.message || 'Failed to create project.', 'error');
        }
    };

    const handleGenerateInvite = async (e) => {
        e.preventDefault();
        if (!organizationId) return;
        setInviteLoading(true);
        try {
            const result = await authApi.generateInvite({
                organization_id: organizationId,
                project_id: inviteProjectId || undefined,
                project_role: inviteProjectRole || 'analyst',
            });
            const link = `${window.location.origin}/signup?token=${result.token}`;
            setInviteLink(link);
            setInviteCopied(false);
        } catch (e) {
            msg(e.message || 'Failed to generate invite.', 'error');
        } finally {
            setInviteLoading(false);
        }
    };

    const handleGenerateOwnerInvite = async (e) => {
        e.preventDefault();
        if (!organizationId) return;
        try {
            const result = await authApi.generateInvite({ organization_id: organizationId, is_owner_invite: true });
            const link = `${window.location.origin}/signup?token=${result.token}`;
            setOwnerInviteLink(link);
            setOwnerInviteCopied(false);
        } catch (e) {
            msg(e.message || 'Failed to generate owner invite.', 'error');
        }
    };

    const handleUpdateOrgStatus = async (orgId, status) => {
        setLifecycleUpdating(orgId);
        try {
            await authApi.updateOrganizationStatus(orgId, status);
            const orgs = await authApi.getOrganizations();
            setOrganizations(orgs);
            msg(`Organization ${status}.`);
        } catch (e) {
            msg(e.message, 'error');
        } finally {
            setLifecycleUpdating('');
        }
    };

    const handleAssignProjectMember = async (e) => {
        e.preventDefault();
        if (!projectId || !memberToAssign) return;
        try {
            await authApi.assignProjectMember(projectId, Number(memberToAssign), assignmentRole);
            const members = await authApi.getProjectMembers(projectId);
            setProjectMembers(members);
            setMemberToAssign('');
            msg('Member assigned to project.');
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    const handleRemoveOrgMember = async (userId) => {
        if (!organizationId) return;
        try {
            await authApi.removeOrganizationMember(organizationId, userId);
            setOrganizationMembers(prev => prev.filter(m => m.id !== userId));
            msg('Member removed.');
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    const handleUpdateOrgMemberRole = async (userId, role) => {
        try {
            await authApi.updateOrganizationMemberRole(organizationId, userId, role);
            setOrganizationMembers(prev => prev.map(m => m.id === userId ? { ...m, role } : m));
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    const handleRemoveProjectMember = async (userId) => {
        if (!projectId) return;
        try {
            await authApi.removeProjectMember(projectId, userId);
            setProjectMembers(prev => prev.filter(m => m.id !== userId));
            msg('Member removed from project.');
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    const handleRevokeInvitation = async (invId) => {
        try {
            await authApi.revokeInvitation(invId);
            setPendingInvitations(prev => prev.filter(i => i.id !== invId));
            msg('Invitation revoked.');
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    const handleGenerateApiKey = async () => {
        try {
            const result = await api.generateApiKey();
            setNewKeyValue(result.key || result.api_key || '');
            setKeyCopied(false);
            const keys = await api.getApiKeys();
            setApiKeys(keys?.keys || []);
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    const handleRevokeApiKey = async (keyId) => {
        try {
            await api.revokeApiKey(keyId);
            setApiKeys(prev => prev.map(k => k.id === keyId ? { ...k, active: false } : k));
            msg('Key revoked.');
        } catch (e) {
            msg(e.message, 'error');
        }
    };

    return (
        <div className="account-page">
            <div className="account-page-header">
                <div className="account-page-icon"><Settings size={18} /></div>
                <div>
                    <p className="account-eyebrow">Workspace</p>
                    <h1>Account & access</h1>
                    <p>Manage your profile, organization membership, and project access.</p>
                </div>
            </div>

            {message.text && (
                <div className={`notice notice-${message.type === 'error' ? 'error' : 'success'}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    {message.text}
                    <button className="icon-button sm" onClick={clearMsg}><X size={14} /></button>
                </div>
            )}

            {/* ── Profile ── */}
            <div className="account-card">
                <div className="account-card-heading">
                    <div>
                        <h2>Profile</h2>
                        <p>Change your password.</p>
                    </div>
                    <ShieldCheck size={16} />
                </div>
                <form className="account-form" onSubmit={handlePasswordChange}>
                    <label>
                        Current password
                        <input type="password" autoComplete="current-password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} />
                    </label>
                    <label>
                        New password
                        <input type="password" autoComplete="new-password" value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder="8+ characters" />
                    </label>
                    <div className="account-form-actions">
                        <button type="submit" className="btn btn-primary btn-sm" disabled={pwLoading}>
                            {pwLoading ? 'Updating…' : 'Update password'}
                        </button>
                        {pwMessage.text && (
                            <span className={`notice notice-${pwMessage.type === 'error' ? 'error' : 'success'}`} style={{ marginLeft: 10, padding: '4px 10px', display: 'inline-block' }}>
                                {pwMessage.text}
                            </span>
                        )}
                    </div>
                </form>
            </div>

            {/* ── My workspaces ── */}
            <div className="account-card">
                <div className="account-card-heading">
                    <div>
                        <h2>My workspaces</h2>
                        <p>Projects you're a member of.</p>
                    </div>
                    <Users size={16} />
                </div>
                {workspaces.length === 0 ? (
                    <p className="account-empty-state">You don't have access to any projects yet.</p>
                ) : (
                    <div className="account-member-list">
                        {workspaces.map(p => (
                            <div key={p.project_id} className="account-member-row">
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    <strong style={{ fontSize: 12 }}>{p.organization_name}</strong>
                                    <span style={{ color: 'var(--text-muted)', fontSize: 11, marginLeft: 6 }}>/ {p.project_name}</span>
                                </span>
                                <span className="account-role-label">{p.organization_id ? '' : ''}</span>
                                <span className={`badge ${p.role === 'manager' || p.role === 'owner' ? 'badge-blue' : 'badge-gray'}`} style={{ fontSize: 10 }}>
                                    {roleLabel(p.role)}
                                </span>
                                <span />
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* ── Organization management (owners / admins) ── */}
            {manageableOrgs.length > 0 && (
                <div className="account-card">
                    <div className="account-card-heading">
                        <div>
                            <h2>Organization management</h2>
                            <p>Manage members, projects, and invitations for organizations you administer.</p>
                        </div>
                        <Building2 size={16} />
                    </div>

                    {/* Org switcher */}
                    <div className="account-field" style={{ maxWidth: 360 }}>
                        <span>Select organization</span>
                        <select value={organizationId} onChange={e => setOrganizationId(e.target.value)}>
                            {manageableOrgs.map(o => (
                                <option key={o.id} value={String(o.id)}>{o.name}</option>
                            ))}
                        </select>
                    </div>

                    {organizationId && canManageOrg && (
                        <>
                            {/* Members */}
                            <div>
                                <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Members</h3>
                                {organizationMembers.length === 0 ? (
                                    <p className="account-empty-state">No members.</p>
                                ) : (
                                    <div className="account-member-list">
                                        {organizationMembers.map(m => (
                                            <div key={m.id} className="account-member-row">
                                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.email}</span>
                                                <span className="account-role-label">{roleLabel(m.role)}</span>
                                                <select
                                                    value={m.role}
                                                    onChange={e => handleUpdateOrgMemberRole(m.id, e.target.value)}
                                                    aria-label={`Role for ${m.email}`}
                                                >
                                                    <option value="owner">Owner</option>
                                                    <option value="admin">Org admin</option>
                                                    <option value="member">Member</option>
                                                </select>
                                                <button className="account-icon-button" onClick={() => handleRemoveOrgMember(m.id)} aria-label={`Remove ${m.email}`}>
                                                    <Trash2 size={13} />
                                                </button>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Invite member */}
                            <div>
                                <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Invite to project</h3>
                                <form onSubmit={handleGenerateInvite} className="account-inline-form" style={{ flexWrap: 'wrap', gap: 10 }}>
                                    <div className="account-field">
                                        <span>Project</span>
                                        <select value={inviteProjectId} onChange={e => setInviteProjectId(e.target.value)}>
                                            <option value="">Select project…</option>
                                            {organizationProjects.map(p => (
                                                <option key={p.id} value={String(p.id)}>{p.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="account-field role-field">
                                        <span>Role</span>
                                        <select value={inviteProjectRole} onChange={e => setInviteProjectRole(e.target.value)}>
                                            <option value="analyst">Analyst</option>
                                            <option value="viewer">Viewer</option>
                                        </select>
                                    </div>
                                    <button type="submit" className="btn btn-primary btn-sm" disabled={inviteLoading} style={{ marginTop: 18 }}>
                                        {inviteLoading ? 'Generating…' : 'Generate invite link'}
                                    </button>
                                </form>
                                {inviteLink && (
                                    <div className="account-invite-link" style={{ marginTop: 10 }}>
                                        <input type="text" readOnly value={inviteLink} aria-label="Invitation link" />
                                        <button
                                            className="btn btn-secondary btn-sm"
                                            onClick={() => { copyText(inviteLink); setInviteCopied(true); setTimeout(() => setInviteCopied(false), 2000); }}
                                        >
                                            <Copy size={12} /> {inviteCopied ? 'Copied!' : 'Copy'}
                                        </button>
                                    </div>
                                )}
                            </div>

                            {/* Pending invitations */}
                            {pendingInvitations.length > 0 && (
                                <div className="account-pending-invitations">
                                    <h3>Pending invitations ({pendingInvitations.length})</h3>
                                    {pendingInvitations.map(inv => (
                                        <div key={inv.id} className="account-invitation-row">
                                            <span>{inv.email || 'Open invite'}</span>
                                            <span style={{ color: 'var(--text-muted)' }}>Expires {inv.expires_at ? new Date(inv.expires_at).toLocaleDateString() : '—'}</span>
                                            <span className={`badge ${inv.project_id ? 'badge-blue' : 'badge-gray'}`} style={{ fontSize: 10 }}>
                                                {inv.project_role || 'member'}
                                            </span>
                                            <button className="account-icon-button" onClick={() => handleRevokeInvitation(inv.id)} aria-label="Revoke invitation">
                                                <X size={13} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            )}

                            {/* Create project */}
                            <div>
                                <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Create project</h3>
                                <form onSubmit={handleCreateProject} className="account-inline-form">
                                    <div className="account-field account-nested-form">
                                        <span>Project name</span>
                                        <input
                                            type="text"
                                            placeholder="e.g. Operation Sandstorm"
                                            value={projectName}
                                            onChange={e => setProjectName(e.target.value)}
                                            required
                                        />
                                    </div>
                                    <button type="submit" className="btn btn-primary btn-sm" style={{ marginTop: 18 }}>
                                        <Plus size={12} /> Create
                                    </button>
                                </form>
                            </div>

                            {/* Project member assignment */}
                            {organizationProjects.length > 0 && (
                                <div>
                                    <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Project members</h3>
                                    <div className="account-field account-project-select" style={{ maxWidth: 300, marginBottom: 12 }}>
                                        <span>Select project</span>
                                        <select value={projectId} onChange={e => setProjectId(e.target.value)}>
                                            <option value="">Select project…</option>
                                            {organizationProjects.map(p => (
                                                <option key={p.id} value={String(p.id)}>{p.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    {projectId && (
                                        <>
                                            {projectMembers.length > 0 && (
                                                <div className="account-member-list" style={{ marginBottom: 12 }}>
                                                    {projectMembers.map(m => (
                                                        <div key={m.id} className="account-member-row">
                                                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.email}</span>
                                                            <span className="account-role-label">{roleLabel(m.role)}</span>
                                                            <span className={`badge ${m.role === 'analyst' ? 'badge-blue' : 'badge-gray'}`} style={{ fontSize: 10 }}>{roleLabel(m.role)}</span>
                                                            <button className="account-icon-button" onClick={() => handleRemoveProjectMember(m.id)} aria-label={`Remove ${m.email}`}>
                                                                <Trash2 size={13} />
                                                            </button>
                                                        </div>
                                                    ))}
                                                </div>
                                            )}
                                            <form onSubmit={handleAssignProjectMember} className="account-inline-form">
                                                <div className="account-field account-nested-form">
                                                    <span>Add existing member</span>
                                                    <select value={memberToAssign} onChange={e => setMemberToAssign(e.target.value)}>
                                                        <option value="">Select member…</option>
                                                        {organizationMembers
                                                            .filter(m => !projectMembers.find(pm => pm.id === m.id))
                                                            .map(m => (
                                                                <option key={m.id} value={String(m.id)}>{m.email}</option>
                                                            ))
                                                        }
                                                    </select>
                                                </div>
                                                <div className="account-field role-field">
                                                    <span>Role</span>
                                                    <select value={assignmentRole} onChange={e => setAssignmentRole(e.target.value)}>
                                                        <option value="analyst">Analyst</option>
                                                        <option value="viewer">Viewer</option>
                                                    </select>
                                                </div>
                                                <button type="submit" className="btn btn-primary btn-sm" disabled={!memberToAssign} style={{ marginTop: 18 }}>
                                                    Assign
                                                </button>
                                            </form>
                                        </>
                                    )}
                                </div>
                            )}
                        </>
                    )}
                </div>
            )}

            {/* ── Platform administration (platform admins only) ── */}
            {isPlatformAdmin && (
                <>
                    <div className="account-card">
                        <div className="account-card-heading">
                            <div>
                                <h2>Platform administration</h2>
                                <p>Manage all organizations and owner invitations.</p>
                            </div>
                            <Building2 size={16} />
                        </div>

                        {/* Org filter */}
                        <div className="flex items-center gap-2" style={{ marginBottom: 12 }}>
                            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>Filter:</span>
                            {['all', 'active', 'suspended', 'archived'].map(f => (
                                <button
                                    key={f}
                                    className={`btn btn-sm ${orgStatusFilter === f ? 'btn-primary' : 'btn-secondary'}`}
                                    onClick={() => setOrgStatusFilter(f)}
                                >
                                    {f.charAt(0).toUpperCase() + f.slice(1)}
                                </button>
                            ))}
                        </div>

                        <div className="org-list">
                            {organizations
                                .filter(o => orgStatusFilter === 'all' || o.status === orgStatusFilter)
                                .map(o => (
                                    <div key={o.id} className="org-row">
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <div className="org-row-name">{o.name}</div>
                                            <div className="org-row-meta">ID {o.id} · {o.created_at ? new Date(o.created_at).toLocaleDateString() : '—'}</div>
                                        </div>
                                        <span className={`badge ${o.status === 'active' ? 'badge-green' : o.status === 'suspended' ? 'badge-amber' : 'badge-gray'}`} style={{ fontSize: 10 }}>
                                            {o.status}
                                        </span>
                                        {o.status === 'active' && (
                                            <button
                                                className="btn btn-secondary btn-sm"
                                                onClick={() => handleUpdateOrgStatus(o.id, 'suspended')}
                                                disabled={lifecycleUpdating === o.id}
                                            >
                                                <Pause size={12} /> Suspend
                                            </button>
                                        )}
                                        {o.status === 'suspended' && (
                                            <>
                                                <button
                                                    className="btn btn-primary btn-sm"
                                                    onClick={() => handleUpdateOrgStatus(o.id, 'active')}
                                                    disabled={lifecycleUpdating === o.id}
                                                >
                                                    <RotateCcw size={12} /> Restore
                                                </button>
                                                <button
                                                    className="btn btn-danger btn-sm"
                                                    onClick={() => handleUpdateOrgStatus(o.id, 'archived')}
                                                    disabled={lifecycleUpdating === o.id}
                                                >
                                                    <Archive size={12} /> Archive
                                                </button>
                                            </>
                                        )}
                                    </div>
                                ))}
                        </div>

                        {/* Create org */}
                        <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--border-subtle)' }}>
                            <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Create organization</h3>
                            <form onSubmit={handleCreateOrg} className="account-inline-form" style={{ flexWrap: 'wrap', gap: 10 }}>
                                <div className="account-field account-nested-form">
                                    <span>Organization name</span>
                                    <input type="text" placeholder="e.g. Acme Intelligence Ltd" value={organizationName} onChange={e => setOrganizationName(e.target.value)} required />
                                </div>
                                <div className="account-field">
                                    <span>Owner email <span style={{ color: 'var(--text-muted)', fontWeight: 400, fontSize: 10 }}>(optional — sends invite)</span></span>
                                    <input type="email" placeholder="owner@organisation.com" value={ownerEmail} onChange={e => setOwnerEmail(e.target.value)} />
                                </div>
                                <button type="submit" className="btn btn-primary btn-sm" style={{ marginTop: 18 }}>
                                    <Plus size={12} /> Create
                                </button>
                            </form>
                        </div>

                        {/* Platform owner invitations */}
                        {platformOwnerInvitations.length > 0 && (
                            <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border-subtle)' }}>
                                <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Pending owner invitations</h3>
                                <div className="account-member-list">
                                    {platformOwnerInvitations.map(inv => (
                                        <div key={inv.id} className="account-invitation-row">
                                            <span>{inv.email || 'Open invite'}</span>
                                            <span style={{ color: 'var(--text-muted)' }}>Expires {inv.expires_at ? new Date(inv.expires_at).toLocaleDateString() : '—'}</span>
                                            <span className="badge badge-amber" style={{ fontSize: 10 }}>owner</span>
                                            <button className="account-icon-button" onClick={() => handleRevokeInvitation(inv.id)} aria-label="Revoke">
                                                <X size={13} />
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}

                        {/* Generate org owner invite */}
                        {organizationId && (
                            <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid var(--border-subtle)' }}>
                                <h3 style={{ fontSize: 12.5, fontWeight: 630, marginBottom: 10 }}>Generate owner invite</h3>
                                <form onSubmit={handleGenerateOwnerInvite} className="account-inline-form">
                                    <div className="account-field">
                                        <span>Organization</span>
                                        <select value={organizationId} onChange={e => setOrganizationId(e.target.value)}>
                                            {organizations.filter(o => o.status === 'active').map(o => (
                                                <option key={o.id} value={String(o.id)}>{o.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <button type="submit" className="btn btn-primary btn-sm" style={{ marginTop: 18 }}>
                                        Generate owner invite
                                    </button>
                                </form>
                                {ownerInviteLink && (
                                    <div className="account-invite-link" style={{ marginTop: 10 }}>
                                        <input type="text" readOnly value={ownerInviteLink} aria-label="Owner invitation link" />
                                        <button
                                            className="btn btn-secondary btn-sm"
                                            onClick={() => { copyText(ownerInviteLink); setOwnerInviteCopied(true); setTimeout(() => setOwnerInviteCopied(false), 2000); }}
                                        >
                                            <Copy size={12} /> {ownerInviteCopied ? 'Copied!' : 'Copy'}
                                        </button>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>

                    {/* ── API Keys (platform admin) ── */}
                    <div className="account-card">
                        <div className="account-card-heading">
                            <div>
                                <h2>Developer API keys</h2>
                                <p>B2B API keys for programmatic access to the claims endpoint.</p>
                            </div>
                            <Key size={16} />
                        </div>

                        <button className="btn btn-primary btn-sm" onClick={handleGenerateApiKey}>
                            <Plus size={12} /> Generate new key
                        </button>

                        {newKeyValue && (
                            <div className="notice notice-success" style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
                                <span style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                    {newKeyValue}
                                </span>
                                <button
                                    className="btn btn-secondary btn-sm"
                                    onClick={() => { copyText(newKeyValue); setKeyCopied(true); setTimeout(() => setKeyCopied(false), 2000); }}
                                >
                                    <Copy size={12} /> {keyCopied ? 'Copied!' : 'Copy'}
                                </button>
                                <span style={{ fontSize: 10.5, color: 'var(--color-emerald)' }}>Save this — it won't be shown again.</span>
                            </div>
                        )}

                        {keysLoading ? (
                            <p className="account-empty-state">Loading keys…</p>
                        ) : apiKeys.length === 0 ? (
                            <p className="account-empty-state">No API keys generated yet.</p>
                        ) : (
                            <div className="account-member-list" style={{ marginTop: 10 }}>
                                {apiKeys.map(k => (
                                    <div key={k.id} className="account-member-row">
                                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>{k.prefix}…</span>
                                        <span className={`badge ${k.active ? 'badge-green' : 'badge-gray'}`} style={{ fontSize: 10 }}>{k.active ? 'Active' : 'Revoked'}</span>
                                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{k.tier} · {k.created_at ? new Date(k.created_at).toLocaleDateString() : '—'}</span>
                                        {k.active && (
                                            <button className="account-icon-button" onClick={() => handleRevokeApiKey(k.id)} aria-label="Revoke key">
                                                <Trash2 size={13} />
                                            </button>
                                        )}
                                        {!k.active && <span />}
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
