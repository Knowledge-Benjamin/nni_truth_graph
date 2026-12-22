import React, { useEffect, useRef, useState } from 'react';
import {
    Activity, AlertTriangle, BookOpen, ChevronRight, Crosshair,
    Download, FileText, FolderSearch, Link2, List, LoaderCircle,
    Network, Pause, Play, Plus, ShieldCheck, Target, Trash2, Upload, X,
} from 'lucide-react';
import { api } from '../api';
import ArticleRenderer from '../components/ArticleRenderer';
import CytoscapeComponent from 'react-cytoscapejs';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';

cytoscape.use(fcose);

// ── Cytoscape styles ────────────────────────────────────────────────────────
const CY_STYLE = [
    {
        selector: 'node[type="Entity"]',
        style: {
            width: 60, height: 60, shape: 'ellipse',
            'background-color': '#2867c7', 'border-width': 2,
            'border-color': '#93c5fd', label: 'data(label)',
            color: '#ffffff', 'font-size': 11, 'font-weight': 600,
            'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 50,
        },
    },
    {
        selector: 'node[type="Claim"]',
        style: {
            width: 110, height: 28, shape: 'round-rectangle',
            'background-color': '#25815a', label: 'data(label)',
            color: '#ffffff', 'font-size': 9, 'font-weight': 600,
            'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 100,
        },
    },
    {
        selector: 'node[type="Evidence"]',
        style: {
            width: 18, height: 18, shape: 'diamond',
            'background-color': '#7653a6',
        },
    },
    {
        selector: 'edge',
        style: {
            width: 1.5, 'line-color': '#c9cdd5',
            'target-arrow-color': '#c9cdd5',
            'target-arrow-shape': 'triangle', 'curve-style': 'bezier',
        },
    },
    {
        selector: 'node:selected',
        style: { 'border-width': 3, 'border-color': '#1d1d1f' },
    },
];

function buildGraphElements(data) {
    const elements = [];
    for (const node of data?.nodes || []) elements.push({ data: node });
    for (const edge of data?.edges || []) elements.push({ data: edge });
    return elements;
}

function getStatusClass(status) {
    switch (status) {
        case 'ACTIVE': return 'active';
        case 'PAUSED': return 'paused';
        case 'COMPLETED': return 'completed';
        case 'FAILED': return 'failed';
        default: return 'pending';
    }
}

function getGoalLabel(goalType) {
    return {
        PROFILING: 'Subject research',
        EXHAUSTIVE_COLLECTION: 'Category mapping',
        INFRASTRUCTURE: 'Infrastructure mapping',
        FINANCIAL: 'Financial flows',
    }[goalType] || goalType;
}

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

export default function Investigations({
    canWrite = false,
    canManageSharedSources = false,
}) {
    const [investigations, setInvestigations] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [showNewModal, setShowNewModal] = useState(false);

    const [selectedInvId, setSelectedInvId] = useState(() => {
        const stored = window.localStorage.getItem('selectedInvestigationId');
        return stored ? Number(stored) : null;
    });
    const [selectedInvestigation, setSelectedInvestigation] = useState(null);
    const [selectedInvestigationLoading, setSelectedInvestigationLoading] = useState(false);
    const [leads, setLeads] = useState([]);
    const [leadsLoading, setLeadsLoading] = useState(false);

    // Tabs
    const [activeTab, setActiveTab] = useState('overview');
    const [graphElements, setGraphElements] = useState([]);
    const [graphLoading, setGraphLoading] = useState(false);
    const [graphQuery, setGraphQuery] = useState('');
    const [graphError, setGraphError] = useState('');
    const [showDownloadOptions, setShowDownloadOptions] = useState(false);
    const cyRef = useRef(null);
    const selectedInvIdRef = useRef(selectedInvId);
    selectedInvIdRef.current = selectedInvId;

    const [evidenceLedger, setEvidenceLedger] = useState({ searches: [], predictions: [] });
    const [evidenceSources, setEvidenceSources] = useState([]);
    const [ingestQueue, setIngestQueue] = useState({ articles: { items: [] }, pending_scrape: [] });
    const [evidenceError, setEvidenceError] = useState('');
    const [evidenceLoading, setEvidenceLoading] = useState(false);
    const [sourceDrafts, setSourceDrafts] = useState({});
    const [verificationDrafts, setVerificationDrafts] = useState({});

    // New investigation form
    const [target, setTarget] = useState('');
    const [objective, setObjective] = useState('');
    const [goalType, setGoalType] = useState('PROFILING');
    const [targetTypeHint, setTargetTypeHint] = useState('');
    const [maxLeads, setMaxLeads] = useState(100);

    // Evidence modal
    const [showEvidenceModal, setShowEvidenceModal] = useState(false);
    const [evidenceType, setEvidenceType] = useState('url');
    const [evidenceUrl, setEvidenceUrl] = useState('');
    const [evidenceTitle, setEvidenceTitle] = useState('');
    const [evidenceText, setEvidenceText] = useState('');
    const [evidenceFiles, setEvidenceFiles] = useState([]);
    const [intakeSubmitting, setIntakeSubmitting] = useState(false);
    const [intakeError, setIntakeError] = useState('');
    const [intakeSuccess, setIntakeSuccess] = useState('');
    const [createError, setCreateError] = useState('');
    const [creating, setCreating] = useState(false);

    // ── Helpers ────────────────────────────────────────────────────────────────
    const selectInvestigation = investigation => {
        const id = Number(investigation.id);
        window.localStorage.setItem('selectedInvestigationId', String(id));
        if (investigation.target)
            window.localStorage.setItem('selectedInvestigationLabel', investigation.target);
        window.dispatchEvent(
            new CustomEvent('truth:investigation-changed', {
                detail: { id, target: investigation.target || '' },
            })
        );
        setSelectedInvestigation(investigation);
        setSelectedInvId(id);
    };

    const fetchInvestigations = async () => {
        try {
            const data = await api.listInvestigations();
            setInvestigations(data);
            const activeId = selectedInvIdRef.current;
            if (activeId) {
                const current = data.find(inv => Number(inv.id) === Number(activeId));
                if (current) {
                    setSelectedInvestigation(current);
                } else {
                    window.localStorage.removeItem('selectedInvestigationId');
                    setSelectedInvId(null);
                    setSelectedInvestigation(null);
                }
            } else {
                const storedId = window.localStorage.getItem('selectedInvestigationId');
                const stored = data.find(inv => String(inv.id) === storedId);
                if (stored) setSelectedInvId(Number(stored.id));
            }
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    };

    const fetchInvestigation = async id => {
        if (!id) return;
        setSelectedInvestigationLoading(true);
        try {
            const data = await api.getInvestigation(id);
            setSelectedInvestigation(data);
        } catch (err) {
            console.error(err);
        } finally {
            setSelectedInvestigationLoading(false);
        }
    };

    const fetchLeads = async id => {
        setLeadsLoading(true);
        try {
            const data = await api.getInvestigationLeads(id);
            setLeads(data);
        } catch (err) {
            console.error(err);
        } finally {
            setLeadsLoading(false);
        }
    };

    const fetchEvidence = async id => {
        setEvidenceLoading(true);
        setEvidenceError('');
        try {
            const [ledger, sources, queue] = await Promise.all([
                api.getInvestigationEvidenceLedger(id),
                api.getInvestigationSources(id),
                api.getIngestQueue(id),
            ]);
            setEvidenceLedger(ledger);
            setEvidenceSources(sources);
            setIngestQueue(queue);
        } catch (err) {
            setEvidenceError(err.message || 'Unable to load evidence ledger');
        } finally {
            setEvidenceLoading(false);
        }
    };

    const fetchGraph = async targetEntity => {
        if (!targetEntity) return;
        setGraphLoading(true);
        setGraphError('');
        try {
            let data;
            try {
                data = await api.getNeighborhood(targetEntity, true, 60, 'internal', selectedInvId);
            } catch {
                const searchRes = await api.search(targetEntity, 'entity');
                const resolved = searchRes?.entities?.[0]?.name || targetEntity;
                data = await api.getNeighborhood(resolved, true, 60, 'internal', selectedInvId);
            }
            setGraphElements(buildGraphElements(data));
        } catch (err) {
            setGraphError(err.message || 'Unable to load graph');
        } finally {
            setGraphLoading(false);
        }
    };

    // ── Effects ────────────────────────────────────────────────────────────────
    useEffect(() => {
        fetchInvestigations();
        const timer = setInterval(fetchInvestigations, 6000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        if (selectedInvId) {
            window.localStorage.setItem('selectedInvestigationId', String(selectedInvId));
            fetchLeads(selectedInvId);
            fetchInvestigation(selectedInvId);
            setActiveTab('overview');
        } else {
            window.localStorage.removeItem('selectedInvestigationId');
            window.localStorage.removeItem('selectedInvestigationLabel');
            window.dispatchEvent(
                new CustomEvent('truth:investigation-changed', {
                    detail: { id: null, target: '' },
                })
            );
            setLeads([]);
            setSelectedInvestigation(null);
        }
    }, [selectedInvId]);

    useEffect(() => {
        const tgt = selectedInvestigation?.target || '';
        if (tgt) window.localStorage.setItem('selectedInvestigationLabel', tgt);
        else if (!selectedInvId) window.localStorage.removeItem('selectedInvestigationLabel');
        window.dispatchEvent(
            new CustomEvent('truth:investigation-changed', {
                detail: { id: selectedInvId, target: tgt },
            })
        );
    }, [selectedInvestigation?.target, selectedInvId]);

    useEffect(() => {
        if (activeTab === 'graph' && selectedInvestigation?.target) {
            setGraphQuery(selectedInvestigation.target);
            fetchGraph(selectedInvestigation.target);
        }
    }, [activeTab, selectedInvestigation?.target]);

    useEffect(() => {
        if (activeTab === 'evidence' && selectedInvId) {
            fetchEvidence(selectedInvId);
        }
    }, [activeTab, selectedInvId]);

    // ── Actions ────────────────────────────────────────────────────────────────
    const saveSourceClassification = async source => {
        const draft = sourceDrafts[source.id] || {};
        try {
            const updated = await api.classifyInvestigationSource(source.id, {
                source_type: draft.source_type ?? source.source_type,
                anchor_type: draft.anchor_type ?? source.anchor_type,
                source_origin_key: draft.source_origin_key ?? source.source_origin_key ?? null,
            });
            setEvidenceSources(current =>
                current.map(item => (item.id === updated.id ? updated : item))
            );
            setEvidenceError('');
        } catch (err) {
            setEvidenceError(err.message || 'Unable to save source classification');
        }
    };

    const verifyPrediction = async prediction => {
        const draft = verificationDrafts[prediction.id] || {};
        try {
            await api.verifyInvestigationPrediction(selectedInvId, prediction.id, {
                verification_search_id: draft.verification_search_id,
                status: draft.status || 'INCONCLUSIVE',
                outcome_notes: draft.outcome_notes || '',
            });
            await fetchEvidence(selectedInvId);
        } catch (err) {
            setEvidenceError(err.message || 'Unable to verify prediction');
        }
    };

    const handleAddEvidence = async event => {
        event.preventDefault();
        if (!selectedInvId) return;
        setIntakeSubmitting(true);
        setIntakeError('');
        setIntakeSuccess('');
        try {
            if (evidenceType === 'url') {
                await api.ingestUrl(selectedInvId, evidenceUrl.trim(), evidenceTitle.trim());
                setIntakeSuccess('Source added to this investigation.');
            } else if (evidenceType === 'note') {
                await api.ingestText(
                    selectedInvId,
                    evidenceTitle.trim(),
                    evidenceText.trim(),
                    'Investigator note'
                );
                setIntakeSuccess('Note added to this investigation.');
            } else {
                const result = await api.ingestDocuments(selectedInvId, evidenceFiles);
                const failed = result.results?.filter(item => item.status === 'error') || [];
                setIntakeSuccess(failed.length ? result.summary : 'Files added to this investigation.');
            }
            setShowEvidenceModal(false);
            setEvidenceUrl('');
            setEvidenceTitle('');
            setEvidenceText('');
            setEvidenceFiles([]);
            setActiveTab('evidence');
            await fetchEvidence(selectedInvId);
        } catch (err) {
            setIntakeError(err.message || 'Evidence could not be added.');
        } finally {
            setIntakeSubmitting(false);
        }
    };

    const handleStart = async event => {
        event.preventDefault();
        setCreating(true);
        setCreateError('');
        try {
            const created = await api.startInvestigation(target, {
                objective,
                goal_type: goalType,
                target_type_hint: targetTypeHint || null,
                max_leads: parseInt(maxLeads, 10),
            });
            setShowNewModal(false);
            setTarget('');
            setObjective('');
            setTargetTypeHint('');
            selectInvestigation(created);
            await fetchInvestigations();
        } catch (err) {
            setCreateError(err.message || 'Investigation could not be created.');
        } finally {
            setCreating(false);
        }
    };

    const handlePauseResume = async inv => {
        try {
            if (inv.status === 'ACTIVE') await api.pauseInvestigation(inv.id);
            else if (inv.status === 'PAUSED') await api.resumeInvestigation(inv.id);
            await fetchInvestigations();
            if (selectedInvId === Number(inv.id)) await fetchInvestigation(inv.id);
        } catch (err) {
            console.error(err);
        }
    };

    const handleDelete = async id => {
        if (!confirm('Delete this investigation? This cannot be undone.')) return;
        try {
            await api.deleteInvestigation(id);
            if (Number(selectedInvId) === Number(id)) {
                setSelectedInvId(null);
                setSelectedInvestigation(null);
            }
            fetchInvestigations();
        } catch (err) {
            console.error(err);
        }
    };

    const downloadSummary = () => {
        const summary = selectedInvestigation?.report?.ch0_executive_summary?.content;
        if (!summary) return;
        const blob = new Blob([summary], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `investigation-${selectedInvestigation.id}-summary.txt`;
        anchor.click();
        URL.revokeObjectURL(url);
    };

    const escapeHtml = value =>
        String(value ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    const safeHttpUrl = value => {
        try {
            const url = new URL(value);
            return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
        } catch { return ''; }
    };

    const renderPrintInline = (value, includeRefs, refIds) =>
        escapeHtml(value)
            .replace(/\[\[(.*?)\]\]/g, '$1')
            .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
            .replace(/\[(?:REF|ref):([a-zA-Z0-9\-_]+)\]/g, (_m, id) => {
                const eid = escapeHtml(id);
                return includeRefs && refIds.has(String(id))
                    ? `<a class="citation" href="#ref-${encodeURIComponent(id)}">[${eid}]</a>`
                    : `<sup class="citation">[${eid}]</sup>`;
            });

    const renderReportHtml = (report, includeRefs = false) => {
        if (!report || typeof report !== 'object') return '';
        const chapters = Object.entries(report)
            .filter(([k]) => !k.startsWith('_'))
            .sort(([, a], [, b]) => (a?.order ?? 999) - (b?.order ?? 999));
        const refs = Array.isArray(report._references) ? report._references : [];
        const refIds = new Set(refs.map(r => String(r?.claim_id || r?.uuid || r?.id || '')));

        const docSections = chapters.map(([key, chapter]) => {
            const content = chapter?.content || chapter?.text || chapter?.body || '';
            const title = chapter?.title || key;
            let listType = null;
            let listItems = [];
            const blocks = [];
            const flushList = () => {
                if (!listType || !listItems.length) return;
                blocks.push(`<${listType}>${listItems.join('')}</${listType}>`);
                listType = null; listItems = [];
            };
            (content || '').split(/\r?\n/).forEach(rawLine => {
                const line = rawLine.trim();
                if (!line) { flushList(); return; }
                const hMatch = /^(#{2,3})\s+(.+)$/.exec(line);
                if (hMatch) {
                    flushList();
                    const tag = hMatch[1].length === 2 ? 'h3' : 'h4';
                    blocks.push(`<${tag}>${renderPrintInline(hMatch[2], includeRefs, refIds)}</${tag}>`);
                    return;
                }
                const uMatch = /^[-*]\s+(.+)$/.exec(line);
                const oMatch = /^\d+[.)]\s+(.+)$/.exec(line);
                if (uMatch || oMatch) {
                    const next = oMatch ? 'ol' : 'ul';
                    if (listType && listType !== next) flushList();
                    listType = next;
                    listItems.push(`<li>${renderPrintInline((oMatch || uMatch)[1], includeRefs, refIds)}</li>`);
                    return;
                }
                flushList();
                blocks.push(`<p>${renderPrintInline(line, includeRefs, refIds)}</p>`);
            });
            flushList();
            return `<section class="chapter"><h2>${escapeHtml(title)}</h2>${blocks.join('')}</section>`;
        }).join('');

        const refsHtml = includeRefs && refs.length
            ? `<section class="references"><h2>References</h2><ol>${refs.map((ref, idx) => {
                const cid = ref?.claim_id || ref?.uuid || ref?.id || idx + 1;
                const domId = encodeURIComponent(String(cid));
                const url = safeHttpUrl(ref?.source_url || ref?.original_url);
                return `<li id="ref-${escapeHtml(domId)}"><strong>[${escapeHtml(cid)}] ${escapeHtml(ref.source_name || 'Source')}</strong>${ref.publish_date ? ` · ${escapeHtml(String(ref.publish_date).split('T')[0])}` : ''}<br/>${escapeHtml(ref.article_title || '')}${url ? `<br/><a href="${escapeHtml(url)}">${escapeHtml(url)}</a>` : ''}</li>`;
            }).join('')}</ol></section>`
            : '';

        return `<h1>Investigation Dossier</h1><div class="meta">ID: #${escapeHtml(selectedInvestigation?.id || 'unknown')}<br/>Target: ${escapeHtml(selectedInvestigation?.target || '')}</div>${docSections}${refsHtml}`;
    };

    const performDownload = (includeRefs = false) => {
        const html = renderReportHtml(selectedInvestigation?.report, includeRefs);
        if (!html) return;
        const doc = window.open('', '_blank', 'width=800,height=1000');
        if (!doc) return;
        doc.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"/><title>Investigation Report</title><style>body{max-width:46rem;font:11pt/1.6 Georgia,serif;color:#111;margin:32px auto;}h1,h2,h3,h4{font-family:Arial,sans-serif;}p{margin:0 0 10pt;}.meta{color:#334;margin-bottom:18pt;}.chapter{margin-bottom:20pt;}.chapter h2{border-bottom:1px solid #ccc;padding-bottom:4pt;}ol,ul{padding-left:22px;}li{margin-bottom:4pt;}.references li{break-inside:avoid;}@media print{body{max-width:none;margin:18mm;}}</style></head><body>${html}</body></html>`);
        doc.document.close();
        doc.focus();
        setTimeout(() => doc.print(), 250);
    };

    // ── Completed report ───────────────────────────────────────────────────────
    const renderCompletedReport = () => {
        if (selectedInvestigation?.status !== 'COMPLETED') return null;
        const report = selectedInvestigation?.report || {};
        const findings = selectedInvestigation?.findings || {};
        const summary = report?.ch0_executive_summary?.content;
        const reportFile = findings?.report_file;
        const reportLink = reportFile
            ? `/api/investigations/${selectedInvestigation.id}/report/file`
            : null;

        return (
            <div className="completed-report-panel">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                    <div>
                        <h3 className="completed-report-panel" style={{ fontSize: 15, fontWeight: 650, color: '#25282d' }}>
                            Final investigation report
                        </h3>
                        <p className="report-desc">
                            Sealed report and findings for this completed investigation.
                        </p>
                    </div>
                    <div className="report-actions-row">
                        {reportLink && (
                            <a
                                href={reportLink}
                                target="_blank"
                                rel="noreferrer"
                                className="btn btn-primary"
                            >
                                <Download size={13} /> Download report
                            </a>
                        )}
                        {summary && (
                            <button type="button" className="btn btn-secondary" onClick={downloadSummary}>
                                <Download size={13} /> Export summary
                            </button>
                        )}
                        {!reportLink && !summary && (
                            <span style={{ fontSize: 11, color: '#858992', padding: '8px 12px', background: '#f1f2f4', borderRadius: 7 }}>
                                No downloadable report
                            </span>
                        )}
                    </div>
                </div>
                {summary ? (
                    <div className="report-summary-box">{summary}</div>
                ) : (
                    <div className="report-summary-box" style={{ color: '#858992' }}>
                        Executive summary not available for this investigation.
                    </div>
                )}
                <div className="report-findings-grid">
                    {[
                        ['Goal achieved', findings?.goal_achieved ?? 'N/A'],
                        ['Termination reason', findings?.termination_reason ?? 'N/A'],
                        ['Last harvest summary', findings?.last_harvest_summary ?? 'N/A'],
                        ['Completed at', findings?.completed_at ?? 'N/A'],
                    ].map(([label, value]) => (
                        <div key={label} className="report-finding-chip">
                            <div className="chip-label">{label}</div>
                            <div className="chip-value">{String(value)}</div>
                        </div>
                    ))}
                </div>
            </div>
        );
    };

    // ── Tabs ───────────────────────────────────────────────────────────────────
    const TABS = [
        { id: 'overview', label: 'Overview & Leads', icon: List },
        { id: 'report', label: 'Live Report', icon: BookOpen },
        { id: 'evidence', label: 'Evidence Ledger', icon: FileText },
        { id: 'graph', label: 'Network Graph', icon: Network },
    ];

    // ── Render ─────────────────────────────────────────────────────────────────
    return (
        <div className="investigation-workspace">
            {/* ── LEFT: Case list ─────────────────────────────────────────── */}
            <div className="case-list-panel">
                <div className="case-list-header">
                    <h2>
                        <FolderSearch size={20} />
                        Investigations
                    </h2>
                    {canWrite && (
                        <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() => setShowNewModal(true)}
                        >
                            <Plus size={14} /> New case
                        </button>
                    )}
                </div>

                <p className="workspace-caption">
                    Project members can access these cases. Set a subject and
                    question, collect sources, triage leads, and review evidence.
                </p>

                {error && (
                    <div className="notice notice-error" role="alert">
                        {error}
                    </div>
                )}

                <div className="case-list">
                    {loading ? (
                        <div className="empty-panel compact">
                            <LoaderCircle size={20} className="spin" />
                            <p>Loading investigations…</p>
                        </div>
                    ) : investigations.length === 0 ? (
                        <div className="empty-panel">
                            <Crosshair size={28} />
                            <h3>No investigations yet</h3>
                            <p>
                                Investigate an organization, its connected
                                people, and related events. Add source material,
                                follow leads, review conflicting claims, and
                                draft a referenced case report.
                            </p>
                        </div>
                    ) : (
                        investigations.map(inv => (
                            <div
                                key={inv.id}
                                role="button"
                                tabIndex={0}
                                className={`case-card ${Number(selectedInvId) === Number(inv.id) ? 'selected' : ''}`}
                                onClick={() => selectInvestigation(inv)}
                                onKeyDown={e => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        selectInvestigation(inv);
                                    }
                                }}
                            >
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                        <div className="case-card-title">{inv.target}</div>
                                        <div className="case-card-meta">
                                            <Target size={11} />
                                            <span style={{ fontSize: 11, color: '#858992' }}>
                                                {getGoalLabel(inv.goal_type)}
                                            </span>
                                            {inv.created_at && (
                                                <>
                                                    <span style={{ color: '#c9cdd5' }}>·</span>
                                                    <RelativeTime value={inv.created_at} />
                                                </>
                                            )}
                                        </div>
                                    </div>
                                    <span className={`case-status-badge ${getStatusClass(inv.status)}`}>
                                        {inv.status}
                                    </span>
                                </div>

                                {inv.last_summary && (
                                    <div className="case-card-summary">{inv.last_summary}</div>
                                )}

                                <div className="case-card-stats">
                                    <div className="case-card-stat">
                                        <List size={12} style={{ color: '#858992' }} />
                                        <span>{inv.leads_explored}/{inv.max_leads} leads</span>
                                    </div>
                                    <div className="case-card-stat">
                                        <Activity size={12} style={{ color: '#858992' }} />
                                        <span>{inv.pending_leads} pending</span>
                                    </div>
                                </div>

                                {canWrite && (
                                    <div className="case-card-actions">
                                        {(inv.status === 'ACTIVE' || inv.status === 'PAUSED') && (
                                            <button
                                                type="button"
                                                className="btn btn-secondary"
                                                onClick={e => {
                                                    e.stopPropagation();
                                                    handlePauseResume(inv);
                                                }}
                                                style={{ fontSize: 11, minHeight: 30, padding: '5px 10px' }}
                                            >
                                                {inv.status === 'ACTIVE' ? (
                                                    <><Pause size={12} /> Pause</>
                                                ) : (
                                                    <><Play size={12} /> Resume</>
                                                )}
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            className="btn btn-danger"
                                            onClick={e => {
                                                e.stopPropagation();
                                                handleDelete(inv.id);
                                            }}
                                            style={{ fontSize: 11, minHeight: 30, padding: '5px 10px' }}
                                        >
                                            <Trash2 size={12} />
                                        </button>
                                    </div>
                                )}
                            </div>
                        ))
                    )}
                </div>
            </div>

            {/* ── RIGHT: Case detail ───────────────────────────────────────── */}
            <div className="case-detail-panel">
                {selectedInvId ? (
                    <>
                        {/* Detail heading */}
                        <div className="case-detail-heading">
                            <div>
                                <h3>Case workspace</h3>
                                <p>
                                    Evidence, leads, reports, and graph stay
                                    with this investigation.
                                </p>
                            </div>
                            {canWrite && (
                                <button
                                    type="button"
                                    className="btn btn-primary"
                                    onClick={() => {
                                        setIntakeError('');
                                        setShowEvidenceModal(true);
                                    }}
                                >
                                    <Plus size={14} /> Add evidence
                                </button>
                            )}
                        </div>

                        {/* Investigation summary card */}
                        {selectedInvestigation && (
                            <div style={{ padding: '14px 20px', borderBottom: '1px solid #eceef1', background: '#fff' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap' }}>
                                            <h2 className="case-detail-title">
                                                {selectedInvestigation.target}
                                            </h2>
                                            <span className={`case-status-badge ${getStatusClass(selectedInvestigation.status)}`}>
                                                {selectedInvestigation.status}
                                            </span>
                                        </div>
                                        {selectedInvestigation.objective && (
                                            <p className="case-objective">
                                                {selectedInvestigation.objective}
                                            </p>
                                        )}
                                        <p className="case-detail-meta">
                                            {getGoalLabel(selectedInvestigation.goal_type)}
                                            {selectedInvestigation.findings?.target_type && (
                                                <span style={{ marginLeft: 8 }}>
                                                    · {selectedInvestigation.findings.target_type.replace('ORGANISATION', 'Organization').replace('QUESTION', 'Unspecified')}
                                                </span>
                                            )}
                                        </p>
                                    </div>
                                    <div className="case-stats-row">
                                        {[
                                            ['Explored', selectedInvestigation.leads_explored ?? 0],
                                            ['Pending', selectedInvestigation.pending_leads ?? 0],
                                            ['Active', selectedInvestigation.active_leads ?? 0],
                                        ].map(([label, val]) => (
                                            <div key={label} className="case-stat-chip">
                                                <div className="value">{val}</div>
                                                <div className="label">{label}</div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                                {selectedInvestigation.last_summary && (
                                    <div className="case-insight">
                                        <strong>Latest insight:</strong>{' '}
                                        {selectedInvestigation.last_summary}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Completed report section (above tabs) */}
                        {selectedInvestigation?.status === 'COMPLETED' && (
                            <div style={{ padding: '0 20px' }}>
                                {renderCompletedReport()}
                            </div>
                        )}

                        {/* Tab bar */}
                        <div className="case-tabs">
                            {TABS.map(({ id, label, icon: Icon }) => (
                                <button
                                    key={id}
                                    type="button"
                                    className={`case-tab ${activeTab === id ? 'active' : ''}`}
                                    onClick={() => setActiveTab(id)}
                                >
                                    <Icon size={14} />
                                    {label}
                                </button>
                            ))}
                        </div>

                        {/* Tab content */}
                        <div className="case-tab-content">
                            {/* ── Overview & Leads ────────────────────────── */}
                            {activeTab === 'overview' && (
                                <>
                                    {leadsLoading ? (
                                        <div className="empty-panel compact">
                                            <LoaderCircle size={16} className="spin" />
                                            <p>Loading leads…</p>
                                        </div>
                                    ) : leads.length === 0 ? (
                                        <div className="empty-panel">
                                            <Target size={24} />
                                            <p>No leads generated yet.</p>
                                        </div>
                                    ) : (
                                        <table className="leads-table">
                                            <thead>
                                                <tr>
                                                    <th>Entity</th>
                                                    <th>Type</th>
                                                    <th>Status</th>
                                                    <th>Priority</th>
                                                </tr>
                                            </thead>
                                            <tbody>
                                                {leads.map(lead => (
                                                    <tr key={lead.id}>
                                                        <td style={{ fontWeight: 540, color: '#30343a' }}>
                                                            {lead.entity_name}
                                                        </td>
                                                        <td style={{ color: '#858992' }}>
                                                            {lead.lead_type}
                                                        </td>
                                                        <td>
                                                            <span className={`lead-status-badge ${(lead.status || '').toLowerCase()}`}>
                                                                {lead.status}
                                                            </span>
                                                        </td>
                                                        <td style={{ color: '#737882' }}>
                                                            {lead.priority}
                                                        </td>
                                                    </tr>
                                                ))}
                                            </tbody>
                                        </table>
                                    )}
                                </>
                            )}

                            {/* ── Report ──────────────────────────────────── */}
                            {activeTab === 'report' && (
                                <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: '#fff', border: '1px solid #e7e8eb', borderRadius: 10, overflow: 'hidden' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '14px 18px', borderBottom: '1px solid #eceef1' }}>
                                        <div>
                                            <div style={{ fontSize: 14, fontWeight: 630, color: '#25282d' }}>
                                                Investigation Report
                                            </div>
                                            <div style={{ fontSize: 11, color: '#858992', marginTop: 2 }}>
                                                Structured investigation report with source references
                                            </div>
                                        </div>
                                        <div style={{ display: 'flex', gap: 8 }}>
                                            <button
                                                type="button"
                                                className="btn btn-primary"
                                                onClick={() => setShowDownloadOptions(true)}
                                            >
                                                <Download size={13} /> Download
                                            </button>
                                            {selectedInvestigation?.report?.ch0_executive_summary?.content && (
                                                <button
                                                    type="button"
                                                    className="btn btn-secondary"
                                                    onClick={downloadSummary}
                                                >
                                                    <Download size={13} /> Summary
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                    <div style={{ flex: 1, overflowY: 'auto', padding: '18px 22px 32px' }}>
                                        {selectedInvestigation?.report ? (
                                            <ArticleRenderer
                                                articleObj={{
                                                    article: selectedInvestigation.report,
                                                    references: selectedInvestigation.report._references || [],
                                                }}
                                            />
                                        ) : (
                                            <div className="empty-panel">
                                                <BookOpen size={24} />
                                                <p>No investigation report is available yet.</p>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* ── Evidence Ledger ──────────────────────────── */}
                            {activeTab === 'evidence' && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                                    {evidenceError && (
                                        <div className="notice notice-error" role="alert">
                                            {evidenceError}
                                        </div>
                                    )}
                                    {evidenceLoading ? (
                                        <div className="empty-panel compact">
                                            <LoaderCircle size={16} className="spin" />
                                            <p>Loading evidence ledger…</p>
                                        </div>
                                    ) : (
                                        <>
                                            {/* Case material */}
                                            <section className="case-material-section">
                                                <div className="case-section-heading">
                                                    <div>
                                                        <h3>Case material</h3>
                                                        <p>Sources and files collected for this investigation.</p>
                                                    </div>
                                                    {canWrite && (
                                                        <button
                                                            type="button"
                                                            className="btn btn-secondary"
                                                            onClick={() => setShowEvidenceModal(true)}
                                                            style={{ fontSize: 11, minHeight: 30, padding: '5px 10px' }}
                                                        >
                                                            <Plus size={13} /> Add
                                                        </button>
                                                    )}
                                                </div>
                                                {intakeSuccess && (
                                                    <div className="notice notice-success" role="status">
                                                        {intakeSuccess}
                                                    </div>
                                                )}
                                                {(() => {
                                                    const items = [
                                                        ...(ingestQueue.pending_scrape || []).map(item => ({
                                                            id: `url-${item.id}`,
                                                            title: item.metadata?.label || item.url,
                                                            url: item.url,
                                                            status: 'QUEUED',
                                                        })),
                                                        ...(ingestQueue.articles?.items || []).map(item => ({
                                                            id: `article-${item.id}`,
                                                            title: item.title || item.url,
                                                            url: item.url,
                                                            status: item.status,
                                                        })),
                                                    ];
                                                    return items.length ? (
                                                        <div className="case-material-list">
                                                            {items.map(item => (
                                                                <div key={item.id} className="case-material-row">
                                                                    <FileText size={15} />
                                                                    <div className="case-material-copy">
                                                                        <strong>{item.title}</strong>
                                                                        <span>{item.url}</span>
                                                                    </div>
                                                                    <span className="material-status">
                                                                        {String(item.status).replace(/_/g, ' ')}
                                                                    </span>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    ) : (
                                                        <div className="empty-panel compact">
                                                            <p>No source material yet. Add a URL, note, or document to begin.</p>
                                                        </div>
                                                    );
                                                })()}
                                            </section>

                                            {/* Anchor-path assessment */}
                                            <div className="evidence-assessment-box">
                                                <h3>Anchor-path assessment</h3>
                                                <div className="evidence-assessment-warning">
                                                    The support index is not a calibrated probability. Only reviewed source classifications establish typed anchors.
                                                </div>
                                                {selectedInvestigation?.findings?.evidence_assessment ? (
                                                    <div className="evidence-assessment-stats">
                                                        <span>Strength: <strong>{selectedInvestigation.findings.evidence_assessment.strength}</strong></span>
                                                        <span>Hard-anchor paths: <strong>{selectedInvestigation.findings.evidence_assessment.hard_anchor_path_count}</strong></span>
                                                        <span>Soft-anchor paths: <strong>{selectedInvestigation.findings.evidence_assessment.soft_anchor_path_count}</strong></span>
                                                        <span>Support index: <strong>{selectedInvestigation.findings.evidence_assessment.support_index}</strong></span>
                                                        <span>Truncated: <strong>{String(selectedInvestigation.findings.evidence_assessment.path_search_truncated)}</strong></span>
                                                    </div>
                                                ) : (
                                                    <p style={{ fontSize: 12, color: '#858992' }}>
                                                        No path assessment recorded yet.
                                                    </p>
                                                )}
                                            </div>

                                            {/* Source classification */}
                                            <section className="case-material-section">
                                                <div className="case-section-heading">
                                                    <div>
                                                        <h3>Source classification</h3>
                                                        <p className="source-classification-note">
                                                            {canManageSharedSources
                                                                ? 'Shared source reference data.'
                                                                : 'Managed by workspace administrators.'}
                                                        </p>
                                                    </div>
                                                </div>
                                                {evidenceSources.length === 0 ? (
                                                    <div className="empty-panel compact">
                                                        <p>No sources attached to this investigation.</p>
                                                    </div>
                                                ) : (
                                                    evidenceSources.map(source => {
                                                        const draft = sourceDrafts[source.id] || {};
                                                        return (
                                                            <div
                                                                key={source.id}
                                                                style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1fr) 110px 110px minmax(140px, 1fr) auto', gap: 7, alignItems: 'center', padding: '9px 0', borderTop: '1px solid #eff0f2' }}
                                                            >
                                                                <div>
                                                                    <div style={{ fontSize: 12, color: '#30343a', overflow: 'hidden', textOverflow: 'ellipsis' }}>{source.name}</div>
                                                                    <div style={{ fontSize: 10, color: '#858992' }}>{source.domain} · {source.classification_reviewed ? 'reviewed' : 'unreviewed'}</div>
                                                                </div>
                                                                <input
                                                                    aria-label={`Source type for ${source.name}`}
                                                                    value={draft.source_type ?? source.source_type ?? 'UNKNOWN'}
                                                                    onChange={e => setSourceDrafts(c => ({ ...c, [source.id]: { ...c[source.id], source_type: e.target.value.toUpperCase() } }))}
                                                                    disabled={!canManageSharedSources}
                                                                    style={{ padding: '6px 8px', border: '1px solid #dfe2e7', borderRadius: 6, fontSize: 11, background: canManageSharedSources ? '#fff' : '#fafbfc', color: '#30343a' }}
                                                                />
                                                                <select
                                                                    aria-label={`Anchor type for ${source.name}`}
                                                                    value={draft.anchor_type ?? source.anchor_type ?? 'NONE'}
                                                                    onChange={e => setSourceDrafts(c => ({ ...c, [source.id]: { ...c[source.id], anchor_type: e.target.value } }))}
                                                                    disabled={!canManageSharedSources}
                                                                    style={{ padding: '6px 8px', border: '1px solid #dfe2e7', borderRadius: 6, fontSize: 11, background: canManageSharedSources ? '#fff' : '#fafbfc' }}
                                                                >
                                                                    {['NONE', 'SOFT', 'REGULATOR', 'COURT', 'REGISTRY'].map(t => (
                                                                        <option key={t} value={t}>{t}</option>
                                                                    ))}
                                                                </select>
                                                                <input
                                                                    aria-label={`Shared origin key for ${source.name}`}
                                                                    value={draft.source_origin_key ?? source.source_origin_key ?? ''}
                                                                    onChange={e => setSourceDrafts(c => ({ ...c, [source.id]: { ...c[source.id], source_origin_key: e.target.value } }))}
                                                                    placeholder="Origin key (optional)"
                                                                    disabled={!canManageSharedSources}
                                                                    style={{ padding: '6px 8px', border: '1px solid #dfe2e7', borderRadius: 6, fontSize: 11, background: canManageSharedSources ? '#fff' : '#fafbfc', color: '#30343a' }}
                                                                />
                                                                {canManageSharedSources && (
                                                                    <button
                                                                        type="button"
                                                                        className="btn btn-secondary"
                                                                        onClick={() => saveSourceClassification(source)}
                                                                        style={{ fontSize: 11, minHeight: 30, padding: '5px 9px' }}
                                                                    >
                                                                        Save
                                                                    </button>
                                                                )}
                                                            </div>
                                                        );
                                                    })
                                                )}
                                            </section>

                                            {/* Pre-registered predictions */}
                                            <section className="case-material-section">
                                                <h3 style={{ fontSize: 13, fontWeight: 620, color: '#30343a', marginBottom: 10 }}>
                                                    Pre-registered predictions
                                                </h3>
                                                {evidenceLedger.predictions?.length ? (
                                                    evidenceLedger.predictions.map(prediction => {
                                                        const draft = verificationDrafts[prediction.id] || {};
                                                        const laterSearches = (evidenceLedger.searches || []).filter(
                                                            s => s.status === 'COMPLETED' &&
                                                                new Date(s.started_at) > new Date(prediction.registered_at)
                                                        );
                                                        return (
                                                            <div key={prediction.id} style={{ padding: '10px 0', borderTop: '1px solid #eff0f2' }}>
                                                                <div style={{ fontWeight: 580, fontSize: 13, color: '#30343a' }}>{prediction.prediction}</div>
                                                                <div style={{ fontSize: 11, color: '#858992', margin: '4px 0 8px' }}>
                                                                    Plan: {prediction.verification_plan} · Status: {prediction.status}
                                                                </div>
                                                                {prediction.status === 'REGISTERED' && (
                                                                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(160px, 1fr) 120px minmax(160px, 1fr) auto', gap: 7 }}>
                                                                        <select
                                                                            aria-label="Later completed search"
                                                                            value={draft.verification_search_id ?? ''}
                                                                            onChange={e => setVerificationDrafts(c => ({ ...c, [prediction.id]: { ...c[prediction.id], verification_search_id: e.target.value } }))}
                                                                            style={{ padding: '6px 8px', border: '1px solid #dfe2e7', borderRadius: 6, fontSize: 11 }}
                                                                        >
                                                                            <option value="">Select later search</option>
                                                                            {laterSearches.map(s => (
                                                                                <option key={s.id} value={s.id}>{s.query}</option>
                                                                            ))}
                                                                        </select>
                                                                        <select
                                                                            aria-label="Prediction outcome"
                                                                            value={draft.status || 'INCONCLUSIVE'}
                                                                            onChange={e => setVerificationDrafts(c => ({ ...c, [prediction.id]: { ...c[prediction.id], status: e.target.value } }))}
                                                                            style={{ padding: '6px 8px', border: '1px solid #dfe2e7', borderRadius: 6, fontSize: 11 }}
                                                                        >
                                                                            {['CONFIRMED', 'REFUTED', 'INCONCLUSIVE'].map(s => (
                                                                                <option key={s} value={s}>{s}</option>
                                                                            ))}
                                                                        </select>
                                                                        <input
                                                                            aria-label="Outcome notes"
                                                                            value={draft.outcome_notes || ''}
                                                                            onChange={e => setVerificationDrafts(c => ({ ...c, [prediction.id]: { ...c[prediction.id], outcome_notes: e.target.value } }))}
                                                                            placeholder="Outcome notes"
                                                                            style={{ padding: '6px 8px', border: '1px solid #dfe2e7', borderRadius: 6, fontSize: 11 }}
                                                                        />
                                                                        <button
                                                                            type="button"
                                                                            className="btn btn-primary"
                                                                            onClick={() => verifyPrediction(prediction)}
                                                                            disabled={!draft.verification_search_id || !draft.outcome_notes?.trim()}
                                                                            style={{ fontSize: 11, minHeight: 30, padding: '5px 9px' }}
                                                                        >
                                                                            Record
                                                                        </button>
                                                                    </div>
                                                                )}
                                                                {prediction.outcome_notes && (
                                                                    <div style={{ marginTop: 7, fontSize: 12, color: '#454a52' }}>
                                                                        Outcome: {prediction.outcome_notes}
                                                                    </div>
                                                                )}
                                                            </div>
                                                        );
                                                    })
                                                ) : (
                                                    <div className="empty-panel compact">
                                                        <p>No predictions have been registered.</p>
                                                    </div>
                                                )}
                                            </section>

                                            {/* Search log */}
                                            <section className="case-material-section">
                                                <h3 style={{ fontSize: 13, fontWeight: 620, color: '#30343a', marginBottom: 10 }}>
                                                    Search log
                                                </h3>
                                                {evidenceLedger.searches?.length ? (
                                                    evidenceLedger.searches.map(search => (
                                                        <div
                                                            key={search.id}
                                                            style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 1fr) 80px 80px 90px', gap: 10, padding: '7px 0', borderTop: '1px solid #eff0f2', fontSize: 11, color: '#454a52' }}
                                                        >
                                                            <span>{search.query}</span>
                                                            <span>{search.status}</span>
                                                            <span>{search.result_count ?? '—'} results</span>
                                                            <span>{search.attached_url_count ?? '—'} attached</span>
                                                        </div>
                                                    ))
                                                ) : (
                                                    <div className="empty-panel compact">
                                                        <p>No searches have been logged.</p>
                                                    </div>
                                                )}
                                            </section>
                                        </>
                                    )}
                                </div>
                            )}

                            {/* ── Network Graph ────────────────────────────── */}
                            {activeTab === 'graph' && (
                                <div className="case-graph-container">
                                    <div className="case-graph-toolbar">
                                        <input
                                            value={graphQuery}
                                            onChange={e => setGraphQuery(e.target.value)}
                                            placeholder="Search entity or investigation target"
                                        />
                                        <button
                                            type="button"
                                            className="btn btn-primary"
                                            onClick={() => fetchGraph(graphQuery || selectedInvestigation?.target)}
                                            style={{ fontSize: 12 }}
                                        >
                                            Query graph
                                        </button>
                                    </div>
                                    <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
                                        {graphError ? (
                                            <div className="empty-panel" style={{ margin: 20 }}>
                                                <AlertTriangle size={22} style={{ color: 'var(--color-warning)' }} />
                                                <p>{graphError}</p>
                                            </div>
                                        ) : graphLoading ? (
                                            <div className="empty-panel compact" style={{ margin: 20 }}>
                                                <LoaderCircle size={18} className="spin" />
                                                <p>Loading graph…</p>
                                            </div>
                                        ) : graphElements.length === 0 ? (
                                            <div className="empty-panel" style={{ margin: 20 }}>
                                                <Network size={24} />
                                                <p>No graph data found for "{graphQuery || selectedInvestigation?.target}".</p>
                                            </div>
                                        ) : (
                                            <CytoscapeComponent
                                                elements={CytoscapeComponent.normalizeElements(graphElements)}
                                                style={{ width: '100%', height: '100%' }}
                                                stylesheet={CY_STYLE}
                                                layout={{ name: 'fcose', animate: false, nodeRepulsion: 4500 }}
                                                cy={cy => { cyRef.current = cy; }}
                                            />
                                        )}
                                    </div>
                                </div>
                            )}
                        </div>
                    </>
                ) : (
                    <div className="empty-panel" style={{ margin: 24, flex: 1 }}>
                        <Crosshair size={28} />
                        <h3>Select an investigation</h3>
                        <p>Choose a case from the list to view details, evidence, and the investigation graph.</p>
                    </div>
                )}
            </div>

            {/* ── Evidence intake modal ────────────────────────────────────── */}
            {showEvidenceModal && selectedInvId && (
                <div
                    className="modal-backdrop"
                    onMouseDown={e => {
                        if (e.target === e.currentTarget && !intakeSubmitting)
                            setShowEvidenceModal(false);
                    }}
                >
                    <section
                        className="workspace-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="evidence-modal-title"
                    >
                        <div className="modal-heading">
                            <div>
                                <span className="eyebrow">Investigation evidence</span>
                                <h2 id="evidence-modal-title">Add material</h2>
                            </div>
                            <button
                                type="button"
                                className="icon-button"
                                aria-label="Close"
                                onClick={() => setShowEvidenceModal(false)}
                                disabled={intakeSubmitting}
                            >
                                <X size={16} />
                            </button>
                        </div>

                        <div className="intake-tabs" role="tablist" aria-label="Evidence type">
                            {[
                                { id: 'url', label: 'Web source', icon: <Link2 size={13} /> },
                                { id: 'note', label: 'Analyst note', icon: <FileText size={13} /> },
                                { id: 'files', label: 'Documents', icon: <Upload size={13} /> },
                            ].map(opt => (
                                <button
                                    key={opt.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={evidenceType === opt.id}
                                    className={`intake-tab ${evidenceType === opt.id ? 'active' : ''}`}
                                    onClick={() => {
                                        setEvidenceType(opt.id);
                                        setIntakeError('');
                                    }}
                                >
                                    {opt.icon} {opt.label}
                                </button>
                            ))}
                        </div>

                        <form onSubmit={handleAddEvidence} className="workspace-form">
                            {evidenceType === 'url' && (
                                <>
                                    <label>
                                        Source URL
                                        <input
                                            type="url"
                                            required
                                            value={evidenceUrl}
                                            onChange={e => setEvidenceUrl(e.target.value)}
                                            placeholder="https://…"
                                            autoFocus
                                        />
                                    </label>
                                    <label>
                                        Label <span className="field-optional">Optional</span>
                                        <input
                                            value={evidenceTitle}
                                            onChange={e => setEvidenceTitle(e.target.value)}
                                            placeholder="Why this source matters"
                                        />
                                    </label>
                                </>
                            )}
                            {evidenceType === 'note' && (
                                <>
                                    <label>
                                        Note title
                                        <input
                                            required
                                            value={evidenceTitle}
                                            onChange={e => setEvidenceTitle(e.target.value)}
                                            placeholder="Interview notes, lead, or observation"
                                            autoFocus
                                        />
                                    </label>
                                    <label>
                                        Note
                                        <textarea
                                            required
                                            minLength={50}
                                            rows={6}
                                            value={evidenceText}
                                            onChange={e => setEvidenceText(e.target.value)}
                                            placeholder="Record the information and its context. Minimum 50 characters."
                                        />
                                    </label>
                                    <span className="field-hint">Only members of this project can access case material.</span>
                                </>
                            )}
                            {evidenceType === 'files' && (
                                <label>
                                    Documents
                                    <input
                                        type="file"
                                        accept=".pdf,.txt,.csv,.doc,.docx,.pptx,.xlsx,.odt,.odp,.ods,.md,.json"
                                        multiple
                                        required
                                        onChange={e => setEvidenceFiles(Array.from(e.target.files || []))}
                                    />
                                    <span className="field-hint">
                                        PDF, TXT, CSV, DOC, DOCX, PPTX, XLSX, ODT, ODP, ODS, Markdown, or JSON. Up to 10 files, 50 MB each.
                                    </span>
                                </label>
                            )}

                            {intakeError && (
                                <div className="notice notice-error" role="alert">
                                    {intakeError}
                                </div>
                            )}

                            <div className="modal-actions">
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={() => setShowEvidenceModal(false)}
                                    disabled={intakeSubmitting}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    className="btn btn-primary"
                                    disabled={
                                        intakeSubmitting ||
                                        (evidenceType === 'files' && evidenceFiles.length > 10)
                                    }
                                >
                                    {intakeSubmitting ? (
                                        <><LoaderCircle size={14} className="spin" /> Adding…</>
                                    ) : (
                                        <><Plus size={14} /> Add to case</>
                                    )}
                                </button>
                            </div>
                        </form>
                    </section>
                </div>
            )}

            {/* ── New investigation modal ──────────────────────────────────── */}
            {canWrite && showNewModal && (
                <div className="modal-backdrop">
                    <div
                        className="workspace-modal"
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="new-inv-title"
                    >
                        <div className="modal-heading">
                            <div>
                                <span className="eyebrow">New case</span>
                                <h2 id="new-inv-title">Define the investigation</h2>
                            </div>
                            <button
                                type="button"
                                className="icon-button"
                                aria-label="Close"
                                onClick={() => setShowNewModal(false)}
                            >
                                <X size={16} />
                            </button>
                        </div>

                        <form onSubmit={handleStart} className="workspace-form">
                            <label>
                                Case subject
                                <input
                                    type="text"
                                    value={target}
                                    onChange={e => setTarget(e.target.value)}
                                    placeholder="Organization, person, event, or identifier"
                                    required
                                    autoFocus
                                />
                            </label>

                            <label>
                                Primary subject type{' '}
                                <span className="field-optional">Optional</span>
                                <select
                                    value={targetTypeHint}
                                    onChange={e => setTargetTypeHint(e.target.value)}
                                >
                                    <option value="">Let triage suggest — analyst review required</option>
                                    <option value="ORGANISATION">Organization</option>
                                    <option value="PERSON">Person</option>
                                    <option value="EVENT">Event</option>
                                    <option value="DOMAIN">Domain</option>
                                    <option value="IP">IP address</option>
                                    <option value="EMAIL">Email address</option>
                                    <option value="WALLET">Cryptocurrency wallet</option>
                                    <option value="QUESTION">Not yet identified / other</option>
                                </select>
                            </label>

                            <label>
                                Objective
                                <textarea
                                    value={objective}
                                    onChange={e => setObjective(e.target.value)}
                                    placeholder="What do you need to establish about the subject or its connections?"
                                    rows={3}
                                    required
                                />
                            </label>

                            <label>
                                Investigation type
                                <select
                                    value={goalType}
                                    onChange={e => setGoalType(e.target.value)}
                                >
                                    <option value="PROFILING">Subject research</option>
                                    <option value="EXHAUSTIVE_COLLECTION">Map a defined category</option>
                                    <option value="INFRASTRUCTURE">Map technical infrastructure</option>
                                    <option value="FINANCIAL">Trace financial relationships</option>
                                </select>
                            </label>

                            <label>
                                Maximum leads{' '}
                                <span className="field-optional">Optional</span>
                                <input
                                    type="number"
                                    min="1"
                                    max="5000"
                                    value={maxLeads}
                                    onChange={e => setMaxLeads(e.target.value)}
                                />
                            </label>

                            <div className="case-paused-note">
                                <ShieldCheck size={14} />
                                Case access is limited to project members. New cases start paused; add sources or start lead discovery when ready.
                            </div>

                            {createError && (
                                <div className="notice notice-error" role="alert">
                                    {createError}
                                </div>
                            )}

                            <div className="modal-actions">
                                <button
                                    type="button"
                                    className="btn btn-secondary"
                                    onClick={() => setShowNewModal(false)}
                                    disabled={creating}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    className="btn btn-primary"
                                    disabled={creating}
                                >
                                    {creating ? (
                                        <><LoaderCircle size={14} className="spin" /> Creating…</>
                                    ) : (
                                        <><Plus size={14} /> Create investigation</>
                                    )}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* ── Download options modal ───────────────────────────────────── */}
            {showDownloadOptions && (
                <div className="download-options-modal">
                    <div className="download-options-card">
                        <h3>Download PDF options</h3>
                        <p>
                            Choose whether to include the final references
                            chapter in the exported PDF.
                        </p>
                        <div className="download-option-buttons">
                            <button
                                type="button"
                                className="btn btn-primary"
                                onClick={() => {
                                    setShowDownloadOptions(false);
                                    performDownload(false);
                                }}
                            >
                                Download without references
                            </button>
                            <button
                                type="button"
                                className="btn btn-secondary"
                                onClick={() => {
                                    setShowDownloadOptions(false);
                                    performDownload(true);
                                }}
                            >
                                Include references
                            </button>
                        </div>
                        <button
                            type="button"
                            onClick={() => setShowDownloadOptions(false)}
                            style={{ marginTop: 14, fontSize: 12, color: '#858992' }}
                        >
                            Cancel
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
