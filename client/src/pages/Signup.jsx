import React, { useEffect, useState } from 'react';
import { Network, ShieldCheck, CheckCircle2 } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { authApi } from '../api/auth';

export default function Signup() {
    const [params] = useSearchParams();
    const token = params.get('token') || '';
    const navigate = useNavigate();

    const [verifying, setVerifying] = useState(true);
    const [inviteInfo, setInviteInfo] = useState(null);
    const [inviteError, setInviteError] = useState('');

    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [success, setSuccess] = useState(false);

    useEffect(() => {
        if (!token) {
            setInviteError('No invitation token found. Ask your administrator for a valid invite link.');
            setVerifying(false);
            return;
        }
        authApi.verifyInvite(token)
            .then(data => {
                setInviteInfo(data);
                if (data.email) setEmail(data.email);
            })
            .catch(err => setInviteError(err.message || 'Invalid or expired invitation link.'))
            .finally(() => setVerifying(false));
    }, [token]);

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        if (!email.trim()) { setError('Email is required.'); return; }
        if (password.length < 8) { setError('Password must be at least 8 characters.'); return; }
        if (password !== confirm) { setError('Passwords do not match.'); return; }
        setLoading(true);
        try {
            // If user already exists (existing user accepting an org/project invite)
            if (inviteInfo?.existing_user) {
                await authApi.acceptInvite(token);
            } else {
                await authApi.register(token, email.trim().toLowerCase(), password);
            }
            setSuccess(true);
            setTimeout(() => navigate('/login', { replace: true }), 2200);
        } catch (err) {
            setError(err.message || 'Registration failed.');
        } finally {
            setLoading(false);
        }
    };

    if (verifying) {
        return (
            <div className="auth-page">
                <div className="auth-card" style={{ textAlign: 'center' }}>
                    <div className="app-loading" style={{ height: 'auto', padding: '24px 0' }}>
                        <span className="loading-mark"><Network size={18} /></span>
                        <span className="loading-message">Verifying invitation…</span>
                    </div>
                </div>
            </div>
        );
    }

    if (inviteError) {
        return (
            <div className="auth-page">
                <div className="auth-card">
                    <div className="auth-brand">
                        <div className="app-logo" style={{ display: 'grid', placeItems: 'center', width: 32, height: 32, borderRadius: 10, background: 'var(--grad-primary)', color: '#fff' }}>
                            <Network size={16} />
                        </div>
                        Truth Workbench
                    </div>
                    <h1>Invalid invitation</h1>
                    <p className="auth-description">{inviteError}</p>
                    <Link className="btn btn-primary" style={{ marginTop: 16, width: '100%', justifyContent: 'center' }} to="/login">
                        Return to sign in
                    </Link>
                </div>
            </div>
        );
    }

    if (success) {
        return (
            <div className="auth-page">
                <div className="auth-card" style={{ textAlign: 'center', display: 'grid', justifyItems: 'center', gap: 12 }}>
                    <CheckCircle2 size={40} color="var(--color-emerald)" />
                    <h1 style={{ fontSize: 20 }}>Account created</h1>
                    <p className="auth-description">Redirecting you to sign in…</p>
                </div>
            </div>
        );
    }

    return (
        <div className="auth-page">
            <div className="auth-card">
                <div className="auth-brand">
                    <div className="app-logo" style={{ display: 'grid', placeItems: 'center', width: 32, height: 32, borderRadius: 10, background: 'var(--grad-primary)', color: '#fff' }}>
                        <Network size={16} />
                    </div>
                    Truth Workbench
                </div>

                <p className="auth-eyebrow eyebrow">Invitation accepted</p>
                <h1>{inviteInfo?.existing_user ? 'Join workspace' : 'Create account'}</h1>
                <p className="auth-description">
                    {inviteInfo?.organization_name
                        ? `You've been invited to join ${inviteInfo.organization_name}${inviteInfo.project_name ? ` / ${inviteInfo.project_name}` : ''}.`
                        : 'Set up your account to access your investigation workspace.'}
                </p>

                <form className="auth-form" onSubmit={handleSubmit} noValidate>
                    <label htmlFor="email">
                        Email address
                        <input
                            id="email"
                            type="email"
                            autoComplete="email"
                            value={email}
                            onChange={e => setEmail(e.target.value)}
                            placeholder="you@organisation.com"
                            readOnly={Boolean(inviteInfo?.email)}
                            required
                        />
                    </label>
                    {!inviteInfo?.existing_user && (
                        <>
                            <label htmlFor="password">
                                Password <span className="field-optional">(min 8 characters)</span>
                                <input
                                    id="password"
                                    type="password"
                                    autoComplete="new-password"
                                    value={password}
                                    onChange={e => setPassword(e.target.value)}
                                    placeholder="••••••••"
                                    required
                                />
                            </label>
                            <label htmlFor="confirm">
                                Confirm password
                                <input
                                    id="confirm"
                                    type="password"
                                    autoComplete="new-password"
                                    value={confirm}
                                    onChange={e => setConfirm(e.target.value)}
                                    placeholder="••••••••"
                                    required
                                />
                            </label>
                        </>
                    )}
                    <button className="auth-submit" type="submit" disabled={loading}>
                        {loading ? 'Creating account…' : inviteInfo?.existing_user ? 'Accept invitation' : 'Create account'}
                    </button>
                </form>

                {error && <p className="auth-error" role="alert">{error}</p>}

                <div className="auth-privacy-note">
                    <ShieldCheck size={14} />
                    <span>
                        Already have an account?{' '}
                        <Link className="auth-secondary-link" style={{ display: 'inline' }} to="/login">Sign in instead.</Link>
                    </span>
                </div>
            </div>
        </div>
    );
}
