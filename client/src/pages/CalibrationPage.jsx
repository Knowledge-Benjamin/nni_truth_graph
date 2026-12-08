import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, CheckCircle2, CircleAlert, RefreshCw } from 'lucide-react';
import { api } from '../api';

const TASK_NAMES = {
    EXTRACTION_FIDELITY: 'Extraction fidelity',
    CITATION_ACCURACY: 'Citation accuracy',
    DUPLICATE_MATCHING: 'Duplicate matching',
    STANCE_CLASSIFICATION: 'Support / contradiction classification',
};

const LABEL_TEMPLATES = {
    EXTRACTION_FIDELITY: { referenceClaims: [], matches: [] },
    CITATION_ACCURACY: { citationCorrect: false, passageExact: false },
    DUPLICATE_MATCHING: { isDuplicate: false },
    STANCE_CLASSIFICATION: { stance: 'SUPPORTS' },
};

const METRIC_NAMES = {
    precision: 'Precision',
    recall: 'Recall',
    citationAccuracy: 'Correct source citation',
    exactPassageRate: 'Exact passage',
    macroF1: 'Macro F1',
    supportPrecision: 'Support precision',
    contradictionPrecision: 'Contradiction precision',
    coverage: 'Automated coverage',
};
const TASK_METRICS = {
    EXTRACTION_FIDELITY: ['precision', 'recall'],
    CITATION_ACCURACY: ['citationAccuracy', 'exactPassageRate'],
    DUPLICATE_MATCHING: ['precision', 'recall'],
    STANCE_CLASSIFICATION: [
        'macroF1', 'supportPrecision', 'contradictionPrecision', 'coverage', 'abstained',
    ],
};

const formatPercent = value => value === null || value === undefined
    ? 'Not measurable'
    : `${(value * 100).toFixed(1)}%`;

const panelStyle = {
    background: '#0f172a',
    border: '1px solid #1e293b',
    borderRadius: 10,
    padding: 18,
};

export default function CalibrationPage() {
    const [evaluation, setEvaluation] = useState(null);
    const [cases, setCases] = useState([]);
    const [selectedId, setSelectedId] = useState(null);
    const [labelDraft, setLabelDraft] = useState('{}');
    const [note, setNote] = useState('');
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');

    const selectedCase = useMemo(
        () => cases.find(item => item.id === selectedId) || null,
        [cases, selectedId],
    );

    const loadData = useCallback(async () => {
        setError('');
        try {
            const [result, queue] = await Promise.all([
                api.getCalibrationCurve(),
                api.getEvaluationReviewQueue(),
            ]);
            setEvaluation(result.evaluation);
            setCases(queue.cases);
            setSelectedId(current => queue.cases.some(item => item.id === current)
                ? current
                : (queue.cases[0]?.id ?? null));
        } catch (loadError) {
            setError(loadError.message);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        loadData();
    }, [loadData]);

    useEffect(() => {
        if (!selectedCase) {
            setLabelDraft('{}');
            setNote('');
            return;
        }
        const draft = selectedCase.status === 'NEEDS_ADJUDICATION' && selectedCase.annotation
            ? selectedCase.annotation
            : LABEL_TEMPLATES[selectedCase.task];
        setLabelDraft(JSON.stringify(draft, null, 2));
        setNote('');
    }, [selectedCase]);

    const submitReview = async (action, decision) => {
        if (!selectedCase) return;
        setBusy(true);
        setError('');
        setMessage('');
        try {
            let body = { decision, note: note || null };
            if (decision === 'LABEL' || decision === 'ADJUDICATED') {
                body.label = JSON.parse(labelDraft);
            }
            if (action === 'annotate') {
                await api.annotateEvaluationCase(selectedCase.id, body);
                setMessage('Independent annotation saved. A second reviewer must adjudicate it before it enters the benchmark.');
            } else {
                await api.adjudicateEvaluationCase(selectedCase.id, body);
                setMessage(decision === 'UNCERTAIN'
                    ? 'Case retained as uncertain and excluded from metrics.'
                    : 'Case adjudicated and added to the evaluation set.');
            }
            await loadData();
        } catch (reviewError) {
            setError(reviewError instanceof SyntaxError
                ? 'Label must be valid JSON.'
                : reviewError.message);
        } finally {
            setBusy(false);
        }
    };

    if (loading) {
        return <div style={{ padding: 40, color: '#94a3b8' }}><Activity className="animate-spin" /> Loading evaluation data…</div>;
    }

    if (!evaluation) {
        return <div role="alert" style={{ padding: 40, color: '#fecaca' }}>Evaluation data unavailable: {error || 'No evaluation response received.'}</div>;
    }

    return (
        <main style={{ padding: 32, maxWidth: 1200, margin: '0 auto', color: '#e2e8f0' }}>
            <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'start', gap: 20, marginBottom: 24 }}>
                <div>
                    <h1 style={{ fontSize: 26, margin: '0 0 8px' }}>Quality evaluation</h1>
                    <p style={{ maxWidth: 820, color: '#94a3b8', lineHeight: 1.6, margin: 0 }}>
                        Only independently adjudicated human labels from the held-out split count as ground truth. Production acceptance, graph presence, and model confidence are not correctness labels. Pending and uncertain cases remain visible for review and are excluded from scores.
                    </p>
                </div>
                <button onClick={loadData} disabled={busy} style={buttonStyle}>
                    <RefreshCw size={15} /> Refresh
                </button>
            </header>

            {error && <div role="alert" style={alertStyle}>{error}</div>}
            {message && <div role="status" style={successStyle}>{message}</div>}

            <section aria-label="Evaluation results">
                {evaluation.groups.length === 0 ? (
                    <div style={{ ...panelStyle, color: '#fcd34d' }}>
                        No held-out evaluation cases have been collected. No accuracy or release readiness can be reported yet.
                    </div>
                ) : evaluation.groups.map(group => (
                    <div key={`${group.datasetVersion}:${group.systemVersion}:${group.modelVersion || ''}`} style={{ marginBottom: 18 }}>
                        <h2 style={{ color: '#cbd5e1', fontSize: 14, margin: '0 0 10px' }}>
                            Dataset {group.datasetVersion} · System {group.systemVersion} · Model {group.modelVersion || 'not recorded'}
                        </h2>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(245px, 1fr))', gap: 14 }}>
                            {Object.entries(group.tasks).map(([task, result]) => (
                                <article key={task} style={panelStyle}>
                                    <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>{TASK_NAMES[task]}</div>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#94a3b8', fontSize: 12, marginBottom: 12 }}>
                                        <span>{result.adjudicatedCases} adjudicated</span>
                                        <span>{result.reviewableCases} reviewable</span>
                                    </div>
                                    <div style={{
                                        display: 'flex', gap: 6, alignItems: 'center', fontSize: 11,
                                        color: result.releaseGate === 'MEETS_TARGET' ? '#86efac' : result.releaseGate === 'BELOW_TARGET' ? '#fca5a5' : '#fcd34d',
                                        textTransform: 'uppercase', fontWeight: 700,
                                    }}>
                                        {result.releaseGate === 'MEETS_TARGET' ? <CheckCircle2 size={14} /> : <CircleAlert size={14} />}
                                        {result.releaseGate.replaceAll('_', ' ')}
                                    </div>
                                    {result.releaseGate === 'INSUFFICIENT_DATA' && (
                                        <div style={{ color: '#94a3b8', fontSize: 12, marginTop: 6 }}>
                                            Requires {result.minimumRequired} adjudicated cases before a release gate can be assessed.
                                        </div>
                                    )}
                                    <div style={{ borderTop: '1px solid #263449', marginTop: 12, paddingTop: 8 }}>
                                        {TASK_METRICS[task].map(key => {
                                            const value = result.metrics?.[key];
                                            return (
                                                <div key={key} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, padding: '4px 0' }}>
                                                    <span style={{ color: '#94a3b8' }}>{METRIC_NAMES[key] || key}</span>
                                                    <span>{key === 'abstained' ? value : formatPercent(value)}</span>
                                                </div>
                                            );
                                        })}
                                        {result.metrics?.perClass && Object.entries(result.metrics.perClass).map(([label, values]) => (
                                            <div key={label} style={{ fontSize: 11, color: '#94a3b8', paddingTop: 5 }}>
                                                {label}: precision {formatPercent(values.precision)} · recall {formatPercent(values.recall)}
                                            </div>
                                        ))}
                                    </div>
                                    <div style={{ color: '#64748b', fontSize: 10, marginTop: 8 }}>
                                        Targets: {Object.entries(result.thresholds).map(([name, value]) => `${METRIC_NAMES[name] || name} ≥ ${formatPercent(value)}`).join(' · ')}
                                    </div>
                                </article>
                            ))}
                        </div>
                    </div>
                ))}
            </section>

            <section style={{ ...panelStyle, marginTop: 24 }}>
                <h2 style={{ fontSize: 17, margin: '0 0 8px' }}>Evaluation review queue</h2>
                <p style={{ color: '#94a3b8', fontSize: 12, lineHeight: 1.5, marginTop: 0 }}>
                    Each case preserves its source references, frozen system and model versions, dataset split, and review history. A different reviewer must adjudicate an annotation before it is included in metrics. Mark ambiguous cases uncertain; do not force a verdict.
                </p>
                {cases.length === 0 ? (
                    <div style={{ color: '#94a3b8', padding: '16px 0' }}>No evaluation cases are awaiting review. No benchmark accuracy is claimed until real cases are added and adjudicated.</div>
                ) : (
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(230px, 0.8fr) minmax(340px, 1.6fr)', gap: 18 }}>
                        <div style={{ display: 'grid', alignContent: 'start', gap: 8 }}>
                            {cases.map(item => (
                                <button
                                    key={item.id}
                                    onClick={() => setSelectedId(item.id)}
                                    style={{
                                        ...queueButtonStyle,
                                        borderColor: item.id === selectedId ? '#3b82f6' : '#263449',
                                        background: item.id === selectedId ? 'rgba(59,130,246,0.12)' : 'transparent',
                                    }}
                                >
                                    <strong>{TASK_NAMES[item.task]}</strong>
                                    <span style={{ display: 'block', color: '#94a3b8', marginTop: 4 }}>Case {item.id} · {item.status.replaceAll('_', ' ')}</span>
                                    <span style={{ display: 'block', color: '#64748b', marginTop: 3 }}>{item.dataset_version} · {item.system_version} · {item.model_version || 'model not recorded'}</span>
                                </button>
                            ))}
                        </div>
                        {selectedCase && (
                            <div style={{ minWidth: 0 }}>
                                <JsonPanel title="Input / evidence context" value={selectedCase.input} />
                                <JsonPanel title="System output (not ground truth)" value={selectedCase.prediction} />
                                <JsonPanel title="Source references" value={selectedCase.source_refs} />
                                {selectedCase.annotation && <JsonPanel title="Independent annotation" value={selectedCase.annotation} />}
                                {selectedCase.review_history?.length > 0 && <JsonPanel title="Append-only review history" value={selectedCase.review_history} />}
                                <label style={labelStyle}>
                                    {selectedCase.status === 'PENDING' ? 'Independent label (JSON)' : 'Adjudicated label (JSON)'}
                                    <textarea
                                        value={labelDraft}
                                        onChange={event => setLabelDraft(event.target.value)}
                                        spellCheck={false}
                                        style={textareaStyle}
                                    />
                                </label>
                                <label style={labelStyle}>
                                    Reviewer note
                                    <textarea value={note} onChange={event => setNote(event.target.value)} style={{ ...textareaStyle, minHeight: 65 }} />
                                </label>
                                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                                    {selectedCase.status === 'PENDING' ? (
                                        <>
                                            <button disabled={busy} onClick={() => submitReview('annotate', 'LABEL')} style={buttonStyle}>Submit annotation</button>
                                            <button disabled={busy} onClick={() => submitReview('annotate', 'UNCERTAIN')} style={secondaryButtonStyle}>Mark uncertain</button>
                                        </>
                                    ) : (
                                        <>
                                            <button disabled={busy} onClick={() => submitReview('adjudicate', 'ADJUDICATED')} style={buttonStyle}>Adjudicate label</button>
                                            <button disabled={busy} onClick={() => submitReview('adjudicate', 'UNCERTAIN')} style={secondaryButtonStyle}>Keep uncertain</button>
                                        </>
                                    )}
                                </div>
                                <div style={{ color: '#64748b', fontSize: 11, marginTop: 8 }}>
                                    Label format for {selectedCase.task}: <code>{JSON.stringify(LABEL_TEMPLATES[selectedCase.task])}</code>
                                </div>
                            </div>
                        )}
                    </div>
                )}
            </section>
        </main>
    );
}

function JsonPanel({ title, value }) {
    return (
        <details style={{ marginBottom: 10 }}>
            <summary style={{ cursor: 'pointer', color: '#93c5fd', fontSize: 12 }}>{title}</summary>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 240, overflow: 'auto', background: '#080f1d', padding: 10, borderRadius: 6, color: '#cbd5e1', fontSize: 11 }}>
                {JSON.stringify(value, null, 2)}
            </pre>
        </details>
    );
}

const buttonStyle = {
    display: 'inline-flex', alignItems: 'center', gap: 7, border: 0, borderRadius: 6,
    padding: '9px 12px', color: 'white', background: '#2563eb', cursor: 'pointer', fontSize: 12,
};
const secondaryButtonStyle = { ...buttonStyle, background: '#334155' };
const queueButtonStyle = {
    textAlign: 'left', color: '#e2e8f0', border: '1px solid #263449', borderRadius: 7,
    padding: 10, cursor: 'pointer', fontSize: 11,
};
const textareaStyle = {
    display: 'block', boxSizing: 'border-box', width: '100%', minHeight: 125, marginTop: 5,
    padding: 9, borderRadius: 6, border: '1px solid #334155', background: '#080f1d',
    color: '#e2e8f0', fontFamily: 'monospace', fontSize: 11,
};
const labelStyle = { display: 'block', color: '#cbd5e1', fontSize: 12, marginTop: 12 };
const alertStyle = { ...panelStyle, marginBottom: 12, color: '#fecaca', borderColor: '#7f1d1d' };
const successStyle = { ...panelStyle, marginBottom: 12, color: '#bbf7d0', borderColor: '#166534' };
