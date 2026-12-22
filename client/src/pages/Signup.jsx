import React, { useEffect, useState } from 'react';
import { Network, ShieldCheck } from 'lucide-react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { authApi } from '../api/auth';

export default function Signup() {
    const location = useLocation();
    const navigate = useNavigate();
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [tokenError, setTokenError] = useState('');
    const [loading, setLoading] = useState(false);
    const [verifying, setVerifying] = useState(true);
    const [invitation, setInvitation] = useState(null);

    const token = new URLSearchParams(window.location.search).get('invite');

    useEffect(() => {
        if (!token) return;
        let cancelled = false;

        authApi
            .verifyInvite(token)
            .then(async response => {
                if (cancelled) return;
                setInvitation(response.invitation);
                if (response.invitation?.email) setEmail(response.invitation.email);

                // If user is already signed in, try to auto-accept
                try {
                    const user = await authApi.getMe();
                    if (cancelled) return;
                    if (
                        response.invitation?.email &&
                        user.email.toLowerCase() !==
                            response.invitation.email.toLowerCase()
                    ) {
                        setError(
                            `You are signed in as ${user.email}. Sign out before accepting this invitation.`
                        );
                        return;
                    }
                    await authApi.acceptInvite(token);
                    if (!cancelled) {
                        selectInvitedProject(response.invitation?.project_id);
                        navigate('/investigations', { replace: true });
                    }
                } catch (sessionError) {
                    const unauthenticated =
                        /authentication required|invalid or expired authentication token|invalid authentication subject|account is inactive/i.test(
                            sessionError.message || ''
                        );
                    if (!cancelled && !unauthenticated) {
                        setError(
                            sessionError.message ||
                                'Could not verify your account session.'
                        );
                    }
                }
            })
            .catch(err => {
                if (!cancelled)
                    setTokenError(
                        err.message ||
                            'This invitation is invalid or has expired.'
                    );
            })
            .finally(() => {
                if (!cancelled) setVerifying(false);
            });

        return () => { cancelled = true; };
    }, [navigate, token]);

    const handleSubmit = async event => {
        event.preventDefault();
        setError('');
        setLoading(true);
        try {
            await authApi.register(token, email, password);
            selectInvitedProject(invitation?.project_id);
            window.location.href = '/investigations';
        } catch (err) {
            setError(err.message || 'Account setup failed. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    const selectInvitedProject = projectId => {
        if (!projectId) return;
        window.localStorage.setItem('selectedProjectId', String(projectId));
        window.localStorage.removeItem('selectedInvestigationId');
        window.localStorage.removeItem('selectedInvestigationLabel');
        window.dispatchEvent(
            new CustomEvent('truth:investigation-changed', {
                detail: { id: '', target: '' },
            })
        );
    };

    const handleSwitchAccount = async () => {
        try {
            await authApi.logout();
            navigate('/login', { replace: true, state: { from: location } });
        } catch (sessionError) {
            setError(sessionError.message || 'Could not sign out this account.');
        }
    };

    if (!token) return <Navigate to="/login" replace />;

    return (
        <main className="auth-page">
            <section className="auth-card" aria-labelledby="invite-title">
                <div className="auth-brand">
                    <span className="app-logo">
                        <Network size={16} />
                    </span>
                    <span>Truth Workbench</span>
                </div>

                {tokenError ? (
                    <>
                        <p className="auth-eyebrow">Workspace access</p>
                        <h1 id="invite-title">Invitation unavailable</h1>
                        <div className="auth-error" role="alert">
                            {tokenError}
                        </div>
                        <a className="auth-secondary-link" href="/login">
                            Return to sign in
                        </a>
                    </>
                ) : (
                    <>
                        <p className="auth-eyebrow">Workspace invitation</p>
                        <h1 id="invite-title">Set up your account</h1>
                        <p className="auth-description">
                            {invitation?.organization_name
                                ? `Join ${invitation.organization_name}${invitation.project_name ? ` · ${invitation.project_name}` : ''}.`
                                : 'Create credentials to join your team\'s investigation workspace.'}
                        </p>

                        {error && (
                            <div className="auth-error" role="alert">
                                {error}
                            </div>
                        )}

                        {error.startsWith('You are signed in as ') ? (
                            <button
                                className="auth-submit"
                                type="button"
                                onClick={handleSwitchAccount}
                            >
                                Sign out and switch account
                            </button>
                        ) : (
                            <>
                                <form
                                    className="auth-form"
                                    onSubmit={handleSubmit}
                                >
                                    <label htmlFor="invite-email">
                                        Work email
                                    </label>
                                    <input
                                        id="invite-email"
                                        type="email"
                                        autoComplete="email"
                                        value={email}
                                        onChange={event =>
                                            setEmail(event.target.value)
                                        }
                                        readOnly={Boolean(invitation?.email)}
                                        required
                                    />

                                    <label htmlFor="invite-password">
                                        Password
                                    </label>
                                    <input
                                        id="invite-password"
                                        type="password"
                                        autoComplete="new-password"
                                        value={password}
                                        onChange={event =>
                                            setPassword(event.target.value)
                                        }
                                        placeholder="Min. 8 characters"
                                        minLength={8}
                                        required
                                    />

                                    <button
                                        className="auth-submit"
                                        type="submit"
                                        disabled={loading || verifying}
                                    >
                                        {verifying
                                            ? 'Checking invitation…'
                                            : loading
                                                ? 'Creating account…'
                                                : 'Join workspace'}
                                    </button>
                                </form>

                                <div className="auth-privacy-note">
                                    <ShieldCheck size={15} />
                                    <span>
                                        Already have an account?{' '}
                                        <Link
                                            to="/login"
                                            state={{ from: location }}
                                            style={{
                                                color: 'var(--color-blue)',
                                                fontWeight: 540,
                                            }}
                                        >
                                            Sign in to accept this invitation
                                        </Link>
                                    </span>
                                </div>
                            </>
                        )}
                    </>
                )}
            </section>
        </main>
    );
}
