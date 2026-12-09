import { apiBase, getFetchOptions } from './index';

export const authApi = {
    login: async (email, password) => {
        const r = await fetch(`${apiBase}/auth/login`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ email, password })
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Login failed');
        return data;
    },

    register: async (token, email, password) => {
        const r = await fetch(`${apiBase}/auth/register`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ token, email, password })
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Registration failed');
        return data;
    },

    verifyInvite: async (token) => {
        const r = await fetch(`${apiBase}/auth/verify-invite?token=${encodeURIComponent(token)}`, {
            ...getFetchOptions()
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Invite verify failed');
        return data;
    },

    acceptInvite: async (token) => {
        const r = await fetch(`${apiBase}/auth/accept-invite`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ token }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Invitation acceptance failed');
        return data;
    },

    generateInvite: async (invitation) => {
        const r = await fetch(`${apiBase}/auth/invite`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify(invitation),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Generate invite failed');
        return data;
    },

    changePassword: async (currentPassword, newPassword) => {
        const r = await fetch(`${apiBase}/auth/change-password`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ currentPassword, newPassword })
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Change password failed');
        return data;
    },

    getMe: async () => {
        const controller = new AbortController();
        const timeout = window.setTimeout(() => controller.abort(), 8000);
        let r;
        try {
            r = await fetch(`${apiBase}/auth/me`, {
                ...getFetchOptions(),
                signal: controller.signal,
            });
        } catch (error) {
            if (error?.name === 'AbortError') {
                throw new Error('The server did not respond. Check your connection and try again.');
            }
            throw new Error('Unable to connect to the server. Check your connection and try again.');
        } finally {
            window.clearTimeout(timeout);
        }
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'User fetch failed');
        return data.user;
    },

    getWorkspaces: async () => {
        const r = await fetch(`${apiBase}/auth/workspaces`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Workspace fetch failed');
        return data.workspaces;
    },

    getOrganizations: async () => {
        const r = await fetch(`${apiBase}/auth/organizations`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization fetch failed');
        return data.organizations;
    },

    updateOrganizationStatus: async (organizationId, status) => {
        const r = await fetch(`${apiBase}/auth/platform/organizations/${encodeURIComponent(organizationId)}/status`, {
            ...getFetchOptions(),
            method: 'PATCH',
            body: JSON.stringify({ status }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization status update failed');
        return data;
    },

    getPlatformOwnerInvitations: async () => {
        const r = await fetch(`${apiBase}/auth/platform/owner-invitations`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Owner invitation fetch failed');
        return data.invitations;
    },

    getOrganizationMembers: async (organizationId) => {
        const r = await fetch(`${apiBase}/auth/organizations/${encodeURIComponent(organizationId)}/members`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization member fetch failed');
        return data.members;
    },

    getOrganizationProjects: async (organizationId) => {
        const r = await fetch(`${apiBase}/auth/organizations/${encodeURIComponent(organizationId)}/projects`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization project fetch failed');
        return data.projects;
    },

    getOrganizationInvitations: async (organizationId) => {
        const r = await fetch(`${apiBase}/auth/organizations/${encodeURIComponent(organizationId)}/invitations`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization invitation fetch failed');
        return data.invitations;
    },

    revokeInvitation: async (invitationId) => {
        const r = await fetch(`${apiBase}/auth/invitations/${encodeURIComponent(invitationId)}`, {
            ...getFetchOptions(),
            method: 'DELETE',
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Invitation revocation failed');
        return data;
    },

    getProjectMembers: async (projectId) => {
        const r = await fetch(`${apiBase}/auth/projects/${encodeURIComponent(projectId)}/members`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Project member fetch failed');
        return data.members;
    },

    getProjectInvitations: async (projectId) => {
        const r = await fetch(`${apiBase}/auth/projects/${encodeURIComponent(projectId)}/invitations`, getFetchOptions());
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Project invitation fetch failed');
        return data.invitations;
    },

    assignProjectMember: async (projectId, userId, role) => {
        const r = await fetch(`${apiBase}/auth/projects/${encodeURIComponent(projectId)}/members`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ user_id: userId, role }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Project member assignment failed');
        return data;
    },

    updateOrganizationMemberRole: async (organizationId, userId, role) => {
        const r = await fetch(`${apiBase}/auth/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`, {
            ...getFetchOptions(),
            method: 'PATCH',
            body: JSON.stringify({ role }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization role update failed');
        return data;
    },

    removeOrganizationMember: async (organizationId, userId) => {
        const r = await fetch(`${apiBase}/auth/organizations/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(userId)}`, {
            ...getFetchOptions(),
            method: 'DELETE',
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization member removal failed');
        return data;
    },

    updateProjectMemberRole: async (projectId, userId, role) => {
        const r = await fetch(`${apiBase}/auth/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`, {
            ...getFetchOptions(),
            method: 'PATCH',
            body: JSON.stringify({ role }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Project role update failed');
        return data;
    },

    removeProjectMember: async (projectId, userId) => {
        const r = await fetch(`${apiBase}/auth/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(userId)}`, {
            ...getFetchOptions(),
            method: 'DELETE',
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Project member removal failed');
        return data;
    },

    createOrganization: async (name, ownerEmail) => {
        const r = await fetch(`${apiBase}/auth/organizations`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ name, owner_email: ownerEmail }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Organization creation failed');
        return data;
    },

    createProject: async (organizationId, name) => {
        const r = await fetch(`${apiBase}/auth/organizations/${encodeURIComponent(organizationId)}/projects`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ name }),
        });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || 'Project creation failed');
        return data;
    },

    logout: async () => {
        const r = await fetch(`${apiBase}/auth/logout`, {
            ...getFetchOptions(),
            method: 'POST'
        });
        return r.json();
    }
};
