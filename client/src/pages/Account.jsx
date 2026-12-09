import React, { useEffect, useState } from 'react';
import { authApi } from '../api/auth';
import { Building2, Copy, Link as LinkIcon, Settings, ShieldCheck } from 'lucide-react';

export default function Account() {
    const [currentPassword, setCurrentPassword] = useState('');
    const [newPassword, setNewPassword] = useState('');
    const [message, setMessage] = useState({ text: '', type: '' });
    const [loading, setLoading] = useState(false);
    const [inviteLink, setInviteLink] = useState('');
    const [inviteLoading, setInviteLoading] = useState(false);
    const [workspaces, setWorkspaces] = useState([]);
    const [organizations, setOrganizations] = useState([]);
    const [isAdmin, setIsAdmin] = useState(false);
    const [organizationName, setOrganizationName] = useState('');
    const [projectName, setProjectName] = useState('');
    const [organizationId, setOrganizationId] = useState('');
    const [inviteCopied, setInviteCopied] = useState(false);
    const [workspaceLoading, setWorkspaceLoading] = useState(false);
    const [inviteProjectId, setInviteProjectId] = useState(
        () => window.localStorage.getItem('selectedProjectId') || ''
    );
    const [inviteRole, setInviteRole] = useState('analyst');

    useEffect(() => {
        const loadAccountWorkspaces = async () => {
            try {
                const user = await authApi.getMe();
                const admin = user.role === 'admin';
                setIsAdmin(admin);
                const available = await authApi.getWorkspaces();
                setWorkspaces(available);
                if (!available.some(project => String(project.project_id) === inviteProjectId)) {
                    setInviteProjectId(available.length === 1 ? String(available[0].project_id) : '');
                }
                if (admin) {
                    const orgs = await authApi.getOrganizations();
                    setOrganizations(orgs);
                    setOrganizationId(current => orgs.some(org => String(org.id) === current)
                        ? current
                        : orgs.length === 1 ? String(orgs[0].id) : '');
                }
            } catch (error) {
                console.error('Failed to load account workspaces:', error);
                setMessage({ text: 'Unable to load organizations and project memberships.', type: 'error' });
            }
        };
        loadAccountWorkspaces();
    }, []);

    const handlePasswordChange = async (e) => {
        e.preventDefault();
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

    const handleGenerateInvite = async () => {
        setInviteLoading(true);
        setInviteLink('');
        try {
            if (!inviteProjectId) {
                setMessage({ text: 'Select a project before generating an invite.', type: 'error' });
                return;
            }
            const data = await authApi.generateInvite(Number(inviteProjectId), inviteRole);
            setInviteLink(data.link);
        } catch (err) {
            setMessage({ text: err.message || 'Failed to generate invite.', type: 'error' });
        } finally {
            setInviteLoading(false);
        }
    };

    const handleCopyInvite = async () => {
        try {
            await navigator.clipboard.writeText(inviteLink);
            setInviteCopied(true);
            setTimeout(() => setInviteCopied(false), 1800);
        } catch (error) {
            setMessage({ text: 'Could not copy the invitation link. Copy it from the field instead.', type: 'error' });
        }
    };

    const handleCreateOrganization = async (event) => {
        event.preventDefault();
        setWorkspaceLoading(true);
        setMessage({ text: '', type: '' });
        try {
            const organization = await authApi.createOrganization(organizationName);
            const organizations = await authApi.getOrganizations();
            setOrganizations(organizations);
            setOrganizationId(String(organization.id));
            setOrganizationName('');
            setMessage({ text: `Organization "${organization.name}" created. Create a project to invite members.`, type: 'success' });
        } catch (error) {
            setMessage({ text: error.message || 'Failed to create organization.', type: 'error' });
        } finally {
            setWorkspaceLoading(false);
        }
    };

    const handleCreateProject = async (event) => {
        event.preventDefault();
        setWorkspaceLoading(true);
        setMessage({ text: '', type: '' });
        try {
            const project = await authApi.createProject(organizationId, projectName);
            const available = await authApi.getWorkspaces();
            setWorkspaces(available);
            setInviteProjectId(String(project.id));
            setProjectName('');
            window.localStorage.setItem('selectedProjectId', String(project.id));
            window.dispatchEvent(new Event('truth:workspaces-changed'));
            setMessage({ text: `Project "${project.name}" created and selected. You can now invite members.`, type: 'success' });
        } catch (error) {
            setMessage({ text: error.message || 'Failed to create project.', type: 'error' });
        } finally {
            setWorkspaceLoading(false);
        }
    };

    return (
        <div className="account-page">
            <header className="account-page-header">
                <span className="account-page-icon"><Settings size={18} /></span>
                <div>
                    <p className="account-eyebrow">Workspace settings</p>
                    <h1>Account</h1>
                    <p>Manage your sign-in security and organization access.</p>
                </div>
            </header>

            {message.text && (
                <div className={`account-message ${message.type}`} role={message.type === 'error' ? 'alert' : 'status'}>
                    {message.text}
                </div>
            )}

            <section className="account-card">
                <div className="account-card-heading">
                    <div>
                        <h2>Sign-in security</h2>
                        <p>Update the password used to access your workspace.</p>
                    </div>
                    <ShieldCheck size={18} />
                </div>
                <form onSubmit={handlePasswordChange} className="account-form">
                    <label htmlFor="current-password">Current password</label>
                    <input id="current-password" type="password" autoComplete="current-password" required
                        value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} />
                    <label htmlFor="new-password">New password</label>
                    <input id="new-password" type="password" autoComplete="new-password" required minLength={8}
                        value={newPassword} onChange={event => setNewPassword(event.target.value)} />
                    <div className="account-form-actions">
                        <button type="submit" className="btn btn-primary" disabled={loading}>
                            {loading ? 'Updating…' : 'Update password'}
                        </button>
                    </div>
                </form>
            </section>

            {isAdmin && (
                <>
                    <section className="account-card">
                        <div className="account-card-heading">
                            <div>
                                <h2>Organizations and projects</h2>
                                <p>Projects separate investigation work and member access.</p>
                            </div>
                            <Building2 size={18} />
                        </div>
                        <form onSubmit={handleCreateOrganization} className="account-inline-form">
                            <label className="account-field">
                                <span>New organization</span>
                                <input required maxLength={200} value={organizationName}
                                    onChange={event => setOrganizationName(event.target.value)}
                                    placeholder="Organization name" />
                            </label>
                            <button type="submit" className="btn btn-secondary" disabled={workspaceLoading}>
                                Create organization
                            </button>
                        </form>
                        <form onSubmit={handleCreateProject} className="account-inline-form">
                            <label className="account-field">
                                <span>Organization</span>
                                <select required value={organizationId} onChange={event => setOrganizationId(event.target.value)}>
                                    <option value="">Select an organization</option>
                                    {organizations.map(organization => (
                                        <option key={organization.id} value={String(organization.id)}>{organization.name}</option>
                                    ))}
                                </select>
                            </label>
                            <label className="account-field">
                                <span>New project</span>
                                <input required maxLength={200} value={projectName}
                                    onChange={event => setProjectName(event.target.value)}
                                    placeholder="Project name" />
                            </label>
                            <button type="submit" className="btn btn-primary" disabled={workspaceLoading || !organizationId}>
                                Create project
                            </button>
                        </form>
                    </section>

                    <section className="account-card">
                        <div className="account-card-heading">
                            <div>
                                <h2>Invite a project member</h2>
                                <p>Invitations grant access to one project and expire after seven days.</p>
                            </div>
                            <LinkIcon size={18} />
                        </div>
                        <div className="account-inline-form">
                            <label className="account-field">
                                <span>Project</span>
                                <select value={inviteProjectId} onChange={event => setInviteProjectId(event.target.value)}>
                                    <option value="">Select a project</option>
                                    {workspaces.map(project => (
                                        <option key={project.project_id} value={String(project.project_id)}>
                                            {project.organization_name} / {project.project_name}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <label className="account-field role-field">
                                <span>Access</span>
                                <select value={inviteRole} onChange={event => setInviteRole(event.target.value)}>
                                    <option value="analyst">Analyst</option>
                                    <option value="viewer">Viewer</option>
                                </select>
                            </label>
                            <button onClick={handleGenerateInvite} className="btn btn-primary"
                                disabled={inviteLoading || !inviteProjectId}>
                                {inviteLoading ? 'Creating link…' : 'Create invite link'}
                            </button>
                        </div>
                        {inviteLink && (
                            <div className="account-invite-link">
                                <input aria-label="Invitation link" readOnly value={inviteLink} />
                                <button type="button" className="btn btn-secondary" onClick={handleCopyInvite}>
                                    <Copy size={14} /> {inviteCopied ? 'Copied' : 'Copy link'}
                                </button>
                            </div>
                        )}
                    </section>
                </>
            )}
        </div>
    );
}
