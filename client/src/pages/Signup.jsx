import React, { useEffect, useState } from 'react';
import { Network } from 'lucide-react';
import { Navigate } from 'react-router-dom';
import { authApi } from '../api/auth';

export default function Signup() {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    const [tokenError, setTokenError] = useState('');
    const [loading, setLoading] = useState(false);
    const token = new URLSearchParams(window.location.search).get('invite');

    useEffect(() => {
        let cancelled = false;
        if (token) {
            authApi.verifyInvite(token).catch(err => {
                if (!cancelled) setTokenError(err.message || 'This invitation is invalid or has expired.');
            });
        }
        return () => { cancelled = true; };
    }, [token]);

    const handleSubmit = async event => {
        event.preventDefault();
        setError('');
        setLoading(true);
        try {
            await authApi.register(token, email, password);
            window.location.href = '/investigations';
        } catch (err) {
            setError(err.message || 'Account setup failed. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    if (!token) return <Navigate to="/login" replace />;

    return (
        <main className="auth-page">
            <section className="auth-card" aria-labelledby="invite-title">
                <div className="auth-brand">
                    <span className="app-logo"><Network size={20} /></span>
                    <span>Truth Graph</span>
                </div>
                {tokenError ? (
                    <>
                        <p className="auth-eyebrow">Workspace access</p>
                        <h1 id="invite-title">Invitation unavailable</h1>
                        <div className="auth-error" role="alert">{tokenError}</div>
                        <a className="auth-secondary-link" href="/login">Return to sign in</a>
                    </>
                ) : (
                    <>
                        <p className="auth-eyebrow">Workspace invitation</p>
                        <h1 id="invite-title">Set up your account</h1>
                        <p className="auth-description">Create credentials to join your organization’s investigation workspace.</p>
                        {error && <div className="auth-error" role="alert">{error}</div>}
                        <form className="auth-form" onSubmit={handleSubmit}>
                            <label htmlFor="invite-email">Work email</label>
                            <input
                                id="invite-email"
                                type="email"
                                autoComplete="email"
                                value={email}
                                onChange={event => setEmail(event.target.value)}
                                required
                            />
                            <label htmlFor="invite-password">Password</label>
                            <input
                                id="invite-password"
                                type="password"
                                autoComplete="new-password"
                                value={password}
                                onChange={event => setPassword(event.target.value)}
                                minLength={8}
                                required
                            />
                            <button className="auth-submit" type="submit" disabled={loading}>
                                {loading ? 'Creating account…' : 'Join workspace'}
                            </button>
                        </form>
                    </>
                )}
            </section>
        </main>
    );
}
