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

    generateInvite: async (projectId, projectRole = 'analyst') => {
        const r = await fetch(`${apiBase}/auth/invite`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ project_id: projectId, project_role: projectRole }),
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

    createOrganization: async (name) => {
        const r = await fetch(`${apiBase}/auth/organizations`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ name }),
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
