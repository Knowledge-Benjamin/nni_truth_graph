import React, { useState, useEffect } from 'react';
import { CheckCircle2, ExternalLink, GitMerge, LoaderCircle, RefreshCcw, ShieldAlert } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { formatDistanceToNow } from 'date-fns';

export default function ContradictionsPanel() {
    const [controversies, setControversies] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    const load = async () => {
        setLoading(true);
        setError('');
        try {
            const data = await api.getControversies();
            setControversies(Array.isArray(data) ? data : data?.items ?? []);
        } catch (e) {
            setError(e.message || 'Unable to load conflicts.');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { load(); }, []);

    if (loading) {
        return (
            <div className="state-container">
                <LoaderCircle size={24} className="spin" color="var(--color-blue)" />
                <p>Loading conflicts…</p>
            </div>
        );
    }

    if (error) {
        return (
            <div className="state-container">
                <ShieldAlert size={28} color="var(--color-red)" />
                <h2>Conflicts unavailable</h2>
                <p role="alert">{error}</p>
                <button className="btn btn-secondary" onClick={load}><RefreshCcw size={13} /> Retry</button>
            </div>
        );
    }

    if (controversies.length === 0) {
        return (
            <div className="state-container">
                <CheckCircle2 size={28} color="var(--color-emerald)" />
                <h2>No conflicts found</h2>
                <p>There are no disputed or contradicting claims in this investigation.</p>
            </div>
        );
    }

    return (
        <div className="page-container">
            <div style={{ maxWidth: 900, margin: '0 auto' }}>
                <div className="page-header">
                    <div>
                        <h1 className="page-title"><GitMerge size={22} /> Conflicts</h1>
                        <p className="page-subtitle">
                            Claims the pipeline has assessed as contradicting each other. Review the competing evidence and resolve in the review queue.
                        </p>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span className="badge badge-amber">{controversies.length} open</span>
                        <button className="btn btn-secondary btn-sm" onClick={load}>
                            <RefreshCcw size={12} /> Refresh
                        </button>
                    </div>
                </div>

                {controversies.map(item => (
                    <ControversyCard key={item.id || item.controversy_id || Math.random()} item={item} />
                ))}
            </div>
        </div>
    );
}

function ControversyCard({ item }) {
    const subject   = item.subject || item.entity_name || 'Unknown subject';
    const predicate = item.predicate || item.relationship || '';
    const claimA    = item.claim_a || item.claims?.[0] || {};
    const claimB    = item.claim_b || item.claims?.[1] || {};
    const createdAt = item.created_at || item.detected_at;

    return (
        <div className="contradiction-card">
            <div className="contradiction-card-header">
                <div className="contradiction-icon"><GitMerge size={16} /></div>
                <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="contradiction-subject">{subject}</div>
                    {predicate && <span className="contradiction-predicate">{predicate.replace(/_/g, ' ')}</span>}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                    <span className="badge badge-amber">DISPUTED</span>
                    {createdAt && (
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            {formatDistanceToNow(new Date(createdAt), { addSuffix: true })}
                        </span>
                    )}
                </div>
            </div>

            <div className="contradiction-split">
                <ClaimBranch claim={claimA} label="Claim A" />
                <ClaimBranch claim={claimB} label="Claim B" highlighted />
            </div>
        </div>
    );
}

function ClaimBranch({ claim, label, highlighted = false }) {
    const text   = claim.claim_statement || claim.object_entity || claim.text || '—';
    const score  = claim.epistemic_score;
    const source = claim.source_name || claim.source || '';
    const id     = claim.id;

    return (
        <div
            className="contradiction-branch"
            style={highlighted ? { background: 'var(--color-red-alpha)' } : {}}
        >
            <span className="branch-label">{label}</span>
            <div className="branch-text">{text}</div>
            {score != null && (
                <span className="branch-score">
                    Score {(score * 100).toFixed(0)}%
                </span>
            )}
            {source && <div className="branch-source">{source}</div>}
            {id && (
                <Link
                    to={`/claim/${id}`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 10, fontSize: 11.5, color: 'var(--color-blue)', fontWeight: 500 }}
                >
                    <ExternalLink size={12} /> Explore in graph
                </Link>
            )}
        </div>
    );
}
