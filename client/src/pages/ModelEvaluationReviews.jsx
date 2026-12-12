import React, { useEffect, useMemo, useState } from 'react';
import {
    ArrowLeft, ArrowRight, CheckCircle2, ClipboardCheck,
    Gauge, RefreshCcw, ShieldAlert,
} from 'lucide-react';
import { api } from '../api';

const LIMIT = 10;

const REVIEW_STAGES = [
    { id: 'ANNOTATE', label: 'Independent annotation', description: 'Label cases created by another reviewer.' },
    { id: 'ADJUDICATE', label: 'Independent adjudication', description: 'A second reviewer finalizes an annotation.' },
    { id: 'UNCERTAIN', label: 'Uncertain cases', description: 'Resolve or retain cases that could not be labeled confidently.' },
    { id: 'ALL', label: 'All open cases', description: 'All pending, unresolved, and uncertain evaluation cases.' },
];

const TASKS = [
    { id: '', label: 'All evaluation tasks' },
    { id: 'EXTRACTION_FIDELITY', label: 'Extraction fidelity' },
    { id: 'CITATION_ACCURACY', label: 'Citation accuracy' },
    { id: 'DUPLICATE_MATCHING', label: 'Duplicate matching' },
    { id: 'STANCE_CLASSIFICATION', label: 'Stance classification' },
];

const TASK_LABELS = Object.fromEntries(TASKS.filter(task => task.id).map(task => [task.id, task.label]));
const STANCE_LABELS = ['SUPPORTS', 'CONTRADICTS', 'UNRELATED'];

function formatDate(value) {
    if (!value) return 'Not recorded';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Unknown';
    return `${new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        timeZone: 'UTC',
    }).format(date)} UTC`;
}

function formatGate(gate) {
    return gate.replace(/_/g, ' ').toLowerCase();
}

function getEditorMatches(label) {
    const references = label?.referenceClaims || [];
    return Object.fromEntries((label?.matches || []).flatMap(match => {
        const index = references.findIndex(reference => reference.id === match.referenceId);
        return index < 0 ? [] : [[match.predictionId, `reference-${index + 1}`]];
    }));
}

function ErrorMessage({ children }) {
    return <p className="evaluation-error" role="alert">{children}</p>;
}

function JsonDisclosure({ label, value }) {
    return (
        <details className="evaluation-json">
            <summary>{label}</summary>
            <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
    );
}

function EvaluationLabelEditor({ task, item, label, setLabel, referenceText, setReferenceText, matches, setMatches }) {
    if (task === 'CITATION_ACCURACY') {
        return (
            <div className="evaluation-label-grid">
                {[
                    ['citationCorrect', 'Is the cited source correct?'],
                    ['passageExact', 'Is the cited passage an exact match?'],
                ].map(([key, prompt]) => (
                    <label className="evaluation-field" key={key}>
                        {prompt}
                        <select
                            value={label[key] === true ? 'true' : label[key] === false ? 'false' : ''}
                            onChange={event => setLabel(previous => ({
                                ...previous,
                                [key]: event.target.value === '' ? undefined : event.target.value === 'true',
                            }))}
                        >
                            <option value="">Choose an answer</option>
                            <option value="true">Yes</option>
                            <option value="false">No</option>
                        </select>
                    </label>
                ))}
            </div>
        );
    }

    if (task === 'DUPLICATE_MATCHING') {
        return (
            <label className="evaluation-field">
                Do these claims refer to the same underlying claim?
                <select
                    value={label.isDuplicate === true ? 'true' : label.isDuplicate === false ? 'false' : ''}
                    onChange={event => setLabel(previous => ({
                        ...previous,
                        isDuplicate: event.target.value === '' ? undefined : event.target.value === 'true',
                    }))}
                >
                    <option value="">Choose an answer</option>
                    <option value="true">Yes, they are duplicates</option>
                    <option value="false">No, they are different claims</option>
                </select>
            </label>
        );
    }

    if (task === 'STANCE_CLASSIFICATION') {
        return (
            <label className="evaluation-field">
                What is the relationship between the claims?
                <select
                    value={label.stance || ''}
                    onChange={event => setLabel(previous => ({ ...previous, stance: event.target.value }))}
                >
                    <option value="">Choose a stance</option>
                    {STANCE_LABELS.map(stance => <option key={stance} value={stance}>{stance}</option>)}
                </select>
            </label>
        );
    }

    const referenceClaims = referenceText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const referenceIds = referenceClaims.map((_, index) => `reference-${index + 1}`);
    const predictedClaims = item.prediction?.claims || [];
    return (
        <div className="evaluation-extraction-editor">
            <label className="evaluation-field">
                Reference claims, one per line. Leave empty only when the source contains no extractable claims.
                <textarea
                    rows={5}
                    value={referenceText}
                    onChange={event => setReferenceText(event.target.value)}
                    placeholder="Enter one independently verified claim per line"
                />
            </label>
            <div className="evaluation-match-list">
                <strong>Match extracted claims to the reference</strong>
                {predictedClaims.length === 0 && <p>The system produced no claims for this case.</p>}
                {predictedClaims.map(claim => (
                    <label className="evaluation-match-row" key={claim.id}>
                        <span><b>{claim.id}</b> {claim.statement}</span>
                        <select
                            value={matches[claim.id] || ''}
                            onChange={event => setMatches(previous => ({
                                ...previous,
                                [claim.id]: event.target.value,
                            }))}
                        >
                            <option value="">No matching reference</option>
                            {referenceClaims.map((statement, index) => {
                                const id = referenceIds[index];
                                const selectedElsewhere = Object.entries(matches).some(
                                    ([predictionId, referenceId]) => predictionId !== claim.id && referenceId === id,
                                );
                                return (
                                    <option key={id} value={id} disabled={selectedElsewhere}>
                                        {statement}
                                    </option>
                                );
                            })}
                        </select>
                    </label>
                ))}
            </div>
        </div>
    );
}

function isLabelComplete(task, label, referenceText, matches, item) {
    if (task === 'CITATION_ACCURACY') {
        return typeof label.citationCorrect === 'boolean' && typeof label.passageExact === 'boolean';
    }
    if (task === 'DUPLICATE_MATCHING') return typeof label.isDuplicate === 'boolean';
    if (task === 'STANCE_CLASSIFICATION') return STANCE_LABELS.includes(label.stance);
    const referenceCount = referenceText.split(/\r?\n/).map(line => line.trim()).filter(Boolean).length;
    const validReferences = new Set(Array.from({ length: referenceCount }, (_, index) => `reference-${index + 1}`));
    const selectedReferences = Object.entries(matches)
        .filter(([, referenceId]) => referenceId)
        .map(([, referenceId]) => referenceId);
    return selectedReferences.every(referenceId => validReferences.has(referenceId))
        && new Set(selectedReferences).size === selectedReferences.length
        && (item.prediction?.claims || []).every(claim => !matches[claim.id] || validReferences.has(matches[claim.id]));
}

function EvaluationCaseCard({ item, currentUserId, onSaved }) {
    const isAnnotation = item.status === 'PENDING';
    const previousLabel = isAnnotation ? null : item.annotation;
    const [label, setLabel] = useState(previousLabel || {});
    const [referenceText, setReferenceText] = useState(
        (previousLabel?.referenceClaims || []).map(claim => claim.statement).join('\n'),
    );
    const [matches, setMatches] = useState(getEditorMatches(previousLabel));
    const [note, setNote] = useState(isAnnotation ? '' : item.annotation_note || '');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const reviewerConflict = isAnnotation
        ? Number(item.created_by) === Number(currentUserId)
        : Number(item.annotator_id) === Number(currentUserId);
    const complete = isLabelComplete(item.task, label, referenceText, matches, item);

    const submit = async decision => {
        setSaving(true);
        setError('');
        try {
            if (decision === 'UNCERTAIN') {
                if (isAnnotation) {
                    await api.annotateEvaluationCase(item.id, { decision, note: note || null });
                } else {
                    await api.adjudicateEvaluationCase(item.id, { decision, note: note || null });
                }
            } else {
                let finalLabel = label;
                if (item.task === 'EXTRACTION_FIDELITY') {
                    const referenceClaims = referenceText.split(/\r?\n/)
                        .map(line => line.trim())
                        .filter(Boolean)
                        .map((statement, index) => ({ id: `reference-${index + 1}`, statement }));
                    finalLabel = {
                        referenceClaims,
                        matches: Object.entries(matches)
                            .filter(([, referenceId]) => referenceId)
                            .map(([predictionId, referenceId]) => ({ predictionId, referenceId })),
                    };
                }
                const payload = { decision: isAnnotation ? 'LABEL' : 'ADJUDICATED', label: finalLabel, note: note || null };
                if (isAnnotation) await api.annotateEvaluationCase(item.id, payload);
                else await api.adjudicateEvaluationCase(item.id, payload);
            }
            await onSaved();
        } catch (submitError) {
            setError(submitError.message || 'Unable to save the evaluation review.');
        } finally {
            setSaving(false);
        }
    };

    return (
        <article className="evaluation-case review-card">
            <header className="evaluation-case-header">
                <div>
                    <span className="evaluation-task">{TASK_LABELS[item.task] || item.task}</span>
                    <h2>Case {item.id}</h2>
                </div>
                <span className={`evaluation-split ${item.dataset_split === 'HOLDOUT' ? 'holdout' : ''}`}>
                    {item.dataset_split}
                </span>
            </header>
            <div className="evaluation-case-meta">
                <span><b>Dataset:</b> {item.dataset_version}</span>
                <span><b>System:</b> {item.system_version || 'legacy-unspecified'}</span>
                <span><b>Model:</b> {item.model_version || 'Not recorded'}</span>
                <span><b>Created:</b> {formatDate(item.created_at)}</span>
            </div>

            <div className="evaluation-evidence">
                <JsonDisclosure label="Frozen case input" value={item.input} />
                <JsonDisclosure label="Frozen system prediction" value={item.prediction} />
                <JsonDisclosure label="Source references" value={item.source_refs} />
                {!isAnnotation && item.annotation && (
                    <JsonDisclosure label="Initial reviewer label" value={item.annotation} />
                )}
            </div>

            {item.review_history?.length > 0 && (
                <details className="evaluation-history">
                    <summary>Review history ({item.review_history.length})</summary>
                    <ol>
                        {item.review_history.map((event, index) => (
                            <li key={`${event.action}-${index}`}>
                                <b>{event.action}</b> by {event.reviewerEmail || 'reviewer'} · {formatDate(event.createdAt)}
                                {event.note && <p>{event.note}</p>}
                            </li>
                        ))}
                    </ol>
                </details>
            )}

            {reviewerConflict ? (
                <div className="evaluation-reviewer-warning" role="status">
                    <ShieldAlert size={18} />
                    <span>
                        {isAnnotation
                            ? 'You created this case. Another platform admin must provide the independent annotation.'
                            : 'You provided the initial annotation. A different platform admin must adjudicate it.'}
                    </span>
                </div>
            ) : (
                <div className="evaluation-review-form">
                    <h3>{isAnnotation ? 'Independent annotation' : 'Independent adjudication'}</h3>
                    <p>
                        {isAnnotation
                            ? 'Compare the frozen input with the system prediction and enter the reference label.'
                            : 'Review the first label independently, then submit the final gold label.'}
                    </p>
                    <EvaluationLabelEditor
                        task={item.task}
                        item={item}
                        label={label}
                        setLabel={setLabel}
                        referenceText={referenceText}
                        setReferenceText={setReferenceText}
                        matches={matches}
                        setMatches={setMatches}
                    />
                    <label className="evaluation-field">
                        Reviewer note (optional)
                        <textarea rows={2} value={note} onChange={event => setNote(event.target.value)} />
                    </label>
                    {error && <ErrorMessage>{error}</ErrorMessage>}
                    <div className="evaluation-actions">
                        <button
                            type="button"
                            className="btn btn-primary"
                            disabled={saving || !complete}
                            onClick={() => submit('LABEL')}
                        >
                            <CheckCircle2 size={16} />
                            {isAnnotation ? 'Submit independent label' : 'Finalize gold label'}
                        </button>
                        <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={saving}
                            onClick={() => submit('UNCERTAIN')}
                        >
                            {isAnnotation ? 'Mark uncertain' : 'Cannot adjudicate'}
                        </button>
                    </div>
                    {!complete && <small className="evaluation-hint">Complete the required task labels before submitting.</small>}
                </div>
            )}
        </article>
    );
}

function QualityGates({ evaluation, loading, error }) {
    if (loading) return <p className="evaluation-muted">Loading holdout quality gates…</p>;
    if (error) return <ErrorMessage>{error}</ErrorMessage>;
    if (!evaluation?.groups?.length) {
        return (
            <p className="evaluation-muted">
                No adjudicated holdout evaluation sets are available yet. Pipeline status and graph presence are not correctness labels.
            </p>
        );
    }
    return (
        <div className="evaluation-groups">
            {evaluation.groups.map(group => (
                <section className="evaluation-group" key={`${group.datasetVersion}-${group.systemVersion}-${group.modelVersion || 'unspecified'}`}>
                    <header>
                        <strong>{group.datasetVersion}</strong>
                        <span>System: {group.systemVersion || 'legacy-unspecified'}</span>
                        <span>Model: {group.modelVersion || 'Not recorded'}</span>
                    </header>
                    <div className="evaluation-gate-grid">
                        {Object.entries(group.tasks).map(([task, result]) => (
                            <article className="evaluation-gate-card" key={task}>
                                <h4>{TASK_LABELS[task] || task}</h4>
                                <strong className={`evaluation-gate gate-${result.releaseGate.toLowerCase()}`}>
                                    {formatGate(result.releaseGate)}
                                </strong>
                                <p>{result.adjudicatedCases} / {result.minimumRequired} adjudicated holdout cases</p>
                                <p>{result.reviewableCases} cases awaiting/under review</p>
                                <details>
                                    <summary>Metrics and acceptance targets</summary>
                                    <pre>{JSON.stringify({ metrics: result.metrics, thresholds: result.thresholds }, null, 2)}</pre>
                                </details>
                            </article>
                        ))}
                    </div>
                </section>
            ))}
        </div>
    );
}

export default function ModelEvaluationReviews({ currentUser }) {
    const [stage, setStage] = useState('ANNOTATE');
    const [task, setTask] = useState('');
    const [page, setPage] = useState(1);
    const [refreshToken, setRefreshToken] = useState(0);
    const [queue, setQueue] = useState({ cases: [], counts: {}, total: 0 });
    const [queueLoading, setQueueLoading] = useState(true);
    const [queueError, setQueueError] = useState('');
    const [evaluation, setEvaluation] = useState(null);
    const [curveLoading, setCurveLoading] = useState(true);
    const [curveError, setCurveError] = useState('');

    useEffect(() => {
        let current = true;
        setQueueLoading(true);
        setQueueError('');
        api.getEvaluationReviewQueue({ task, stage, page, limit: LIMIT })
            .then(result => {
                if (!current) return;
                setQueue(result);
                if (page > 1 && (page - 1) * LIMIT >= result.total) {
                    setPage(Math.max(1, Math.ceil(result.total / LIMIT)));
                }
            })
            .catch(error => {
                if (!current) return;
                setQueueError(error.message || 'Could not load evaluation review cases.');
            })
            .finally(() => {
                if (current) setQueueLoading(false);
            });
        return () => { current = false; };
    }, [stage, task, page, refreshToken]);

    const loadCurve = async () => {
        setCurveLoading(true);
        setCurveError('');
        try {
            const result = await api.getCalibrationCurve();
            setEvaluation(result.evaluation);
        } catch (error) {
            setCurveError(error.message || 'Could not load model quality gates.');
        } finally {
            setCurveLoading(false);
        }
    };

    useEffect(() => { loadCurve(); }, []);

    const activeStage = useMemo(() => REVIEW_STAGES.find(item => item.id === stage), [stage]);
    const pageCount = Math.max(1, Math.ceil(queue.total / LIMIT));
    const onSaved = async () => {
        setRefreshToken(value => value + 1);
        await loadCurve();
    };

    return (
        <div className="page-container evaluation-page">
            <div className="page-content evaluation-page-content">
                <header className="page-header">
                    <div>
                        <div className="page-title"><ClipboardCheck size={25} /> Model evaluation</div>
                        <p className="page-subtitle">
                            Admin-only model-quality review. This is separate from project claim review and never treats pipeline approval as ground truth.
                        </p>
                    </div>
                    <button className="btn btn-secondary" type="button" onClick={() => {
                        setRefreshToken(value => value + 1);
                        loadCurve();
                    }}>
                        <RefreshCcw size={15} /> Refresh
                    </button>
                </header>

                <section className="evaluation-workflow" aria-label="Model evaluation workflow">
                    <h2><Gauge size={18} /> Independent review workflow</h2>
                    <ol>
                        <li><b>Annotate:</b> an admin other than the case creator enters an initial task-specific label.</li>
                        <li><b>Adjudicate:</b> a different admin reviews that label and finalizes the gold label.</li>
                        <li><b>Measure:</b> only adjudicated HOLDOUT cases count toward quality gates; uncertain cases remain excluded.</li>
                    </ol>
                </section>

                <section className="evaluation-quality-section">
                    <h2>Holdout quality gates</h2>
                    <QualityGates evaluation={evaluation} loading={curveLoading} error={curveError} />
                </section>

                <section className="evaluation-queue-section">
                    <header className="evaluation-section-header">
                        <div>
                            <h2>Evaluation review queue</h2>
                            <p>{activeStage?.description}</p>
                        </div>
                        <label className="evaluation-task-filter">
                            Filter task
                            <select
                                value={task}
                                onChange={event => { setTask(event.target.value); setPage(1); }}
                            >
                                {TASKS.map(option => <option key={option.id || 'all'} value={option.id}>{option.label}</option>)}
                            </select>
                        </label>
                    </header>
                    <div className="review-tabs evaluation-tabs" role="tablist" aria-label="Evaluation workflow stage">
                        {REVIEW_STAGES.map(item => (
                            <button
                                key={item.id}
                                type="button"
                                role="tab"
                                aria-selected={stage === item.id}
                                className={`review-tab ${stage === item.id ? 'active' : ''}`}
                                onClick={() => { setStage(item.id); setPage(1); }}
                            >
                                {item.label}
                                <span className="review-tab-count">{queue.counts?.[item.id] || 0}</span>
                            </button>
                        ))}
                    </div>

                    {queueError && <ErrorMessage>{queueError}</ErrorMessage>}
                    {queueLoading ? (
                        <div className="state-container" role="status" aria-label="Loading evaluation queue">
                            <RefreshCcw size={28} style={{ color: 'var(--color-info)', animation: 'spin 1s linear infinite' }} />
                        </div>
                    ) : queueError ? null : queue.cases.length === 0 ? (
                        <div className="evaluation-empty">
                            <CheckCircle2 size={22} />
                            <p>No cases in this workflow stage.</p>
                        </div>
                    ) : (
                        <div className="evaluation-case-list">
                            {queue.cases.map(item => (
                                <EvaluationCaseCard
                                    key={item.id}
                                    item={item}
                                    currentUserId={currentUser?.id}
                                    onSaved={onSaved}
                                />
                            ))}
                        </div>
                    )}

                    {queue.total > 0 && (
                        <div className="evaluation-pagination">
                            <span>{queue.total} cases · page {page} of {pageCount}</span>
                            <div>
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={page <= 1 || queueLoading}
                                    onClick={() => setPage(current => current - 1)}
                                >
                                    <ArrowLeft size={15} /> Previous
                                </button>
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    disabled={page >= pageCount || queueLoading}
                                    onClick={() => setPage(current => current + 1)}
                                >
                                    Next <ArrowRight size={15} />
                                </button>
                            </div>
                        </div>
                    )}
                </section>
            </div>
        </div>
    );
}
