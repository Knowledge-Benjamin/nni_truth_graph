import React, { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
    BriefcaseBusiness, ClipboardCheck, GitCompare, LogOut, Menu, Network,
    Settings, ShieldCheck, UserRound, X, Crosshair,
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
    const [selectedProject, setSelectedProject] = useState(
        () => window.localStorage.getItem('selectedProjectId') || ''
    );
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

    const activeWorkspace = workspaces.find(
        project => String(project.project_id) === selectedProject
    );
    const hasProjectAccess = Boolean(user && activeWorkspace);
    const canWriteProject = Boolean(
        hasProjectAccess && ['manager', 'analyst'].includes(activeWorkspace?.role)
    );
    const isPlatformReviewPage =
        user?.role === 'admin' && location.pathname.startsWith('/evaluation-review');

    const clearInvestigationSelection = () => {
        window.localStorage.removeItem('selectedInvestigationId');
        window.localStorage.removeItem('selectedInvestigationLabel');
        setSelectedInvestigationId('');
        setSelectedInvestigationLabel('');
    };

    // ── Session loader ─────────────────────────────────────────────────────────
    useEffect(() => {
        if (
            location.pathname.startsWith('/login') ||
            location.pathname.startsWith('/signup')
        ) {
            setAuthChecked(true);
            return;
        }
        let cancelled = false;
        setAuthChecked(false);
        setStartupError('');

        const loadSession = async () => {
            try {
                const currentUser = await authApi.getMe();
                if (cancelled) return;
                setUser(currentUser);
                const available = await authApi.getWorkspaces();
                if (cancelled) return;
                setWorkspaces(available);
                const stored = window.localStorage.getItem('selectedProjectId');
                const projectId = available.some(
                    project => String(project.project_id) === stored
                )
                    ? stored
                    : available.length === 1
                        ? String(available[0].project_id)
                        : '';
                if (projectId !== stored) clearInvestigationSelection();
                if (projectId) window.localStorage.setItem('selectedProjectId', projectId);
                else window.localStorage.removeItem('selectedProjectId');
                setSelectedProject(projectId);
                setWorkspaceError('');
            } catch (error) {
                if (cancelled) return;
                if (error?.message !== 'Authentication required') {
                    console.error('Failed to initialize workspace:', error);
                    if (
                        error?.message?.startsWith('Unable to connect') ||
                        error?.message?.startsWith('The server did not respond')
                    ) {
                        setStartupError(error.message);
                    } else {
                        setWorkspaceError(error.message || 'Workspace could not be loaded.');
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

        loadSession();
        return () => { cancelled = true; };
    }, [location.pathname, sessionRetry]);

    // ── Workspace refresh event ────────────────────────────────────────────────
    useEffect(() => {
        const refreshWorkspaces = async () => {
            try {
                const available = await authApi.getWorkspaces();
                setWorkspaces(available);
                const stored = window.localStorage.getItem('selectedProjectId');
                const projectId = available.some(
                    project => String(project.project_id) === stored
                )
                    ? stored
                    : available.length === 1
                        ? String(available[0].project_id)
                        : '';
                if (projectId !== stored) clearInvestigationSelection();
                if (projectId) window.localStorage.setItem('selectedProjectId', projectId);
                else window.localStorage.removeItem('selectedProjectId');
                setSelectedProject(projectId);
                setWorkspaceError('');
            } catch (error) {
                console.error('Failed to refresh workspaces:', error);
                setWorkspaceError(error.message || 'Workspace could not be refreshed.');
            }
        };
        window.addEventListener('truth:workspaces-changed', refreshWorkspaces);
        return () => window.removeEventListener('truth:workspaces-changed', refreshWorkspaces);
    }, []);

    // ── Investigation context event ────────────────────────────────────────────
    useEffect(() => {
        const refreshInvestigation = event => {
            setSelectedInvestigationLabel(event.detail?.target || '');
            setSelectedInvestigationId(
                event.detail?.id ? String(event.detail.id) : ''
            );
        };
        window.addEventListener('truth:investigation-changed', refreshInvestigation);
        return () =>
            window.removeEventListener('truth:investigation-changed', refreshInvestigation);
    }, []);

    // ── Active page detection ──────────────────────────────────────────────────
    const activePage = useMemo(() => {
        if (location.pathname.startsWith('/evaluation-review')) return 'evaluation';
        if (location.pathname.startsWith('/review')) return 'review';
        if (location.pathname.startsWith('/contradictions')) return 'contradictions';
        if (location.pathname.startsWith('/account')) return 'account';
        if (
            location.pathname.startsWith('/graph') ||
            location.pathname.startsWith('/entity') ||
            location.pathname.startsWith('/claim')
        )
            return 'graph';
        return 'investigations';
    }, [location.pathname]);

    const navigateTo = path => {
        navigate(path);
        setMenuOpen(false);
    };

    const handleProjectChange = event => {
        const projectId = event.target.value;
        clearInvestigationSelection();
        if (projectId) window.localStorage.setItem('selectedProjectId', projectId);
        else window.localStorage.removeItem('selectedProjectId');
        setSelectedProject(projectId);
        window.location.assign('/investigations');
    };

    const signOut = async () => {
        try {
            await authApi.logout();
        } catch (error) {
            console.error('Failed to sign out:', error);
        } finally {
            window.localStorage.removeItem('selectedProjectId');
            clearInvestigationSelection();
            setUser(null);
            navigate('/login', { replace: true });
        }
    };

    // ── Auth page bypass ───────────────────────────────────────────────────────
    if (location.pathname.startsWith('/login')) return <Login />;
    if (location.pathname.startsWith('/signup')) return <Signup />;

    if (!authChecked) {
        return (
            <div className="app-loading" role="status" aria-label="Connecting to workspace">
                <span className="loading-mark">
                    <Network size={18} />
                </span>
                <span className="loading-message">Connecting to your workspace…</span>
            </div>
        );
    }

    if (startupError) {
        return (
            <main className="startup-error-page">
                <section className="startup-error-card" role="alert">
                    <span className="startup-error-icon">
                        <Network size={18} />
                    </span>
                    <p className="account-eyebrow">Workspace unavailable</p>
                    <h1>Can't connect right now</h1>
                    <p>{startupError}</p>
                    <button
                        className="btn btn-primary"
                        onClick={() => setSessionRetry(v => v + 1)}
                    >
                        Retry connection
                    </button>
                </section>
            </main>
        );
    }

    // ── Build nav items ────────────────────────────────────────────────────────
    const navItems = [
        ...(hasProjectAccess
            ? [
                {
                    id: 'investigations',
                    label: 'Investigations',
                    icon: BriefcaseBusiness,
                    path: '/investigations',
                },
                {
                    id: 'graph',
                    label: 'Investigation graph',
                    icon: Network,
                    path: '/graph',
                },
                {
                    id: 'review',
                    label: 'Review queue',
                    icon: ShieldCheck,
                    path: '/review',
                },
                {
                    id: 'contradictions',
                    label: 'Conflicts',
                    icon: GitCompare,
                    path: '/contradictions',
                },
            ]
            : []),
        ...(user?.role === 'admin'
            ? [
                {
                    id: 'evaluation',
                    label: 'Model evaluation',
                    icon: ClipboardCheck,
                    path: '/evaluation-review',
                },
            ]
            : []),
        ...(user
            ? [
                {
                    id: 'account',
                    label:
                        user.role === 'admin'
                            ? 'Platform administration'
                            : 'Account & access',
                    icon: Settings,
                    path: '/account',
                },
            ]
            : []),
    ];

    const accountLabel =
        user?.name || user?.email?.split('@')[0] || 'Account';

    // ── Investigation prompt (shown on pages that need a case selected) ────────
    const investigationPrompt = (
        <div className="workspace-gate">
            <div className="gate-icon">
                <BriefcaseBusiness size={20} />
            </div>
            <h1>Select an investigation</h1>
            <p>
                This page is scoped to one investigation. Choose a case to
                continue.
            </p>
            <Link className="btn btn-primary" to="/investigations">
                Browse investigations
            </Link>
        </div>
    );

    return (
        <div className={`app-layout ${menuOpen ? 'menu-open' : ''}`}>
            {/* Mobile backdrop */}
            {menuOpen && (
                <button
                    className="mobile-backdrop"
                    aria-label="Close navigation"
                    onClick={() => setMenuOpen(false)}
                />
            )}

            {/* ── Sidebar ───────────────────────────────────────────────────── */}
            <aside className="workspace-sidebar">
                <div className="sidebar-brand">
                    <div className="app-logo">
                        <Network size={16} />
                    </div>
                    <div>
                        <div className="app-title">Truth Workbench</div>
                        <div className="brand-subtitle">Organization OSINT</div>
                    </div>
                    <button
                        className="sidebar-close icon-button"
                        aria-label="Close menu"
                        onClick={() => setMenuOpen(false)}
                    >
                        <X size={16} />
                    </button>
                </div>

                {/* Workspace / project switcher */}
                <div className="workspace-switcher">
                    <label htmlFor="project-switcher">
                        {isPlatformReviewPage
                            ? 'Platform administration'
                            : 'Organization / project'}
                    </label>
                    {workspaces.length > 0 ? (
                        <select
                            id="project-switcher"
                            value={selectedProject}
                            onChange={handleProjectChange}
                        >
                            <option value="" disabled>
                                Select a project
                            </option>
                            {workspaces.map(project => (
                                <option
                                    key={project.project_id}
                                    value={String(project.project_id)}
                                >
                                    {project.organization_name} /{' '}
                                    {project.project_name}
                                </option>
                            ))}
                        </select>
                    ) : (
                        <div className="workspace-empty">
                            {isPlatformReviewPage
                                ? 'Admin-only evaluation data'
                                : user
                                    ? 'No project access'
                                    : 'Sign in to continue'}
                        </div>
                    )}
                    {workspaceError && (
                        <p className="workspace-error" role="alert">
                            {workspaceError}
                        </p>
                    )}
                </div>

                {/* Active investigation context pill */}
                {selectedInvestigationLabel && (
                    <div className="sidebar-investigation-pill">
                        <Crosshair size={12} />
                        <span title={selectedInvestigationLabel}>
                            {selectedInvestigationLabel}
                        </span>
                    </div>
                )}

                {/* Navigation */}
                <div className="sidebar-section-label">Navigation</div>
                <nav className="workspace-nav" aria-label="Primary navigation">
                    {navItems.map(item => (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => navigateTo(item.path)}
                            className={`workspace-nav-item ${activePage === item.id ? 'active' : ''}`}
                            aria-current={activePage === item.id ? 'page' : undefined}
                        >
                            <item.icon size={16} strokeWidth={1.8} />
                            <span>{item.label}</span>
                        </button>
                    ))}
                </nav>

                <div className="sidebar-spacer" />

                {/* Privacy indicator */}
                <div className="privacy-indicator">
                    <ShieldCheck size={13} />
                    <span>
                        {isPlatformReviewPage
                            ? 'Admin-only evaluation data'
                            : 'Project-scoped data'}
                    </span>
                </div>

                {/* Account row */}
                {user && (
                    <div className="sidebar-account">
                        <div className="account-avatar">
                            {accountLabel.slice(0, 1).toUpperCase()}
                        </div>
                        <div className="account-copy">
                            <strong>{accountLabel}</strong>
                            <span>{user.email}</span>
                        </div>
                    </div>
                )}
            </aside>

            {/* ── Main column ───────────────────────────────────────────────── */}
            <div className="workspace-main">
                {/* Top bar */}
                <header className="workspace-topbar">
                    <button
                        className="mobile-menu-button icon-button"
                        aria-label="Open navigation"
                        onClick={() => setMenuOpen(true)}
                    >
                        <Menu size={18} />
                    </button>

                    <div className="topbar-context">
                        <span className="context-label">
                            {isPlatformReviewPage
                                ? 'Platform administration'
                                : activeWorkspace?.organization_name || 'Workspace'}
                        </span>
                        <span className="context-divider">/</span>
                        <strong>
                            {isPlatformReviewPage
                                ? 'Model evaluation'
                                : activeWorkspace?.project_name ||
                                  'Select a project'}
                        </strong>
                        {selectedInvestigationLabel && (
                            <>
                                <span className="context-divider">/</span>
                                <span className="case-context">
                                    {selectedInvestigationLabel}
                                </span>
                            </>
                        )}
                    </div>

                    <div className="topbar-actions">
                        <span className="secure-label">
                            <ShieldCheck size={12} /> Private
                        </span>
                        {user ? (
                            <button
                                className="signout-button"
                                onClick={signOut}
                                title="Sign out"
                            >
                                <LogOut size={14} /> Sign out
                            </button>
                        ) : (
                            <button
                                className="signout-button"
                                onClick={() => navigateTo('/login')}
                            >
                                <UserRound size={14} /> Sign in
                            </button>
                        )}
                    </div>
                </header>

                {/* Main content area */}
                <main className="app-main">
                    {/* No project access */}
                    {user &&
                    workspaces.length === 0 &&
                    location.pathname !== '/account' &&
                    !isPlatformReviewPage ? (
                        <div className="workspace-gate">
                            <div className="gate-icon">
                                <BriefcaseBusiness size={20} />
                            </div>
                            <h1>No project access</h1>
                            <p>
                                {user.role === 'admin'
                                    ? 'Provision an organization and invite its first owner. They can create projects.'
                                    : 'Organization membership does not grant case access. If you manage this organization, create or assign a project in account settings. Otherwise, ask your administrator for project access.'}
                            </p>
                            <button
                                className="btn btn-primary"
                                onClick={() => navigateTo('/account')}
                            >
                                Open account settings
                            </button>
                        </div>
                    ) : user &&
                      workspaces.length > 1 &&
                      !selectedProject &&
                      !isPlatformReviewPage ? (
                        /* Multiple projects, none selected */
                        <div className="workspace-gate">
                            <div className="gate-icon">
                                <BriefcaseBusiness size={20} />
                            </div>
                            <h1>Select a project</h1>
                            <p>
                                Choose the project that contains the
                                investigations you're working on.
                            </p>
                            <select
                                aria-label="Select project"
                                value=""
                                onChange={handleProjectChange}
                            >
                                <option value="" disabled>
                                    Choose a project
                                </option>
                                {workspaces.map(project => (
                                    <option
                                        key={project.project_id}
                                        value={String(project.project_id)}
                                    >
                                        {project.organization_name} /{' '}
                                        {project.project_name}
                                    </option>
                                ))}
                            </select>
                        </div>
                    ) : (
                        <Routes>
                            <Route
                                path="/"
                                element={
                                    <Navigate to="/investigations" replace />
                                }
                            />
                            <Route
                                path="/investigations"
                                element={
                                    <ProtectedRoute>
                                        <Investigations
                                            canWrite={canWriteProject}
                                            canManageSharedSources={
                                                user?.role === 'admin'
                                            }
                                        />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/graph"
                                element={
                                    <ProtectedRoute>
                                        {window.localStorage.getItem(
                                            'selectedInvestigationId'
                                        ) ? (
                                            <ExplorerPane />
                                        ) : (
                                            investigationPrompt
                                        )}
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/entity/:slug"
                                element={
                                    <ProtectedRoute>
                                        {window.localStorage.getItem(
                                            'selectedInvestigationId'
                                        ) ? (
                                            <ExplorerPane />
                                        ) : (
                                            investigationPrompt
                                        )}
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/claim/:id"
                                element={
                                    <ProtectedRoute>
                                        {window.localStorage.getItem(
                                            'selectedInvestigationId'
                                        ) ? (
                                            <ExplorerPane />
                                        ) : (
                                            investigationPrompt
                                        )}
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/review"
                                element={
                                    <ProtectedRoute>
                                        {selectedInvestigationId ? (
                                            <HumanReviewQueue
                                                canResolve={canWriteProject}
                                            />
                                        ) : (
                                            investigationPrompt
                                        )}
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/contradictions"
                                element={
                                    <ProtectedRoute>
                                        {selectedInvestigationId ? (
                                            <ContradictionsPanel />
                                        ) : (
                                            investigationPrompt
                                        )}
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/evaluation-review"
                                element={
                                    <ProtectedRoute>
                                        {user?.role === 'admin' ? (
                                            <ModelEvaluationReviews
                                                currentUser={user}
                                            />
                                        ) : (
                                            <Navigate
                                                to="/investigations"
                                                replace
                                            />
                                        )}
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="/account"
                                element={
                                    <ProtectedRoute>
                                        <Account />
                                    </ProtectedRoute>
                                }
                            />
                            <Route
                                path="*"
                                element={
                                    <ProtectedRoute>
                                        <div className="workspace-gate">
                                            <div className="gate-icon">
                                                <Network size={20} />
                                            </div>
                                            <h1>Page not found</h1>
                                            <p>
                                                This address doesn't match a
                                                page in the investigation
                                                workspace.
                                            </p>
                                            <Link
                                                className="btn btn-primary"
                                                to="/investigations"
                                            >
                                                Go to investigations
                                            </Link>
                                        </div>
                                    </ProtectedRoute>
                                }
                            />
                        </Routes>
                    )}
                </main>
            </div>
        </div>
    );
}

export default App;
