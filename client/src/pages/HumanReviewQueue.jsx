import React, { useEffect, useState } from 'react';
import {
    AlertTriangle, CalendarDays, CircleAlert, Cpu, ExternalLink,
    FileSearch, GitCompare, RefreshCcw, ShieldAlert, ShieldCheck,
    ShieldClose, UserRound,
} from 'lucide-react';
import { api } from '../api';

const LIMIT = 10;

const REVIEW_CATEGORIES = [
    { id: 'ALL', label: 'All reviews', icon: ShieldAlert },
    { id: 'EVIDENCE', label: 'Evidence & source', icon: FileSearch },
    { id: 'ENTITY', label: 'Entity checks', icon: UserRound },
    { id: 'CONFLICT', label: 'Conflicts', icon: GitCompare },
    { id: 'ERROR', label: 'Processing errors', icon: Cpu },
    { id: 'OTHER', label: 'Other reasons', icon: CircleAlert },
];

const EMPTY_COUNTS = Object.fromEntries(REVIEW_CATEGORIES.map(({ id }) => [id, 0]));

function formatReviewDate(value, includeTime = false) {
    if (!value) return 'Not provided';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Unknown';
    return new Intl.DateTimeFormat(undefined, {
        year: 'numeric', month: 'short', day: 'numeric',
        ...(includeTime ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
        timeZone: 'UTC',
    }).format(date) + (includeTime ? ' UTC' : '');
}

function getReviewReason(item) {
    switch (item.review_category) {
        case 'CONFLICT':
            return 'This claim is marked as disputed or was assessed as contradicting another claim. Compare both claims and their sources; disagreement alone does not establish which claim is correct.';
        case 'ENTITY':
            return item.human_review_reason || 'A named or unresolved entity needs analyst review before graph mutation.';
        case 'ERROR':
            return `The automated red-team check failed: ${item.red_team_error}. This is a processing exception, not a finding about whether the claim is true.`;
        case 'OTHER':
            return item.human_review_reason || 'This claim has a specific review reason that needs analyst attention.';
        default:
            return item.human_review_reason || 'Automatic approval is disabled pending evaluation. Review the source passage and claim before continuing.';
    }
}

export default function HumanReviewQueue({ canResolve = false }) {
    const [items, setItems] = useState([]);
    const [counts, setCounts] = useState(EMPTY_COUNTS);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [page, setPage] = useState(1);
    const [category, setCategory] = useState('ALL');
    const [resolvingId, setResolvingId] = useState(null);

    const loadData = async () => {
        setLoading(true);
        setError('');
        try {
            const response = await api.getHumanReview(page, LIMIT, category);
            setItems(response.items);
            setTotal(response.total);
            setCounts({ ...EMPTY_COUNTS, ...response.counts });
        } catch (loadError) {
            console.error(loadError);
            setError(loadError.message || 'Unable to load the review queue.');
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { loadData(); }, [page, category]);

    const handleResolve = async (item, decision, note) => {
        setResolvingId(item.id);
        setError('');
        try {
            await api.resolveHumanReview(item.id, decision, note);
            const nextTotal = Math.max(0, total - 1);
            const nextPage = Math.max(1, Math.ceil(nextTotal / LIMIT));
            const resolvedCategory = item.review_category || 'EVIDENCE';
            setItems(prev => prev.filter(r => String(r.id) !== String(item.id)));
            setTotal(nextTotal);
            setCounts(prev => ({
                ...prev,
                ALL: Math.max(0, prev.ALL - 1),
                [resolvedCategory]: Math.max(0, prev[resolvedCategory] - 1),
            }));
            if (page > nextPage) {
                setPage(nextPage);
            } else {
                await loadData();
            }
        } catch (resolveError) {
            setError(resolveError.message || 'Failed to save the review decision.');
        } finally {
            setResolvingId(null);
        }
    };

    if (loading && items.length === 0) {
        return (
            <div className="state-container" role="status" aria-label="Loading review queue">
                <RefreshCcw size={28} style={{ color: 'var(--color-blue)', animation: 'spin 1s linear infinite' }} />
                <p>Loading review queue…</p>
            </div>
        );
    }

    if (error && items.length === 0) {
        return (
            <div className="state-container">
                <ShieldAlert size={28} style={{ color: 'var(--color-danger)', marginBottom: 6 }} />
                <h2>Review queue unavailable</h2>
                <p role="alert">{error}</p>
                <button className="btn btn-secondary" onClick={loadData} style={{ marginTop: 14 }}>
                    Retry
                </button>
            </div>
        );
    }

    const selectedCategory = REVIEW_CATEGORIES.find(item => item.id === category);
    const pageCount = Math.max(1, Math.ceil(total / LIMIT));

    return (
        <div className="page-container">
            <div className="page-content">
                {/* Page header */}
                <div className="page-header">
                    <div>
                        <h2 className="page-title">
                            <ShieldCheck size={20} /> Human review
                        </h2>
                        <p className="page-subtitle">
                            Review the specific hold reason, source passage, and dates before choosing the next step.
                        </p>
                    </div>
                    <div className="stat-box glass">
                        <span
                            className="stat-value large"
                            style={{ color: total ? 'var(--color-warning)' : 'var(--color-success)' }}
                        >
                            {total}
                        </span>
                        <span className="stat-label">
                            {category === 'ALL' ? 'Open reviews' : selectedCategory?.label}
                        </span>
                    </div>
                </div>

                {/* Workflow guide */}
                <section className="review-workflow" aria-label="Review workflow">
                    <strong>Review workflow</strong>
                    <span>1. Understand why it was held</span>
                    <span>2. Compare the claim with its source evidence</span>
                    <span>3. Add a reviewer note and choose an outcome</span>
                    <p>
                        "Approve &amp; continue" returns a claim to pipeline processing; it does not instantly add it to the graph.
                        A technical retry is available only for automated review failures.
                    </p>
                </section>

                {/* Category tabs */}
                <div className="review-tabs" role="group" aria-label="Review concern filters">
                    {REVIEW_CATEGORIES.map(({ id, label, icon: Icon }) => (
                        <button
                            key={id}
                            type="button"
                            aria-pressed={category === id}
                            className={`review-tab ${category === id ? 'active' : ''}`}
                            onClick={() => {
                                setCategory(id);
                                setPage(1);
                            }}
                        >
                            <Icon size={13} />
                            <span>{label}</span>
                            <span className="review-tab-count">{counts[id] || 0}</span>
                        </button>
                    ))}
                </div>

                <p className="review-category-description">
                    {category === 'ALL'
                        ? 'All pending claims, grouped by the concern that placed them in review.'
                        : `${selectedCategory?.label}: ${
                            category === 'EVIDENCE'
                                ? 'general evidence review while automated approval remains disabled.'
                                : category === 'ENTITY'
                                    ? 'confirm the named or unresolved entity before graph mutation.'
                                    : category === 'CONFLICT'
                                        ? 'compare this claim against the conflicting claim and its source.'
                                        : category === 'ERROR'
                                            ? 'inspect an automated processing failure and retry it only after addressing the issue.'
                                            : 'review the recorded, claim-specific reason.'
                        }`}
                </p>

                {error && (
                    <div className="review-error" role="alert">
                        {error}
                        <button className="btn btn-secondary" onClick={loadData} style={{ fontSize: 11, minHeight: 30 }}>
                            Retry
                        </button>
                    </div>
                )}

                {loading && items.length > 0 && (
                    <p className="review-refreshing" role="status">
                        Refreshing this review list…
                    </p>
                )}

                {!loading && items.length === 0 ? (
                    <div className="state-container review-empty">
                        <ShieldCheck size={28} style={{ color: 'var(--color-success)', marginBottom: 8 }} />
                        <h2>
                            {category === 'ALL'
                                ? 'Nothing to review'
                                : `No ${selectedCategory?.label?.toLowerCase()} pending`}
                        </h2>
                        <p>
                            {category === 'ALL'
                                ? 'No claims are waiting for review in this investigation.'
                                : 'There are no pending claims in this review category.'}
                        </p>
                    </div>
                ) : (
                    <div className="card-list" aria-live="polite">
                        {items.map(item => (
                            <ReviewCard
                                key={item.id}
                                item={item}
                                onResolve={handleResolve}
                                canResolve={canResolve}
                                isResolving={String(resolvingId) === String(item.id)}
                            />
                        ))}
                    </div>
                )}

                {total > 0 && (
                    <div className="evaluation-pagination" style={{ marginTop: 18 }}>
                        <span style={{ fontSize: 12, color: '#737882' }}>
                            {total} items · page {page} of {pageCount}
                        </span>
                        <div style={{ display: 'flex', gap: 8 }}>
                            <button
                                className="btn btn-secondary"
                                disabled={page === 1 || loading}
                                onClick={() => setPage(p => p - 1)}
                            >
                                Prev
                            </button>
                            <button
                                className="btn btn-secondary"
                                disabled={page >= pageCount || loading}
                                onClick={() => setPage(p => p + 1)}
                            >
                                Next
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

function ReviewCard({ item, onResolve, canResolve, isResolving }) {
    const [note, setNote] = useState('');
    const category = item.review_category || 'EVIDENCE';
    const confidence = Number.isFinite(Number(item.extraction_confidence))
        ? Number(item.extraction_confidence)
        : null;
    const metadata = Number.isFinite(Number(item.epistemic_score))
        ? Number(item.epistemic_score)
        : null;
    const sourceTrust = Number.isFinite(Number(item.epistemic_trust_score))
        ? Number(item.epistemic_trust_score)
        : null;
    const isConflict =
        category === 'CONFLICT' ||
        item.lifecycle === 'DISPUTED' ||
        item.neo4j_stance === 'CONTRADICTS';
    const isTechnicalError = category === 'ERROR';
    const reason = getReviewReason({ ...item, review_category: category });

    return (
        <article className={`review-card is-${category.toLowerCase()}`}>
            <div className={`review-border-top ${category.toLowerCase()}`} />

            {/* Header */}
            <div className="review-header">
                <div>
                    <div className={`review-badge ${category.toLowerCase()}`}>
                        {category === 'CONFLICT' && <AlertTriangle size={11} />}
                        {category === 'ENTITY' && <UserRound size={11} />}
                        {category === 'ERROR' && <Cpu size={11} />}
                        {category === 'EVIDENCE' && <FileSearch size={11} />}
                        {category === 'OTHER' && <CircleAlert size={11} />}
                        <span>
                            {category === 'CONFLICT'
                                ? 'Claim conflict'
                                : REVIEW_CATEGORIES.find(o => o.id === category)?.label}
                        </span>
                    </div>
                    <span className="review-claim-id">Claim #{item.id}</span>
                </div>

                <div className="review-meta">
                    <div className="review-confidence">
                        Extraction confidence:{' '}
                        {confidence !== null ? `${Math.round(confidence * 100)}%` : 'N/A'}
                    </div>
                    <div className="review-trust">
                        Routing score: {metadata !== null ? `${Math.round(metadata * 100)}%` : 'N/A'}
                        {' · '}
                        Source trust: {sourceTrust !== null ? `${Math.round(sourceTrust * 100)}%` : 'N/A'}
                    </div>
                </div>
            </div>

            {/* Why it's here */}
            <section
                className={`review-reason ${category.toLowerCase()}`}
                aria-label="Why this claim needs review"
            >
                <strong>Why this claim is here</strong>
                <p>{reason}</p>
            </section>

            {/* Claim content */}
            <div className="review-content">
                <div>
                    <h3 className="review-claim-text">
                        <span className="review-subject">{item.subject}</span>
                        <span className="review-predicate">{item.predicate}</span>
                        <span className="review-object">{item.object_entity}</span>
                    </h3>
                    {item.claim_statement && (
                        <p className="review-claim-statement">{item.claim_statement}</p>
                    )}
                    {item.temporal_anchor && (
                        <span className="review-anchor">
                            Temporal anchor: {item.temporal_anchor}
                        </span>
                    )}
                </div>
                <div className="review-source">
                    <strong>{item.article_title || 'Untitled source'}</strong>
                    <span className="review-source-name">
                        {item.source_name || 'Unknown publisher'}
                    </span>
                    <a
                        href={item.article_url}
                        target="_blank"
                        rel="noreferrer"
                        className="review-link"
                    >
                        <ExternalLink size={12} /> Open source
                    </a>
                </div>
            </div>

            {/* Dates */}
            <dl className="review-dates">
                <div>
                    <dt><CalendarDays size={11} /> Claim captured</dt>
                    <dd>{formatReviewDate(item.created_at, true)}</dd>
                </div>
                <div>
                    <dt><CalendarDays size={11} /> Source published</dt>
                    <dd>{formatReviewDate(item.publish_date)}</dd>
                </div>
                <div>
                    <dt><CalendarDays size={11} /> Source captured</dt>
                    <dd>{formatReviewDate(item.source_captured_at, true)}</dd>
                </div>
                <div>
                    <dt><CalendarDays size={11} /> Claim valid from</dt>
                    <dd>{formatReviewDate(item.valid_from)}</dd>
                </div>
                {item.valid_until && (
                    <div>
                        <dt><CalendarDays size={11} /> Claim valid until</dt>
                        <dd>{formatReviewDate(item.valid_until)}</dd>
                    </div>
                )}
            </dl>
            <p className="review-date-note">
                "Claim captured" is when the extracted claim record was created. Timestamps are in UTC.
            </p>

            {/* Source evidence */}
            <section className="review-evidence" aria-label="Extracted source evidence">
                <h4>Extracted source passage</h4>
                {item.quote_context ? (
                    <blockquote>{item.quote_context}</blockquote>
                ) : (
                    <p className="review-no-evidence">
                        No source passage is attached to this claim. Verify the source directly before continuing.
                    </p>
                )}
            </section>

            {/* Conflict context */}
            {isConflict && (
                <section className="review-conflict-context" aria-label="Conflicting claim">
                    <h4>Competing claim</h4>
                    {item.matched_claim_id ? (
                        <>
                            <p>
                                <strong>Claim #{item.matched_claim_id}:</strong>{' '}
                                {item.matched_subject} — {item.matched_predicate} — {item.matched_object_entity}
                            </p>
                            {item.matched_quote_context && (
                                <blockquote>{item.matched_quote_context}</blockquote>
                            )}
                            <p className="review-conflict-source">
                                {item.matched_source_name || 'Unknown publisher'} · {item.matched_article_title || 'Untitled source'}
                                {item.matched_publish_date &&
                                    ` · Published ${formatReviewDate(item.matched_publish_date)}`}
                            </p>
                            {item.matched_article_url && (
                                <a
                                    href={item.matched_article_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="review-link"
                                >
                                    <ExternalLink size={12} /> Open competing source
                                </a>
                            )}
                        </>
                    ) : (
                        <p>
                            The competing claim is not available in this investigation's review context.
                        </p>
                    )}
                    <p className="review-workflow-note">
                        Accepting this claim continues processing; it does not mark the competing claim false.
                    </p>
                </section>
            )}

            {/* Resolution controls */}
            {canResolve ? (
                <div className="review-resolution">
                    <label htmlFor={`review-note-${item.id}`}>
                        Reviewer note{' '}
                        <span>
                            {isTechnicalError
                                ? '(required for retry; saved to the audit history)'
                                : '(optional; saved to the audit history)'}
                        </span>
                    </label>
                    <textarea
                        id={`review-note-${item.id}`}
                        value={note}
                        onChange={e => setNote(e.target.value)}
                        maxLength={1000}
                        rows={2}
                        placeholder={
                            isTechnicalError
                                ? 'Required: note why the automated check is ready to be retried.'
                                : 'Record the evidence or reasoning behind your decision.'
                        }
                    />

                    {isTechnicalError ? (
                        <>
                            <p className="review-workflow-note">
                                Retrying reruns the automated red-team check and graph-mutation stage.
                                If it fails again, it returns here.
                            </p>
                            <div className="review-actions">
                                <button
                                    type="button"
                                    onClick={() => onResolve(item, 'RETRY', note.trim())}
                                    className="action-btn retry"
                                    disabled={isResolving || !note.trim()}
                                >
                                    <RefreshCcw size={14} />
                                    {isResolving ? 'Queuing retry…' : 'Retry automated review'}
                                </button>
                            </div>
                        </>
                    ) : (
                        <>
                            <p className="review-workflow-note">
                                Approve continues through the pipeline. Reject marks the claim rejected.
                                Retraction removes it from the active truth lifecycle.
                            </p>
                            <div className="review-actions">
                                <button
                                    type="button"
                                    onClick={() => onResolve(item, 'REJECT', note.trim())}
                                    className="action-btn discard"
                                    disabled={isResolving}
                                >
                                    <ShieldClose size={14} /> Reject claim
                                </button>
                                <button
                                    type="button"
                                    onClick={() => onResolve(item, 'RETRACT', note.trim())}
                                    className="action-btn retract"
                                    disabled={isResolving}
                                >
                                    <ShieldAlert size={14} /> Mark retracted
                                </button>
                                <button
                                    type="button"
                                    onClick={() => onResolve(item, 'APPROVE', note.trim())}
                                    className="action-btn approve"
                                    disabled={isResolving}
                                >
                                    <ShieldCheck size={14} />
                                    {isResolving ? 'Continuing…' : 'Approve & continue'}
                                </button>
                            </div>
                        </>
                    )}
                </div>
            ) : (
                <p className="review-readonly-note">
                    You can inspect this hold, but only a project analyst or manager can take action.
                </p>
            )}
        </article>
    );
}
