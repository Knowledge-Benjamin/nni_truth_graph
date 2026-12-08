import React, { useState } from 'react';
import { Network, ShieldCheck } from 'lucide-react';
import { authApi } from '../api/auth';

export default function Login() {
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
            window.location.href = '/investigations';
        } catch (err) {
            setError(err.message || 'Sign in failed. Check your details and try again.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <main className="auth-page">
            <section className="auth-card" aria-labelledby="login-title">
                <div className="auth-brand">
                    <span className="app-logo"><Network size={20} /></span>
                    <span>Truth Graph</span>
                </div>
                <p className="auth-eyebrow">Private investigation workspace</p>
                <h1 id="login-title">Sign in</h1>
                <p className="auth-description">Continue to your organization’s investigations.</p>

                {error && <div className="auth-error" role="alert">{error}</div>}

                <form className="auth-form" onSubmit={handleSubmit}>
                    <label htmlFor="login-email">Work email</label>
                    <input
                        id="login-email"
                        type="email"
                        autoComplete="email"
                        value={email}
                        onChange={event => setEmail(event.target.value)}
                        required
                    />
                    <label htmlFor="login-password">Password</label>
                    <input
                        id="login-password"
                        type="password"
                        autoComplete="current-password"
                        value={password}
                        onChange={event => setPassword(event.target.value)}
                        required
                    />
                    <button className="auth-submit" type="submit" disabled={loading}>
                        {loading ? 'Signing in…' : 'Continue'}
                    </button>
                </form>

                <div className="auth-privacy-note">
                    <ShieldCheck size={16} />
                    <span>Access is limited to your organization. Contact your workspace administrator for an invitation.</span>
                </div>
            </section>
        </main>
    );
}
