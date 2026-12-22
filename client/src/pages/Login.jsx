import React, { useState } from 'react';
import { Network, ShieldCheck } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { authApi } from '../api/auth';

export default function Login() {
    const location = useLocation();
    const navigate = useNavigate();
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(false);

    const handleSubmit = async event => {
        event.preventDefault();
        setError('');
        setLoading(true);
        try {
            await authApi.login(email, password);
            const from = location.state?.from;
            const returnTo =
                from?.pathname?.startsWith('/') &&
                !from.pathname.startsWith('//')
                    ? `${from.pathname}${from.search || ''}${from.hash || ''}`
                    : '/investigations';
            navigate(returnTo, { replace: true });
        } catch (err) {
            setError(
                err.message || 'Sign in failed. Check your details and try again.'
            );
        } finally {
            setLoading(false);
        }
    };

    return (
        <main className="auth-page">
            <section className="auth-card" aria-labelledby="login-title">
                <div className="auth-brand">
                    <span className="app-logo">
                        <Network size={16} />
                    </span>
                    <span>Truth Workbench</span>
                </div>

                <p className="auth-eyebrow">Organization OSINT</p>
                <h1 id="login-title">Sign in</h1>
                <p className="auth-description">
                    Investigate organizations, the people connected to them,
                    and related events using source material, lead triage, and
                    evidence review.
                </p>

                {error && (
                    <div className="auth-error" role="alert">
                        {error}
                    </div>
                )}

                <form className="auth-form" onSubmit={handleSubmit}>
                    <label htmlFor="login-email">Work email</label>
                    <input
                        id="login-email"
                        type="email"
                        autoComplete="email"
                        value={email}
                        onChange={event => setEmail(event.target.value)}
                        placeholder="you@organization.com"
                        required
                        autoFocus
                    />

                    <label htmlFor="login-password">Password</label>
                    <input
                        id="login-password"
                        type="password"
                        autoComplete="current-password"
                        value={password}
                        onChange={event => setPassword(event.target.value)}
                        placeholder="••••••••"
                        required
                    />

                    <button
                        className="auth-submit"
                        type="submit"
                        disabled={loading}
                    >
                        {loading ? 'Signing in…' : 'Continue'}
                    </button>
                </form>

                <div className="auth-privacy-note">
                    <ShieldCheck size={15} />
                    <span>
                        Case material is available to project members only.
                        Contact your project administrator for an invitation.
                    </span>
                </div>
            </section>
        </main>
    );
}
