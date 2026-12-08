import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { authApi } from '../api/auth';
import { Settings, Link as LinkIcon, LogOut } from 'lucide-react';

export default function Account() {
    const navigate = useNavigate();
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

    const handleLogout = async () => {
        await authApi.logout().catch(() => {});
        navigate('/login');
    };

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
        <div style={{ padding: '40px', maxWidth: '600px', margin: '0 auto', color: 'white' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '30px' }}>
                <Settings size={28} color="#00f2fe" />
                <h1 style={{ margin: 0 }}>Account Settings</h1>
            </div>

            {message.text && (
                <div role={message.type === 'error' ? 'alert' : 'status'} style={{
                    padding: '10px', borderRadius: '6px', marginBottom: '20px', fontSize: '14px',
                    background: message.type === 'error' ? 'rgba(239, 68, 68, 0.1)' : 'rgba(34, 197, 94, 0.1)',
                    color: message.type === 'error' ? '#ef4444' : '#22c55e',
                    border: `1px solid ${message.type === 'error' ? 'rgba(239, 68, 68, 0.2)' : 'rgba(34, 197, 94, 0.2)'}`
                }}>
                    {message.text}
                </div>
            )}

            {/* Change Password Panel */}
            <div style={{ background: '#111', padding: '30px', borderRadius: '12px', border: '1px solid #333', marginBottom: '30px' }}>
                <h2 style={{ fontSize: '18px', marginBottom: '20px', borderBottom: '1px solid #222', paddingBottom: '10px' }}>Change Password</h2>

                <form onSubmit={handlePasswordChange} style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
                    <div>
                        <label style={{ display: 'block', marginBottom: '5px', fontSize: '12px', color: '#888' }}>Current Password</label>
                        <input type="password" required value={currentPassword} onChange={e => setCurrentPassword(e.target.value)}
                            style={{ width: '100%', padding: '10px', background: '#222', border: '1px solid #444', color: 'white', borderRadius: '6px' }} />
                    </div>
                    <div>
                        <label style={{ display: 'block', marginBottom: '5px', fontSize: '12px', color: '#888' }}>New Password</label>
                        <input type="password" required minLength={8} value={newPassword} onChange={e => setNewPassword(e.target.value)}
                            style={{ width: '100%', padding: '10px', background: '#222', border: '1px solid #444', color: 'white', borderRadius: '6px' }} />
                    </div>
                    <button type="submit" disabled={loading}
                        style={{ alignSelf: 'flex-start', padding: '10px 20px', background: '#222', color: 'white', border: '1px solid #444', borderRadius: '6px', cursor: 'pointer' }}>
                        {loading ? 'Updating...' : 'Update Password'}
                    </button>
                </form>
            </div>

            {isAdmin && <div style={{ background: '#111', padding: '30px', borderRadius: '12px', border: '1px solid #333', marginBottom: '30px' }}>
                <h2 style={{ fontSize: '18px', marginBottom: '10px', borderBottom: '1px solid #222', paddingBottom: '10px' }}>Create Workspace</h2>
                <p style={{ fontSize: '14px', color: '#888', marginBottom: '20px' }}>Create an organization, then create a project where members can collaborate on investigations and evidence.</p>

                <form onSubmit={handleCreateOrganization} style={{ display: 'flex', gap: 12, marginBottom: 20 }}>
                    <input
                        aria-label="New organization name"
                        required
                        maxLength={200}
                        value={organizationName}
                        onChange={event => setOrganizationName(event.target.value)}
                        placeholder="Organization name"
                        style={{ flex: 1, padding: 10, background: '#222', border: '1px solid #444', color: 'white', borderRadius: 6 }}
                    />
                    <button type="submit" disabled={workspaceLoading}
                        style={{ padding: '10px 16px', background: '#2563eb', color: 'white', border: 'none', borderRadius: 6, cursor: 'pointer' }}>
                        Create Organization
                    </button>
                </form>

                <form onSubmit={handleCreateProject} style={{ display: 'flex', gap: 12 }}>
                    <select
                        aria-label="Organization for new project"
                        required
                        value={organizationId}
                        onChange={event => setOrganizationId(event.target.value)}
                        style={{ flex: 1, padding: 10, background: '#222', border: '1px solid #444', color: 'white', borderRadius: 6 }}
                    >
                        <option value="">Select an organization</option>
                        {organizations.map(organization => (
                            <option key={organization.id} value={String(organization.id)}>{organization.name}</option>
                        ))}
                    </select>
                    <input
                        aria-label="New project name"
                        required
                        maxLength={200}
                        value={projectName}
                        onChange={event => setProjectName(event.target.value)}
                        placeholder="Project name"
                        style={{ flex: 1, padding: 10, background: '#222', border: '1px solid #444', color: 'white', borderRadius: 6 }}
                    />
                    <button type="submit" disabled={workspaceLoading || !organizationId}
                        style={{ padding: '10px 16px', background: '#047857', color: 'white', border: 'none', borderRadius: 6, cursor: 'pointer' }}>
                        Create Project
                    </button>
                </form>
            </div>}

            {/* Admin Invites Panel */}
            {isAdmin && <div style={{ background: '#111', padding: '30px', borderRadius: '12px', border: '1px solid #333' }}>
                <h2 style={{ fontSize: '18px', marginBottom: '10px', borderBottom: '1px solid #222', paddingBottom: '10px' }}>Invite Project Member</h2>
                <p style={{ fontSize: '14px', color: '#888', marginBottom: '20px' }}>Invites grant access only to the selected project and expire after seven days.</p>

                <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
                    <select
                        aria-label="Project for invitation"
                        value={inviteProjectId}
                        onChange={event => setInviteProjectId(event.target.value)}
                        style={{ flex: 1, padding: 10, background: '#222', border: '1px solid #444', color: 'white', borderRadius: 6 }}
                    >
                        <option value="">Select a project</option>
                        {workspaces.map(project => (
                            <option key={project.project_id} value={String(project.project_id)}>
                                {project.organization_name} / {project.project_name}
                            </option>
                        ))}
                    </select>
                    <select
                        aria-label="Project role"
                        value={inviteRole}
                        onChange={event => setInviteRole(event.target.value)}
                        style={{ padding: 10, background: '#222', border: '1px solid #444', color: 'white', borderRadius: 6 }}
                    >
                        <option value="analyst">Analyst</option>
                        <option value="viewer">Viewer</option>
                    </select>
                </div>

                <button onClick={handleGenerateInvite} disabled={inviteLoading || !inviteProjectId}
                    style={{ padding: '10px 20px', background: 'linear-gradient(90deg, #4facfe 0%, #00f2fe 100%)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>
                    {inviteLoading ? 'Generating...' : 'Generate Invite Link'}
                </button>

                {inviteLink && (
                    <div style={{ marginTop: '20px', padding: '15px', background: '#222', border: '1px dashed #555', borderRadius: '6px', display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <LinkIcon size={16} color="#00f2fe" />
                        <input type="text" readOnly value={inviteLink} style={{ flex: 1, background: 'transparent', border: 'none', color: '#00f2fe', outline: 'none' }} />
                        <button onClick={() => navigator.clipboard.writeText(inviteLink)} style={{ background: '#333', color: 'white', border: 'none', padding: '5px 10px', borderRadius: '4px', cursor: 'pointer', fontSize: '12px' }}>
                            Copy
                        </button>
                    </div>
                )}
            </div>}
            {/* Logout */}
            <div style={{ marginTop: 30 }}>
                <button
                    onClick={handleLogout}
                    style={{
                        display: 'flex', alignItems: 'center', gap: 8,
                        padding: '11px 20px', borderRadius: 8, border: '1px solid rgba(239,68,68,0.3)',
                        background: 'rgba(239,68,68,0.08)', color: '#f87171',
                        cursor: 'pointer', fontSize: 14, fontWeight: 600, transition: 'all 0.2s'
                    }}
                    onMouseEnter={e => { e.currentTarget.style.background = 'rgba(239,68,68,0.18)'; }}
                    onMouseLeave={e => { e.currentTarget.style.background = 'rgba(239,68,68,0.08)'; }}
                >
                    <LogOut size={15} />
                    Sign Out
                </button>
            </div>
        </div>
    );
}
