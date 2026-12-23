import React, { useEffect, useState } from 'react';
import {
    AlertTriangle, CalendarDays, Cpu, ExternalLink, FileSearch,
    GitCompare, LoaderCircle, RefreshCcw, ShieldAlert,
    ShieldCheck, ShieldX, UserRound, CircleAlert,
} from 'lucide-react';
import { api } from '../api';

const LIMIT = 10;

const CATEGORIES = [
    { id: 'ALL',      label: 'All',          icon: ShieldAlert },
    { id: 'EVIDENCE', label: 'Evidence',      icon: FileSearch },
    { id: 'ENTITY',   label: 'Entity',        icon: UserRound },
    { id: 'CONFLICT', label: 'Conflicts',     icon: GitCompare },
    { id: 'ERROR',    label: 'Errors',        icon: Cpu },
    { id: 'OTHER',    label: 'Other',         icon: CircleAlert },
];

const EMPTY_COUNTS = Object.fromEntries(CATEGORIES.map(c => [c.id, 0]));

const CAT_COLORS = {
    CONFLICT: { top: 'conflict', reason: 'conflict', badge: 'badge-red' },
    ENTITY:   { top: 'entity',   reason: 'entity',   badge: 'badge-blue' },
    ERROR:    { top: 'error',    reason: '',          badge: 'badge-amber' },
    EVIDENCE: { top: 'evidence', reason: '',          badge: 'badge-blue' },
    OTHER:    { top: 'other',    reason: '',          badge: 'badge-gray' },
};

function formatDate(val) {
    if (!val) return '—';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat(undefined, {
        year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC',
    }).format(d);
}

function reviewReason(item) {
    switch (item.review_category) {
        case 'CONFLICT': return 'This claim conflicts with another in the graph. Compare both before deciding which is correct.';
        case 'ENTITY':   return item.human_review_reason || 'An entity in this claim needs analyst confirmation before graph mutation.';
        case 'ERROR':    return `Automated check raised an exception: ${item.red_team_error || 'unknown error'}. This is a processing issue, not a truth judgment.`;
        default:         return item.human_review_reason || 'Manual review required before this claim advances to the graph.';
    }
}

export default function HumanReviewQueue({ canResolve = false }) {
    const [items, setItems]       = useState([]);
    const [counts, setCounts]     = useState(EMPTY_COUNTS);
    const [total, setTotal]       = useState(0);
    const [loading, setLoading]   = useState(true);
    const [error, setError]       = useState('');
    const [page, setPage]         = useState(1);
    const [category, setCategory] = useState('ALL');
    const [resolvingId, setResolvingId] = useState(null);

    const load = async () => {
        setLoading(true);
        setError('');
        try {
            const r = await api.getHumanReview(page, LIMIT, category);
            setItems(r.items);
            setTotal(r.total);
            setCounts({ ...EMPTY_COUNTS, ...r.counts });
        } catch (e) {
            setError(e.message || 'Failed to load review queue.');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { load(); }, [page, category]);

    const handleResolve = async (id, decision, note = '') => {
        setResolvingId(id);
        try {
            await api.resolveHumanReview(id, decision, note);
            setItems(prev => prev.filter(i => i.id !== id));
            setTotal(t => Math.max(0, t - 1));
        } catch (e) {
            console.error('Resolve failed:', e);
        } finally {
            setResolvingId(null);
        }
    };

    return (
        <div className="review-queue-page">
            <div className="review-queue-header">
                <div>
                    <h1>Review queue</h1>
                    <p style={{ color: 'var(--text-muted)', fontSize: 12.5, marginTop: 4 }}>
                        Claims flagged for human review before graph mutation.
                    </p>
                </div>
                <button className="btn btn-secondary btn-sm" onClick={load}>
                    <RefreshCcw size={13} className={loading ? 'spin' : ''} /> Refresh
                </button>
            </div>

            {/* Category filter */}
            <div className="review-filter-bar">
                {CATEGORIES.map(cat => (
                    <button
                        key={cat.id}
                        className={`review-filter-btn ${category === cat.id ? 'active' : ''}`}
                        onClick={() => { setCategory(cat.id); setPage(1); }}
                    >
                        <cat.icon size={13} strokeWidth={1.9} />
                        {cat.label}
                        {counts[cat.id] > 0 && (
                            <span className="count">({counts[cat.id]})</span>
                        )}
                    </button>
                ))}
            </div>

            {loading && items.length === 0 ? (
                <div className="state-container">
                    <LoaderCircle size={24} className="spin" color="var(--color-blue)" />
                    <p>Loading review queue…</p>
                </div>
            ) : error ? (
                <div className="notice notice-error" style={{ marginBottom: 16 }}>
                    {error}
                    <button className="btn btn-secondary btn-sm" style={{ marginLeft: 10 }} onClick={load}>Retry</button>
                </div>
            ) : items.length === 0 ? (
                <div className="empty-panel" style={{ marginTop: 8 }}>
                    <ShieldCheck size={30} color="var(--color-emerald)" />
                    <h3>Queue is clear</h3>
                    <p>No claims are waiting for review in this category.</p>
                </div>
            ) : (
                <>
                    {items.map(item => (
                        <ReviewCard
                            key={item.id}
                            item={item}
                            canResolve={canResolve}
                            resolving={resolvingId === item.id}
                            onResolve={handleResolve}
                        />
                    ))}

                    {/* Pagination */}
                    {total > LIMIT && (
                        <div className="pagination">
                            <button className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>Prev</button>
                            <span className="pagination-info">Page {page} of {Math.ceil(total / LIMIT)} · {total} items</span>
                            <button className="btn btn-secondary btn-sm" disabled={page >= Math.ceil(total / LIMIT)} onClick={() => setPage(p => p + 1)}>Next</button>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}

function ReviewCard({ item, canResolve, resolving, onResolve }) {
    const [note, setNote] = useState('');
    const cat = item.review_category || 'OTHER';
    const colors = CAT_COLORS[cat] || CAT_COLORS.OTHER;
    const reason = reviewReason(item);

    return (
        <div className="review-card">
            <div className={`review-card-top ${colors.top}`} />
            <div className="review-card-body">
                <div className="review-card-header">
                    <div>
                        <span className={`badge ${colors.badge}`}>{cat.replace('_', ' ')}</span>
                        <div className="review-card-id">Claim #{item.id}</div>
                    </div>
                    <div style={{ textAlign: 'right', fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {item.epistemic_score != null && (
                            <div style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, color: 'var(--text-primary)' }}>
                                Score: {(item.epistemic_score * 100).toFixed(0)}%
                            </div>
                        )}
                        {item.created_at && <div style={{ marginTop: 2 }}>{formatDate(item.created_at)}</div>}
                    </div>
                </div>

                {/* Claim block */}
                <div className="review-claim-block">
                    <div className="review-claim-statement">{item.claim_statement || '—'}</div>
                    <div className="review-spo">
                        <span className="review-spo-subject">{item.subject}</span>
                        <span className="review-spo-predicate">{item.predicate?.replace(/_/g, ' ')}</span>
                        <span className="review-spo-object">{item.object_entity}</span>
                    </div>
                    {(item.temporal_anchor || item.spatial_anchor) && (
                        <div className="review-anchors">
                            {item.temporal_anchor && (
                                <span className="review-anchor-pill"><CalendarDays size={10} /> {item.temporal_anchor}</span>
                            )}
                            {item.spatial_anchor && (
                                <span className="review-anchor-pill">📍 {item.spatial_anchor}</span>
                            )}
                        </div>
                    )}
                </div>

                {/* Conflict: show both sides */}
                {cat === 'CONFLICT' && item.conflicting_claim && (
                    <div className="review-conflict-grid">
                        <div className="conflict-claim-box">
                            <div className="label">This claim</div>
                            <div className="text">{item.claim_statement}</div>
                            {item.source_name && <div className="source">{item.source_name}</div>}
                        </div>
                        <div className="conflict-claim-box" style={{ borderColor: 'var(--color-red-alpha)', background: 'var(--color-red-alpha)' }}>
                            <div className="label">Conflicting claim</div>
                            <div className="text">{item.conflicting_claim.claim_statement || item.conflicting_claim}</div>
                            {item.conflicting_claim.source_name && <div className="source">{item.conflicting_claim.source_name}</div>}
                        </div>
                    </div>
                )}

                {/* Review reason */}
                <div className={`review-reason-block ${colors.reason}`}>
                    <strong>Review reason</strong>
                    {reason}
                </div>

                {/* Evidence quote */}
                {item.quote_context && (
                    <div className="review-evidence-block">
                        <h4>Source passage</h4>
                        <blockquote>"{item.quote_context}"</blockquote>
                        {item.source_url && (
                            <a href={item.source_url} target="_blank" rel="noopener noreferrer"
                               style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginTop: 8, fontSize: 11.5, color: 'var(--color-blue)' }}>
                                <ExternalLink size={12} /> View source
                            </a>
                        )}
                    </div>
                )}

                {/* Actions */}
                {canResolve && (
                    <div>
                        <textarea
                            className="review-note-input"
                            placeholder="Optional note for the audit log…"
                            value={note}
                            onChange={e => setNote(e.target.value)}
                            rows={2}
                            aria-label="Review note"
                        />
                        <div className="review-actions">
                            {item.pipeline_stage === 'STAGE_HELD_FOR_REVIEW' && item.status === 'AUTO_REJECT' && (
                                <button
                                    className="btn btn-secondary btn-sm"
                                    disabled={resolving}
                                    onClick={() => onResolve(item.id, 'RETRY', note)}
                                    title="Return to pipeline for re-processing"
                                >
                                    <RefreshCcw size={12} /> Retry
                                </button>
                            )}
                            <button
                                className="btn btn-danger btn-sm"
                                disabled={resolving}
                                onClick={() => onResolve(item.id, 'RETRACT', note)}
                            >
                                <ShieldX size={12} /> Retract
                            </button>
                            <button
                                className="btn btn-secondary btn-sm"
                                disabled={resolving}
                                onClick={() => onResolve(item.id, 'REJECT', note)}
                            >
                                Reject
                            </button>
                            <button
                                className="btn btn-primary btn-sm"
                                disabled={resolving}
                                onClick={() => onResolve(item.id, 'APPROVE', note)}
                            >
                                {resolving
                                    ? <><LoaderCircle size={12} className="spin" /> Saving…</>
                                    : <><ShieldCheck size={12} /> Approve</>
                                }
                            </button>
                        </div>
                    </div>
                )}
                {!canResolve && (
                    <div className="notice notice-info" style={{ marginTop: 10, fontSize: 11.5 }}>
                        You have viewer access — resolution requires analyst or manager role.
                    </div>
                )}
            </div>
        </div>
    );
}
