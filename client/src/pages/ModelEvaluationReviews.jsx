import React, { useEffect, useMemo, useState } from 'react';
import {
    ArrowLeft, ArrowRight, CheckCircle2, ClipboardCheck,
    Gauge, LoaderCircle, RefreshCcw, ShieldAlert,
} from 'lucide-react';
import { api } from '../api';

const LIMIT = 10;

const STAGES = [
    { id: 'ANNOTATE',    label: 'Annotate',      description: 'Label model predictions independently.' },
    { id: 'ADJUDICATE',  label: 'Adjudicate',    description: 'Finalize a second reviewer\'s annotation.' },
    { id: 'UNCERTAIN',   label: 'Uncertain',     description: 'Resolve cases that couldn\'t be labeled confidently.' },
    { id: 'ALL',         label: 'All open',      description: 'All pending and unresolved cases.' },
];

const TASKS = [
    { id: '',                      label: 'All tasks' },
    { id: 'EXTRACTION_FIDELITY',   label: 'Extraction fidelity' },
    { id: 'CITATION_ACCURACY',     label: 'Citation accuracy' },
    { id: 'DUPLICATE_MATCHING',    label: 'Duplicate matching' },
    { id: 'STANCE_CLASSIFICATION', label: 'Stance classification' },
];

const TASK_LABELS = Object.fromEntries(TASKS.filter(t => t.id).map(t => [t.id, t.label]));
const STANCE_OPTIONS = ['SUPPORTS', 'CONTRADICTS', 'UNRELATED'];

function fmtDate(val) {
    if (!val) return '—';
    const d = new Date(val);
    return isNaN(d) ? '—' : new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(d) + ' UTC';
}

function MetricRow({ label, value }) {
    return (
        <div className="row">
            <span>{label}</span>
            <span>{value != null ? (typeof value === 'number' ? (value * 100).toFixed(1) + '%' : value) : '—'}</span>
        </div>
    );
}

function EvalMetrics({ evaluation }) {
    if (!evaluation || Object.keys(evaluation).length === 0) {
        return (
            <div className="empty-panel compact">
                <ClipboardCheck size={24} color="var(--text-muted)" />
                <h3>No adjudicated cases yet</h3>
                <p>Annotate and adjudicate cases below to build the holdout evaluation set.</p>
            </div>
        );
    }

    return (
        <div className="evaluation-metrics-grid">
            {Object.entries(evaluation).map(([task, metrics]) => (
                <div key={task} className="eval-metric-card">
                    <div className="task">{TASK_LABELS[task] || task}</div>
                    <MetricRow label="Precision" value={metrics.precision} />
                    <MetricRow label="Recall"    value={metrics.recall} />
                    <MetricRow label="F1"        value={metrics.f1} />
                    <MetricRow label="Cases"     value={metrics.total_cases} />
                </div>
            ))}
        </div>
    );
}

function LabelEditor({ task, label, setLabel }) {
    if (task === 'CITATION_ACCURACY') {
        return (
            <div className="evaluation-label-grid">
                {[
                    ['citationCorrect', 'Is the cited source correct?'],
                    ['passageExact',    'Is the cited passage an exact match?'],
                ].map(([key, prompt]) => (
                    <label key={key} className="evaluation-field">
                        {prompt}
                        <select
                            value={label[key] === true ? 'true' : label[key] === false ? 'false' : ''}
                            onChange={e => setLabel(p => ({ ...p, [key]: e.target.value === '' ? undefined : e.target.value === 'true' }))}
                        >
                            <option value="">Choose…</option>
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
                Are these the same underlying claim?
                <select
                    value={label.isDuplicate === true ? 'true' : label.isDuplicate === false ? 'false' : ''}
                    onChange={e => setLabel(p => ({ ...p, isDuplicate: e.target.value === '' ? undefined : e.target.value === 'true' }))}
                >
                    <option value="">Choose…</option>
                    <option value="true">Yes, duplicates</option>
                    <option value="false">No, different claims</option>
                </select>
            </label>
        );
    }

    if (task === 'STANCE_CLASSIFICATION') {
        return (
            <label className="evaluation-field">
                Relationship between claims
                <select value={label.stance || ''} onChange={e => setLabel(p => ({ ...p, stance: e.target.value }))}>
                    <option value="">Choose…</option>
                    {STANCE_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
            </label>
        );
    }

    // EXTRACTION_FIDELITY
    const fields = [
        ['subjectCorrect',      'Subject is correct'],
        ['predicateCorrect',    'Predicate is correct'],
        ['objectCorrect',       'Object is correct'],
        ['temporalCorrect',     'Temporal anchor is correct'],
        ['verifiabilityCorrect','Verifiability flag is correct'],
    ];

    return (
        <div className="evaluation-label-grid">
            {fields.map(([key, prompt]) => (
                <label key={key} className="evaluation-field">
                    {prompt}
                    <select
                        value={label[key] === true ? 'true' : label[key] === false ? 'false' : ''}
                        onChange={e => setLabel(p => ({ ...p, [key]: e.target.value === '' ? undefined : e.target.value === 'true' }))}
                    >
                        <option value="">Choose…</option>
                        <option value="true">Correct</option>
                        <option value="false">Incorrect</option>
                    </select>
                </label>
            ))}
        </div>
    );
}

function EvaluationCaseCard({ item, stage, onSubmit }) {
    const [label, setLabel]   = useState({});
    const [note, setNote]     = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError]   = useState('');
    const [done, setDone]     = useState(false);

    const isAdjudicate = stage === 'ADJUDICATE';
    const task = item.task;

    const handleSubmit = async () => {
        setLoading(true);
        setError('');
        try {
            if (isAdjudicate) {
                await api.adjudicateEvaluationCase(item.id, { gold_label: label, adjudication_note: note });
            } else {
                await api.annotateEvaluationCase(item.id, { annotation: label, annotation_note: note });
            }
            setDone(true);
            onSubmit(item.id);
        } catch (e) {
            setError(e.message || 'Submission failed.');
        } finally {
            setLoading(false);
        }
    };

    if (done) {
        return (
            <div className="evaluation-case-card">
                <div style={{ padding: '16px 18px', display: 'flex', alignItems: 'center', gap: 10, color: 'var(--color-emerald)', fontSize: 12.5 }}>
                    <CheckCircle2 size={16} /> Submitted — thank you.
                </div>
            </div>
        );
    }

    return (
        <div className="evaluation-case-card">
            <div className="evaluation-case-header">
                <div>
                    <span className="badge badge-blue" style={{ marginRight: 8 }}>{TASK_LABELS[task] || task}</span>
                    <span className="task-label">Case #{String(item.id).slice(0, 8)}</span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{fmtDate(item.created_at)}</div>
            </div>

            <div className="evaluation-case-body">
                {/* Input section */}
                <div className="evaluation-section">
                    <h4>Input</h4>
                    {item.input && typeof item.input === 'object' ? (
                        <div style={{ display: 'grid', gap: 6 }}>
                            {Object.entries(item.input).slice(0, 8).map(([k, v]) => (
                                <div key={k} style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 10, fontSize: 12 }}>
                                    <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>{k.replace(/_/g, ' ')}</span>
                                    <span style={{ color: 'var(--text-secondary)' }}>{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>No input data.</span>
                    )}
                </div>

                {/* Model prediction */}
                <div className="evaluation-section">
                    <h4>Model prediction</h4>
                    {item.prediction && typeof item.prediction === 'object' ? (
                        <div style={{ display: 'grid', gap: 6 }}>
                            {Object.entries(item.prediction).slice(0, 8).map(([k, v]) => (
                                <div key={k} style={{ display: 'grid', gridTemplateColumns: '140px 1fr', gap: 10, fontSize: 12 }}>
                                    <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>{k.replace(/_/g, ' ')}</span>
                                    <span style={{ color: 'var(--text-secondary)' }}>{typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v ?? '—')}</span>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No prediction data.</span>
                    )}
                </div>

                {/* Prior annotation for adjudication */}
                {isAdjudicate && item.annotation && (
                    <div className="evaluation-section">
                        <h4>Prior annotation</h4>
                        <div style={{ padding: '10px 12px', background: 'var(--bg-base)', borderRadius: 'var(--radius-md)', fontSize: 12, color: 'var(--text-secondary)', border: '1px solid var(--border-subtle)' }}>
                            {JSON.stringify(item.annotation, null, 2)}
                        </div>
                        {item.annotation_note && (
                            <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)', fontStyle: 'italic' }}>"{item.annotation_note}"</div>
                        )}
                    </div>
                )}

                {/* Label editor */}
                <div className="evaluation-section">
                    <h4>{isAdjudicate ? 'Your gold label' : 'Your annotation'}</h4>
                    <LabelEditor task={task} label={label} setLabel={setLabel} />
                </div>

                {/* Note */}
                <label className="evaluation-field">
                    Note <span style={{ color: 'var(--text-muted)', fontSize: 10, fontWeight: 400 }}>(optional)</span>
                    <textarea
                        value={note}
                        onChange={e => setNote(e.target.value)}
                        placeholder="Explain your reasoning or flag edge cases…"
                        rows={2}
                    />
                </label>

                {error && <p className="evaluation-error">{error}</p>}

                <div className="evaluation-actions">
                    <button className="btn btn-primary" onClick={handleSubmit} disabled={loading}>
                        {loading
                            ? <><LoaderCircle size={13} className="spin" /> Saving…</>
                            : isAdjudicate ? 'Submit gold label' : 'Submit annotation'
                        }
                    </button>
                </div>
            </div>
        </div>
    );
}

export default function ModelEvaluationReviews({ currentUser }) {
    const [curveLoading, setCurveLoading] = useState(true);
    const [evaluation, setEvaluation]     = useState({});
    const [curveError, setCurveError]     = useState('');

    const [stage, setStage]           = useState('ANNOTATE');
    const [task, setTask]             = useState('');
    const [page, setPage]             = useState(1);
    const [items, setItems]           = useState([]);
    const [total, setTotal]           = useState(0);
    const [queueLoading, setQueueLoading] = useState(true);
    const [queueError, setQueueError]     = useState('');

    const loadCurve = async () => {
        setCurveLoading(true);
        setCurveError('');
        try {
            const data = await api.getCalibrationCurve();
            setEvaluation(data?.evaluation || {});
        } catch (e) {
            setCurveError(e.message || 'Failed to load evaluation metrics.');
        } finally {
            setCurveLoading(false);
        }
    };

    const loadQueue = async () => {
        setQueueLoading(true);
        setQueueError('');
        try {
            const data = await api.getEvaluationReviewQueue({ task, stage, page, limit: LIMIT });
            setItems(data.items || []);
            setTotal(data.total || 0);
        } catch (e) {
            setQueueError(e.message || 'Failed to load review queue.');
        } finally {
            setQueueLoading(false);
        }
    };

    useEffect(() => { loadCurve(); }, []);
    useEffect(() => { loadQueue(); }, [stage, task, page]);

    const handleCaseSubmit = (id) => {
        setItems(prev => prev.filter(i => i.id !== id));
        setTotal(t => Math.max(0, t - 1));
    };

    return (
        <div className="evaluation-page">
            {/* Header */}
            <div className="page-header">
                <div>
                    <h1 className="page-title"><ClipboardCheck size={22} /> Model evaluation</h1>
                    <p className="page-subtitle">
                        Human adjudication of AI predictions. Build the holdout set by annotating cases; second reviewers adjudicate to produce gold labels.
                    </p>
                </div>
                <button className="btn btn-secondary btn-sm" onClick={() => { loadCurve(); loadQueue(); }}>
                    <RefreshCcw size={12} /> Refresh
                </button>
            </div>

            {/* Accuracy curve */}
            <div className="evaluation-curve-card">
                <div className="flex items-center justify-between gap-10" style={{ marginBottom: 14 }}>
                    <h2 style={{ display: 'flex', alignItems: 'center', gap: 8 }}><Gauge size={16} /> Accuracy metrics (holdout set)</h2>
                    {curveLoading && <LoaderCircle size={16} className="spin" color="var(--text-muted)" />}
                </div>
                {curveError
                    ? <p className="evaluation-error">{curveError}</p>
                    : <EvalMetrics evaluation={evaluation} />
                }
            </div>

            {/* Stage + task filters */}
            <div className="flex items-center gap-3 mb-3" style={{ marginBottom: 16, flexWrap: 'wrap' }}>
                <div className="tab-bar">
                    {STAGES.map(s => (
                        <button key={s.id} className={`tab-bar-item ${stage === s.id ? 'active' : ''}`} onClick={() => { setStage(s.id); setPage(1); }}>
                            {s.label}
                        </button>
                    ))}
                </div>
                <select
                    style={{ padding: '7px 12px', border: '1px solid var(--border-light)', borderRadius: 'var(--radius-md)', fontSize: 12, color: 'var(--text-secondary)', background: 'var(--bg-surface)' }}
                    value={task}
                    onChange={e => { setTask(e.target.value); setPage(1); }}
                    aria-label="Filter by task"
                >
                    {TASKS.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
            </div>

            {/* Stage description */}
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 16 }}>
                {STAGES.find(s => s.id === stage)?.description}
            </p>

            {/* Queue */}
            {queueLoading ? (
                <div className="state-container" style={{ padding: '32px 0' }}>
                    <LoaderCircle size={22} className="spin" color="var(--color-blue)" />
                    <p>Loading cases…</p>
                </div>
            ) : queueError ? (
                <p className="evaluation-error">{queueError}</p>
            ) : items.length === 0 ? (
                <div className="empty-panel">
                    <CheckCircle2 size={28} color="var(--color-emerald)" />
                    <h3>No cases to review</h3>
                    <p>All cases in this stage have been handled. Try another stage or task filter.</p>
                </div>
            ) : (
                <>
                    {items.map(item => (
                        <EvaluationCaseCard
                            key={item.id}
                            item={item}
                            stage={stage}
                            onSubmit={handleCaseSubmit}
                        />
                    ))}

                    {total > LIMIT && (
                        <div className="pagination">
                            <button className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>
                                <ArrowLeft size={13} /> Prev
                            </button>
                            <span className="pagination-info">Page {page} of {Math.ceil(total / LIMIT)} · {total} cases</span>
                            <button className="btn btn-secondary btn-sm" disabled={page >= Math.ceil(total / LIMIT)} onClick={() => setPage(p => p + 1)}>
                                Next <ArrowRight size={13} />
                            </button>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
