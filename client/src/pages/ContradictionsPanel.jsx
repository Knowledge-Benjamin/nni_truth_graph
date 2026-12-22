import React, { useEffect, useState } from 'react';
import {
    ArrowRight, CheckCircle2, FileText, GitCommit,
    GitMerge, RefreshCcw, ShieldAlert,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';

function RelativeTime({ value }) {
    if (!value) return null;
    try {
        const date = new Date(value);
        const diff = Date.now() - date.getTime();
        const mins = Math.floor(diff / 60000);
        const hrs = Math.floor(mins / 60);
        const days = Math.floor(hrs / 24);
        let label;
        if (mins < 1) label = 'just now';
        else if (mins < 60) label = `${mins}m ago`;
        else if (hrs < 24) label = `${hrs}h ago`;
        else label = `${days}d ago`;
        return <span title={date.toLocaleString()}>{label}</span>;
    } catch {
        return null;
    }
}

export default function ContradictionsPanel() {
    const [controversies, setControversies] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    const loadControversies = async () => {
        setLoading(true);
        setError('');
        try {
            const data = await api.getControversies();
            setControversies(Array.isArray(data) ? data : data?.items ?? []);
        } catch (err) {
            console.error('Failed to load investigation conflicts:', err);
            setError(err.message || 'Unable to load conflicts for this investigation.');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { loadControversies(); }, []);

    if (loading) {
        return (
            <div className="state-container" role="status">
                <RefreshCcw
                    size={28}
                    style={{ color: 'var(--color-warning)', animation: 'spin 1s linear infinite', marginBottom: 8 }}
                />
                <p>Loading conflicts…</p>
            </div>
        );
    }

    if (error) {
        return (
            <div className="state-container">
                <ShieldAlert
                    size={28}
                    style={{ color: 'var(--color-danger)', marginBottom: 8 }}
                />
                <h2>Conflicts unavailable</h2>
                <p role="alert">{error}</p>
                <button
                    className="btn btn-secondary"
                    type="button"
                    onClick={loadControversies}
                    style={{ marginTop: 14 }}
                >
                    Try again
                </button>
            </div>
        );
    }

    if (controversies.length === 0) {
        return (
            <div className="state-container">
                <CheckCircle2
                    size={28}
                    style={{ color: 'var(--color-success)', marginBottom: 8 }}
                />
                <h2>No conflicts found</h2>
                <p>There are no conflicting claims in this investigation.</p>
            </div>
        );
    }

    return (
        <div className="page-container">
            <div className="page-content">
                <div className="page-header">
                    <div>
                        <h2 className="page-title">
                            <GitMerge size={20} /> Conflicts
                        </h2>
                        <p className="page-subtitle">
                            Claims from sources in this investigation that
                            disagree with one another.
                        </p>
                    </div>
                    <div className="stat-box glass">
                        <span
                            className="stat-value large"
                            style={{ color: 'var(--color-warning)' }}
                        >
                            {controversies.length}
                        </span>
                        <span className="stat-label">Disputes</span>
                    </div>
                </div>

                <div className="card-list">
                    {controversies.map((cv, idx) => (
                        <ControversyCard key={cv.id || idx} data={cv} />
                    ))}
                </div>
            </div>
        </div>
    );
}

function ControversyCard({ data }) {
    const claims = data.competing_claims || [];
    const createdAt = data.created_at ? new Date(data.created_at) : null;

    return (
        <div className="glass-panel controversy-card">
            {/* Header */}
            <div className="cv-header">
                <div className="cv-header-left">
                    <div className="cv-icon-wrap">
                        <ShieldAlert size={18} />
                    </div>
                    <div>
                        <div className="cv-meta">
                            {createdAt && (
                                <>
                                    Conflict found{' '}
                                    <RelativeTime value={data.created_at} /> ago
                                </>
                            )}
                        </div>
                        <h3 className="cv-title">
                            <span style={{ fontWeight: 400, color: 'var(--text-secondary)' }}>
                                {data.subject}
                            </span>
                            <ArrowRight
                                size={14}
                                style={{ color: 'var(--text-muted)', flexShrink: 0 }}
                            />
                            <span className="cv-title-pred">{data.predicate}</span>
                        </h3>
                    </div>
                </div>

                {/* Claim count badge */}
                <span
                    style={{
                        padding: '4px 10px',
                        background: 'var(--color-amber-alpha)',
                        color: 'var(--color-amber)',
                        border: '1px solid rgba(167,110,20,0.2)',
                        borderRadius: 999,
                        fontSize: 10,
                        fontWeight: 650,
                    }}
                >
                    {claims.length} competing {claims.length === 1 ? 'claim' : 'claims'}
                </span>
            </div>

            {/* Split claim view */}
            <div className="cv-split">
                {claims.map((claim, idx) => (
                    <div key={claim.id || idx} className="cv-branch" title={String(claim.id)}>
                        <div className="cv-branch-header">
                            <span className="cv-branch-tag">
                                <GitCommit size={11} /> Claim {idx + 1}
                            </span>
                            {claim.score != null && (
                                <span className="cv-branch-signal">
                                    {Math.round(claim.score * 100)}%
                                </span>
                            )}
                        </div>

                        <div className="cv-branch-text">{claim.object}</div>

                        {claim.source_name && (
                            <div
                                style={{
                                    fontSize: 11,
                                    color: 'var(--text-muted)',
                                    marginBottom: 24,
                                }}
                            >
                                {claim.source_name}
                            </div>
                        )}

                        <Link
                            to={`/claim/${claim.id}`}
                            className="cv-branch-link"
                        >
                            <FileText size={11} /> View evidence
                        </Link>
                    </div>
                ))}

                {claims.length === 0 && (
                    <div
                        style={{
                            padding: 16,
                            fontSize: 12,
                            color: 'var(--text-muted)',
                        }}
                    >
                        No competing claims available.
                    </div>
                )}
            </div>
        </div>
    );
}
