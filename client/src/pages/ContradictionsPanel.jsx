import React, { useState, useEffect } from 'react';
import { GitMerge, ArrowRight, ShieldAlert, GitCommit, FileText, CheckCircle2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { formatDistanceToNow } from 'date-fns';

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
        } catch (loadError) {
            console.error('Failed to load investigation conflicts:', loadError);
            setError(loadError.message || 'Unable to load conflicts for this investigation.');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { loadControversies(); }, []);

    if (loading) {
        return (
            <div className="state-container" role="status">
                <GitMerge size={30} style={{color: 'var(--color-warning)', animation: 'spin 1s linear infinite', marginBottom: '8px'}} />
                <p>Loading conflicts…</p>
            </div>
        );
    }

    if (error) {
        return (
            <div className="state-container">
                <ShieldAlert size={30} style={{color: 'var(--color-danger)', marginBottom: '8px'}} />
                <h2 className="app-title">Conflicts unavailable</h2>
                <p role="alert">{error}</p>
                <button className="btn btn-secondary" type="button" onClick={loadControversies}>Try again</button>
            </div>
        );
    }

    if (controversies.length === 0) {
        return (
            <div className="state-container">
                <CheckCircle2 size={30} style={{color: 'var(--color-success)', marginBottom: '8px'}} />
                <h2 className="app-title">No conflicts found</h2>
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
                            <GitMerge /> Conflicts
                        </h2>
                        <p className="page-subtitle">
                            Claims from sources in this investigation that disagree with one another.
                        </p>
                    </div>
                    <div className="stat-box glass">
                        <span className="stat-value large" style={{color: 'var(--color-warning)'}}>{controversies.length}</span>
                        <span className="stat-label">Disputes</span>
                    </div>
                </div>

                <div className="card-list">
                    {controversies.map((cv, idx) => (
                        <ControversyCard key={idx} data={cv} />
                    ))}
                </div>
            </div>
        </div>
    );
}

function ControversyCard({ data }) {
    const claims = data.competing_claims || [];
    const createdAt = data.created_at ? new Date(data.created_at) : new Date();

    return (
        <div className="glass-panel controversy-card">
            <div className="cv-header">
                <div className="cv-header-left">
                    <div className="cv-icon-wrap">
                        <ShieldAlert size={20} />
                    </div>
                    <div>
                        <div className="cv-meta">
                            Conflict found {formatDistanceToNow(createdAt)} ago
                        </div>
                        <h3 className="cv-title">
                            {data.subject} <ArrowRight size={16} style={{color: 'var(--text-muted)'}} /> <span className="cv-title-pred">{data.predicate}</span>
                        </h3>
                    </div>
                </div>
            </div>

            <div className="cv-split">
                {claims.map((claim, idx) => (
                    <div key={idx} className="cv-branch" title={claim.id}>
                        <div className="cv-branch-header">
                            <span className="cv-branch-tag">
                                <GitCommit size={12} /> Claim {idx + 1}
                            </span>
                            <span className="cv-branch-signal">
                                Confidence: {Math.round(claim.score * 100)}%
                            </span>
                        </div>

                        <div className="cv-branch-text">
                            {claim.object}
                        </div>

                        <Link to={`/claim/${claim.id}`} className="cv-branch-link">
                            <FileText size={12} /> View evidence
                        </Link>
                    </div>
                ))}
            </div>
        </div>
    );
}
