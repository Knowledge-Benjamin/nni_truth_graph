import React, { useState } from 'react';
import { Network, ShieldCheck } from 'lucide-react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { authApi } from '../api/auth';

export default function Login() {
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const navigate = useNavigate();
    const location = useLocation();

    const from = location.state?.from?.pathname || '/investigations';

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        if (!email.trim() || !password) {
            setError('Email and password are required.');
            return;
        }
        setLoading(true);
        try {
            await authApi.login(email.trim().toLowerCase(), password);
            navigate(from, { replace: true });
        } catch (err) {
            setError(err.message || 'Login failed. Check your credentials.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="auth-page">
            <div className="auth-card">
                <div className="auth-brand">
                    <div className="app-logo" style={{ display: 'grid', placeItems: 'center', width: 32, height: 32, borderRadius: 10, background: 'var(--grad-primary)', color: '#fff' }}>
                        <Network size={16} />
                    </div>
                    Truth Workbench
                </div>

                <p className="auth-eyebrow eyebrow">Secure access</p>
                <h1>Sign in</h1>
                <p className="auth-description">
                    Enter your credentials to access your investigation workspace.
                </p>

                <form className="auth-form" onSubmit={handleSubmit} noValidate>
                    <label htmlFor="email">
                        Email address
                        <input
                            id="email"
                            type="email"
                            autoComplete="email"
                            autoFocus
                            value={email}
                            onChange={e => setEmail(e.target.value)}
                            placeholder="analyst@organisation.com"
                            required
                        />
                    </label>
                    <label htmlFor="password">
                        Password
                        <input
                            id="password"
                            type="password"
                            autoComplete="current-password"
                            value={password}
                            onChange={e => setPassword(e.target.value)}
                            placeholder="••••••••"
                            required
                        />
                    </label>
                    <button className="auth-submit" type="submit" disabled={loading}>
                        {loading ? 'Signing in…' : 'Sign in'}
                    </button>
                </form>

                {error && <p className="auth-error" role="alert">{error}</p>}

                <div className="auth-privacy-note">
                    <ShieldCheck size={14} />
                    <span>
                        Access is restricted to invited users. All activity is logged and project-scoped.
                        {' '}
                        <Link className="auth-secondary-link" style={{ display: 'inline' }} to="/signup">
                            Have an invite token?
                        </Link>
                    </span>
                </div>
            </div>
        </div>
    );
}
