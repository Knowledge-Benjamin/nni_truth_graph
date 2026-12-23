import React, { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
    BriefcaseBusiness, ClipboardCheck, GitCompare, LogOut, Menu,
    Network, Settings, ShieldCheck, X,
} from 'lucide-react';
import { authApi } from './api/auth';
import ExplorerPane from './pages/ExplorerPane';
import ContradictionsPanel from './pages/ContradictionsPanel';
import HumanReviewQueue from './pages/HumanReviewQueue';
import Login from './pages/Login';
import Signup from './pages/Signup';
import Account from './pages/Account';
import ProtectedRoute from './components/ProtectedRoute';
import Investigations from './pages/Investigations';
import ModelEvaluationReviews from './pages/ModelEvaluationReviews';

function App() {
    const navigate = useNavigate();
    const location = useLocation();
    const [user, setUser] = useState(null);
    const [workspaces, setWorkspaces] = useState([]);
    const [selectedProject, setSelectedProject] = useState(() => window.localStorage.getItem('selectedProjectId') || '');
    const [selectedInvestigationId, setSelectedInvestigationId] = useState(
        () => window.localStorage.getItem('selectedInvestigationId') || ''
    );
    const [selectedInvestigationLabel, setSelectedInvestigationLabel] = useState(
        () => window.localStorage.getItem('selectedInvestigationLabel') || ''
    );
    const [authChecked, setAuthChecked] = useState(false);
    const [startupError, setStartupError] = useState('');
    const [sessionRetry, setSessionRetry] = useState(0);
    const [workspaceError, setWorkspaceError] = useState('');
    const [menuOpen, setMenuOpen] = useState(false);

    const activeWorkspace = workspaces.find(p => String(p.project_id) === selectedProject);
    const hasProjectAccess = Boolean(user && activeWorkspace);
    const canWriteProject = Boolean(hasProjectAccess && ['manager', 'analyst'].includes(activeWorkspace?.role));
    const isPlatformReviewPage = user?.role === 'admin' && location.pathname.startsWith('/evaluation-review');

    const clearInvestigationSelection = () => {
        window.localStorage.removeItem('selectedInvestigationId');
        window.localStorage.removeItem('selectedInvestigationLabel');
        setSelectedInvestigationId('');
        setSelectedInvestigationLabel('');
    };

    useEffect(() => {
        if (location.pathname.startsWith('/login') || location.pathname.startsWith('/signup')) {
            setAuthChecked(true);
            return;
        }
        let cancelled = false;
        setAuthChecked(false);
        setStartupError('');
        const load = async () => {
            try {
                const currentUser = await authApi.getMe();
                if (cancelled) return;
                setUser(currentUser);
                const available = await authApi.getWorkspaces();
                if (cancelled) return;
                setWorkspaces(available);
                const stored = window.localStorage.getItem('selectedProjectId');
                const projectId = available.some(p => String(p.project_id) === stored)
                    ? stored
                    : available.length === 1 ? String(available[0].project_id) : '';
                if (projectId !== stored) clearInvestigationSelection();
                if (projectId) window.localStorage.setItem('selectedProjectId', projectId);
                else window.localStorage.removeItem('selectedProjectId');
                setSelectedProject(projectId);
                setWorkspaceError('');
            } catch (err) {
                if (cancelled) return;
                if (err?.message !== 'Authentication required') {
                    if (err?.message?.startsWith('Unable to connect') || err?.message?.startsWith('The server did not respond')) {
                        setStartupError(err.message);
                    } else {
                        setWorkspaceError(err.message || 'Workspace could not be loaded.');
                    }
                }
                setUser(null);
                setWorkspaces([]);
                setSelectedProject('');
                window.localStorage.removeItem('selectedProjectId');
                clearInvestigationSelection();
            } finally {
                if (!cancelled) setAuthChecked(true);
            }
        };
        load();
        return () => { cancelled = true; };
    }, [location.pathname, sessionRetry]);

    useEffect(() => {
        const refresh = async () => {
            try {
                const available = await authApi.getWorkspaces();
                setWorkspaces(available);
                const stored = window.localStorage.getItem('selectedProjectId');
                const projectId = available.some(p => String(p.project_id) === stored)
                    ? stored
                    : available.length === 1 ? String(available[0].project_id) : '';
                if (projectId !== stored) clearInvestigationSelection();
                if (projectId) window.localStorage.setItem('selectedProjectId', projectId);
                else window.localStorage.removeItem('selectedProjectId');
                setSelectedProject(projectId);
                setWorkspaceError('');
            } catch (err) {
                setWorkspaceError(err.message || 'Workspace could not be refreshed.');
            }
        };
        window.addEventListener('truth:workspaces-changed', refresh);
        return () => window.removeEventListener('truth:workspaces-changed', refresh);
    }, []);

    useEffect(() => {
        const handler = e => {
            setSelectedInvestigationLabel(e.detail?.target || '');
            setSelectedInvestigationId(e.detail?.id ? String(e.detail.id) : '');
            if (e.detail?.id) window.localStorage.setItem('selectedInvestigationLabel', e.detail.target || '');
            else window.localStorage.removeItem('selectedInvestigationLabel');
        };
        window.addEventListener('truth:investigation-changed', handler);
        return () => window.removeEventListener('truth:investigation-changed', handler);
    }, []);

    const activePage = useMemo(() => {
        if (location.pathname.startsWith('/evaluation-review')) return 'evaluation';
        if (location.pathname.startsWith('/review')) return 'review';
        if (location.pathname.startsWith('/contradictions')) return 'contradictions';
        if (location.pathname.startsWith('/account')) return 'account';
        if (location.pathname.startsWith('/graph') || location.pathname.startsWith('/entity') || location.pathname.startsWith('/claim')) return 'graph';
        return 'investigations';
    }, [location.pathname]);

    const navigateTo = path => { navigate(path); setMenuOpen(false); };

    const handleProjectChange = e => {
        const projectId = e.target.value;
        clearInvestigationSelection();
        if (projectId) window.localStorage.setItem('selectedProjectId', projectId);
        else window.localStorage.removeItem('selectedProjectId');
        setSelectedProject(projectId);
        window.location.assign('/investigations');
    };

    const signOut = async () => {
        try { await authApi.logout(); } catch {}
        window.localStorage.removeItem('selectedProjectId');
        clearInvestigationSelection();
        setUser(null);
        navigate('/login', { replace: true });
    };

    // Public routes
    if (location.pathname.startsWith('/login')) return <Login />;
    if (location.pathname.startsWith('/signup')) return <Signup />;

    if (!authChecked) {
        return (
            <div className="app-loading" role="status">
                <span className="loading-mark"><Network size={18} /></span>
                <span className="loading-message">Connecting to workspace…</span>
            </div>
        );
    }

    if (startupError) {
        return (
            <main className="startup-error-page">
                <section className="startup-error-card" role="alert">
                    <span className="startup-error-icon"><Network size={18} /></span>
                    <p className="account-eyebrow">Workspace unavailable</p>
                    <h1>Can't connect right now</h1>
                    <p>{startupError}</p>
                    <button className="btn btn-primary" onClick={() => setSessionRetry(v => v + 1)}>Retry connection</button>
                </section>
            </main>
        );
    }

    const navItems = [
        ...(hasProjectAccess ? [
            { id: 'investigations', label: 'Investigations', icon: BriefcaseBusiness, path: '/investigations' },
            { id: 'graph',          label: 'Knowledge graph', icon: Network,           path: '/graph' },
            { id: 'review',         label: 'Review queue',    icon: ShieldCheck,        path: '/review' },
            { id: 'contradictions', label: 'Conflicts',       icon: GitCompare,         path: '/contradictions' },
        ] : []),
        ...(user?.role === 'admin' ? [
            { id: 'evaluation', label: 'Model evaluation', icon: ClipboardCheck, path: '/evaluation-review' },
        ] : []),
        ...(user ? [{ id: 'account', label: user.role === 'admin' ? 'Platform admin' : 'Account & access', icon: Settings, path: '/account' }] : []),
    ];

    const accountLabel = user?.name || user?.email?.split('@')[0] || 'Account';

    const investigationPrompt = (
        <div className="workspace-gate">
            <div className="gate-icon"><BriefcaseBusiness size={18} /></div>
            <h1>Select an investigation</h1>
            <p>This view is scoped to one investigation. Choose a case to continue.</p>
            <Link className="btn btn-primary" to="/investigations">Browse investigations</Link>
        </div>
    );

    const renderNoAccess = () => (
        <div className="workspace-gate">
            <div className="gate-icon"><BriefcaseBusiness size={18} /></div>
            <h1>No project access</h1>
            <p>
                {user?.role === 'admin'
                    ? 'Create an organization and invite its first owner, who can then create projects.'
                    : 'You don\'t have access to any projects yet. Ask your administrator for an invite.'}
            </p>
            <button className="btn btn-primary" onClick={() => navigateTo('/account')}>Open account settings</button>
        </div>
    );

    const renderSelectProject = () => (
        <div className="workspace-gate">
            <div className="gate-icon"><BriefcaseBusiness size={18} /></div>
            <h1>Select a project</h1>
            <p>Choose which project you want to work in.</p>
            <select className="workspace-form" aria-label="Select project" value="" onChange={handleProjectChange} style={{ width: '100%', padding: '9px 11px', border: '1px solid var(--border-light)', borderRadius: 'var(--radius-md)', fontSize: 12 }}>
                <option value="" disabled>Choose a project…</option>
                {workspaces.map(p => (
                    <option key={p.project_id} value={String(p.project_id)}>
                        {p.organization_name} / {p.project_name}
                    </option>
                ))}
            </select>
        </div>
    );

    return (
        <div className={`app-layout ${menuOpen ? 'menu-open' : ''}`}>
            {menuOpen && (
                <button
                    className="mobile-backdrop"
                    aria-label="Close navigation"
                    onClick={() => setMenuOpen(false)}
                />
            )}

            {/* ── Sidebar ── */}
            <aside className="workspace-sidebar">
                <div className="sidebar-brand">
                    <div className="app-logo"><Network size={16} /></div>
                    <div>
                        <div className="app-title">Truth Workbench</div>
                        <div className="brand-subtitle">OSINT Intelligence</div>
                    </div>
                    <button className="sidebar-close icon-button sm" aria-label="Close menu" onClick={() => setMenuOpen(false)}>
                        <X size={16} />
                    </button>
                </div>

                <div className="workspace-switcher">
                    <label htmlFor="project-switcher">
                        {isPlatformReviewPage ? 'Platform scope' : 'Organization / project'}
                    </label>
                    {workspaces.length > 0 ? (
                        <select id="project-switcher" value={selectedProject} onChange={handleProjectChange}>
                            <option value="" disabled>Select a project…</option>
                            {workspaces.map(p => (
                                <option key={p.project_id} value={String(p.project_id)}>
                                    {p.organization_name} / {p.project_name}
                                </option>
                            ))}
                        </select>
                    ) : (
                        <div className="workspace-empty">
                            {isPlatformReviewPage ? 'Platform admin view' : user ? 'No project access' : 'Sign in to continue'}
                        </div>
                    )}
                    {workspaceError && <p className="workspace-error" role="alert">{workspaceError}</p>}
                </div>

                <div className="sidebar-section-label">Navigation</div>
                <nav className="workspace-nav" aria-label="Main navigation">
                    {navItems.map(item => (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => navigateTo(item.path)}
                            className={`workspace-nav-item ${activePage === item.id ? 'active' : ''}`}
                            aria-current={activePage === item.id ? 'page' : undefined}
                        >
                            <item.icon size={15} strokeWidth={1.9} />
                            <span>{item.label}</span>
                        </button>
                    ))}
                </nav>

                <div className="sidebar-spacer" />

                {selectedInvestigationLabel && (
                    <div className="sidebar-investigation-context">
                        <div className="context-eyebrow">Active case</div>
                        <div className="context-name" title={selectedInvestigationLabel}>
                            {selectedInvestigationLabel}
                        </div>
                    </div>
                )}

                <div className="privacy-indicator">
                    <ShieldCheck size={13} />
                    {isPlatformReviewPage ? 'Admin-only data' : 'Project-scoped'}
                </div>

                {user && (
                    <div className="sidebar-account">
                        <div className="account-avatar">{accountLabel[0].toUpperCase()}</div>
                        <div className="account-copy">
                            <strong>{accountLabel}</strong>
                            <span>{user.email}</span>
                        </div>
                    </div>
                )}
            </aside>

            {/* ── Main area ── */}
            <div className="workspace-main">
                <header className="workspace-topbar">
                    <div className="flex items-center gap-2">
                        <button className="mobile-menu-button icon-button" aria-label="Open navigation" onClick={() => setMenuOpen(true)}>
                            <Menu size={18} />
                        </button>
                        <div className="topbar-context">
                            <span className="context-label">
                                {isPlatformReviewPage ? 'Platform admin' : (activeWorkspace?.organization_name || 'Workspace')}
                            </span>
                            <span className="context-divider">/</span>
                            <strong>
                                {isPlatformReviewPage ? 'Model evaluation' : (activeWorkspace?.project_name || 'Select a project')}
                            </strong>
                            {selectedInvestigationLabel && (
                                <>
                                    <span className="context-divider">/</span>
                                    <span className="case-context">{selectedInvestigationLabel}</span>
                                </>
                            )}
                        </div>
                    </div>
                    <div className="topbar-actions">
                        <span className="secure-label"><ShieldCheck size={12} /> Secure</span>
                        {user ? (
                            <button className="signout-button" onClick={signOut}>
                                <LogOut size={14} /> Sign out
                            </button>
                        ) : (
                            <button className="signout-button" onClick={() => navigateTo('/login')}>
                                Sign in
                            </button>
                        )}
                    </div>
                </header>

                <main className="app-main">
                    {user && workspaces.length === 0 && location.pathname !== '/account' && !isPlatformReviewPage
                        ? renderNoAccess()
                        : user && workspaces.length > 1 && !selectedProject && !isPlatformReviewPage
                        ? renderSelectProject()
                        : (
                            <Routes>
                                <Route path="/" element={<Navigate to="/investigations" replace />} />
                                <Route path="/investigations" element={
                                    <ProtectedRoute>
                                        <Investigations canWrite={canWriteProject} canManageSharedSources={user?.role === 'admin'} />
                                    </ProtectedRoute>
                                } />
                                <Route path="/graph" element={
                                    <ProtectedRoute>
                                        {window.localStorage.getItem('selectedInvestigationId') ? <ExplorerPane /> : investigationPrompt}
                                    </ProtectedRoute>
                                } />
                                <Route path="/entity/:slug" element={
                                    <ProtectedRoute>
                                        {window.localStorage.getItem('selectedInvestigationId') ? <ExplorerPane /> : investigationPrompt}
                                    </ProtectedRoute>
                                } />
                                <Route path="/claim/:id" element={
                                    <ProtectedRoute>
                                        {window.localStorage.getItem('selectedInvestigationId') ? <ExplorerPane /> : investigationPrompt}
                                    </ProtectedRoute>
                                } />
                                <Route path="/review" element={
                                    <ProtectedRoute>
                                        {selectedInvestigationId
                                            ? <HumanReviewQueue canResolve={canWriteProject} />
                                            : investigationPrompt}
                                    </ProtectedRoute>
                                } />
                                <Route path="/contradictions" element={
                                    <ProtectedRoute>
                                        {selectedInvestigationId
                                            ? <ContradictionsPanel />
                                            : investigationPrompt}
                                    </ProtectedRoute>
                                } />
                                <Route path="/evaluation-review" element={
                                    <ProtectedRoute>
                                        {user?.role === 'admin'
                                            ? <ModelEvaluationReviews currentUser={user} />
                                            : <Navigate to="/investigations" replace />}
                                    </ProtectedRoute>
                                } />
                                <Route path="/account" element={<ProtectedRoute><Account /></ProtectedRoute>} />
                                <Route path="*" element={
                                    <ProtectedRoute>
                                        <div className="workspace-gate">
                                            <div className="gate-icon"><Network size={18} /></div>
                                            <h1>Page not found</h1>
                                            <p>This path doesn't exist in Truth Workbench.</p>
                                            <Link className="btn btn-primary" to="/investigations">Go to investigations</Link>
                                        </div>
                                    </ProtectedRoute>
                                } />
                            </Routes>
                        )
                    }
                </main>
            </div>
        </div>
    );
}

export default App;
