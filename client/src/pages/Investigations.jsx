import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
    Activity, AlertTriangle, BookOpen, CheckCircle2, ChevronRight,
    Download, FileText, FolderSearch, Link2, List, LoaderCircle,
    Network, Pause, Play, Plus, RefreshCcw, ShieldCheck,
    Target, Trash2, Upload, X, Clock, Crosshair, Search,
} from 'lucide-react';
import { api } from '../api';
import ArticleRenderer from '../components/ArticleRenderer';
import CytoscapeComponent from 'react-cytoscapejs';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { formatDistanceToNow } from 'date-fns';

cytoscape.use(fcose);

const GOAL_TYPES = [
    { value: 'PROFILING',              label: 'Profiling',              description: 'Deep footprint on a person or entity' },
    { value: 'EXHAUSTIVE_COLLECTION',  label: 'Exhaustive collection',  description: 'Find all instances of a category' },
    { value: 'INFRASTRUCTURE',         label: 'Infrastructure',         description: 'Technical / cyber investigation' },
    { value: 'FINANCIAL',              label: 'Financial',              description: 'Follow the money' },
];

const TARGET_TYPES = [
    { value: '', label: 'Auto-detect' },
    { value: 'PERSON', label: 'Person' },
    { value: 'ORGANISATION', label: 'Organisation' },
    { value: 'EMAIL', label: 'Email address' },
    { value: 'DOMAIN', label: 'Domain / IP' },
    { value: 'WALLET', label: 'Crypto wallet' },
    { value: 'EVENT', label: 'Event' },
    { value: 'QUESTION', label: 'Open question' },
];

const STATUS_CONFIG = {
    ACTIVE:    { label: 'Active',    cls: 'active' },
    PAUSED:    { label: 'Paused',    cls: 'paused' },
    COMPLETED: { label: 'Completed', cls: 'completed' },
};

const CY_STYLE = [
    { selector: 'node[type="Entity"][role="focal"]',  style: { width: 70, height: 70, shape: 'ellipse', 'background-color': '#2867c7', 'border-width': 3, 'border-color': '#93c5fd', label: 'data(label)', color: '#fff', 'font-size': 12, 'font-weight': 700, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 60 } },
    { selector: 'node[type="Entity"]',               style: { width: 48, height: 48, shape: 'ellipse', 'background-color': '#10b981', 'border-width': 2, 'border-color': '#6ee7b7', label: 'data(label)', color: '#fff', 'font-size': 11, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 44 } },
    { selector: 'node[type="Claim"]',                style: { width: 110, height: 28, shape: 'round-rectangle', 'background-color': '#1d1d1f', label: 'data(label)', color: '#fff', 'font-size': 9, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 100 } },
    { selector: 'node[type="Evidence"]',             style: { width: 16, height: 16, shape: 'diamond', 'background-color': '#8b5cf6' } },
    { selector: 'edge',                              style: { width: 1.5, 'line-color': '#c9cdd5', 'target-arrow-color': '#c9cdd5', 'target-arrow-shape': 'triangle', 'curve-style': 'bezier' } },
    { selector: 'node:selected',                     style: { 'border-width': 4, 'border-color': '#2867c7' } },
];

function buildGraphElements(data) {
    const els = [];
    for (const n of (data?.nodes || [])) els.push({ data: n });
    for (const e of (data?.edges || [])) els.push({ data: e });
    return els;
}

export default function Investigations({ canWrite = false }) {
    const [investigations, setInvestigations] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');

    const [selectedInvId, setSelectedInvId] = useState(() => {
        const s = window.localStorage.getItem('selectedInvestigationId');
        return s ? Number(s) : null;
    });
    const [selectedInv, setSelectedInv] = useState(null);
    const [selectedInvLoading, setSelectedInvLoading] = useState(false);

    const [activeTab, setActiveTab] = useState('overview');
    const [leads, setLeads] = useState([]);
    const [leadsLoading, setLeadsLoading] = useState(false);
    const [leadsPage, setLeadsPage] = useState(1);
    const [leadsTotal, setLeadsTotal] = useState(0);

    const [graphElements, setGraphElements] = useState([]);
    const [graphLoading, setGraphLoading] = useState(false);
    const [graphQuery, setGraphQuery] = useState('');

    const [evidenceLedger, setEvidenceLedger] = useState({ searches: [], predictions: [] });
    const [evidenceSources, setEvidenceSources] = useState([]);
    const [ingestQueue, setIngestQueue] = useState({ articles: { items: [] }, pending_scrape: [] });
    const [evidenceLoading, setEvidenceLoading] = useState(false);

    const [report, setReport] = useState('');

    const [showNewModal, setShowNewModal] = useState(false);
    const [showEvidenceModal, setShowEvidenceModal] = useState(false);
    const [evidenceTab, setEvidenceTab] = useState('url');
    const [evidenceUrl, setEvidenceUrl] = useState('');
    const [evidenceTitle, setEvidenceTitle] = useState('');
    const [evidenceText, setEvidenceText] = useState('');
    const [evidenceFiles, setEvidenceFiles] = useState([]);
    const [intakeSubmitting, setIntakeSubmitting] = useState(false);
    const [intakeError, setIntakeError] = useState('');
    const [intakeSuccess, setIntakeSuccess] = useState('');

    const [newTarget, setNewTarget] = useState('');
    const [newObjective, setNewObjective] = useState('');
    const [newGoalType, setNewGoalType] = useState('PROFILING');
    const [newTargetType, setNewTargetType] = useState('');
    const [newMaxLeads, setNewMaxLeads] = useState(100);
    const [newSubmitting, setNewSubmitting] = useState(false);
    const [newError, setNewError] = useState('');

    const [lifecycleLoading, setLifecycleLoading] = useState(false);
    const [deleteConfirm, setDeleteConfirm] = useState(false);

    const selectedInvIdRef = useRef(selectedInvId);
    selectedInvIdRef.current = selectedInvId;

    const loadList = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
            const data = await api.listInvestigations();
            setInvestigations(Array.isArray(data) ? data : data?.investigations ?? []);
        } catch (e) {
            setError(e.message || 'Failed to load investigations.');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => { loadList(); }, [loadList]);

    const selectInvestigation = useCallback(async (inv) => {
        const id = inv.id;
        setSelectedInvId(id);
        setActiveTab('overview');
        setLeads([]);
        setLeadsPage(1);
        setGraphElements([]);
        setReport('');
        window.localStorage.setItem('selectedInvestigationId', String(id));
        window.localStorage.setItem('selectedInvestigationLabel', inv.target || '');
        window.dispatchEvent(new CustomEvent('truth:investigation-changed', { detail: { id, target: inv.target } }));

        setSelectedInvLoading(true);
        try {
            const detail = await api.getInvestigation(id);
            setSelectedInv(detail);
        } catch (e) {
            setSelectedInv(inv);
        } finally {
            setSelectedInvLoading(false);
        }
    }, []);

    useEffect(() => {
        if (!selectedInvId || investigations.length === 0) return;
        const existing = investigations.find(i => i.id === selectedInvId);
        if (existing && !selectedInv) selectInvestigation(existing);
    }, [investigations, selectedInvId]);

    // Load tab-specific data
    useEffect(() => {
        if (!selectedInvId) return;
        if (activeTab === 'overview') {
            loadLeads(1);
        } else if (activeTab === 'report') {
            loadReport();
        } else if (activeTab === 'evidence') {
            loadEvidence();
        } else if (activeTab === 'graph') {
            loadGraph();
        } else if (activeTab === 'sources') {
            loadSources();
        }
    }, [activeTab, selectedInvId]);

    const loadLeads = async (page = 1) => {
        setLeadsLoading(true);
        try {
            const data = await api.getInvestigationLeads(selectedInvIdRef.current, page, 20);
            setLeads(data.leads || data.items || []);
            setLeadsTotal(data.total || 0);
            setLeadsPage(page);
        } catch (e) {
            console.error('Leads load failed:', e);
        } finally {
            setLeadsLoading(false);
        }
    };

    const loadReport = async () => {
        try {
            const detail = await api.getInvestigation(selectedInvIdRef.current);
            const r = detail?.findings?.report || detail?.report || '';
            setReport(r);
        } catch (e) {
            console.error('Report load failed:', e);
        }
    };

    const loadEvidence = async () => {
        setEvidenceLoading(true);
        try {
            const [ledger, queue] = await Promise.all([
                api.getInvestigationEvidenceLedger(selectedInvIdRef.current),
                api.getIngestQueue(selectedInvIdRef.current),
            ]);
            setEvidenceLedger(ledger || { searches: [], predictions: [] });
            setIngestQueue(queue || { articles: { items: [] }, pending_scrape: [] });
        } catch (e) {
            console.error('Evidence load failed:', e);
        } finally {
            setEvidenceLoading(false);
        }
    };

    const loadSources = async () => {
        try {
            const data = await api.getInvestigationSources(selectedInvIdRef.current);
            setEvidenceSources(data.sources || data || []);
        } catch (e) {
            console.error('Sources load failed:', e);
        }
    };

    const loadGraph = async () => {
        if (!selectedInv) return;
        setGraphLoading(true);
        try {
            const target = selectedInv?.findings?.canonical_target || selectedInv?.target || '';
            const data = await api.getNeighborhood(target, false, 80, 'investigation', selectedInvIdRef.current);
            setGraphElements(buildGraphElements(data));
        } catch (e) {
            console.error('Graph load failed:', e);
        } finally {
            setGraphLoading(false);
        }
    };

    const handleNewInvestigation = async (e) => {
        e.preventDefault();
        if (!newTarget.trim()) { setNewError('A target is required.'); return; }
        setNewSubmitting(true);
        setNewError('');
        try {
            const result = await api.startInvestigation(newTarget.trim(), {
                objective: newObjective,
                goal_type: newGoalType,
                target_type_hint: newTargetType || undefined,
                max_leads: Number(newMaxLeads),
            });
            setShowNewModal(false);
            setNewTarget(''); setNewObjective(''); setNewGoalType('PROFILING'); setNewTargetType(''); setNewMaxLeads(100);
            await loadList();
            if (result?.id) {
                const freshList = await api.listInvestigations();
                const created = (Array.isArray(freshList) ? freshList : freshList?.investigations ?? []).find(i => i.id === result.id);
                if (created) selectInvestigation(created);
            }
        } catch (e) {
            setNewError(e.message || 'Failed to start investigation.');
        } finally {
            setNewSubmitting(false);
        }
    };

    const handleIntakeSubmit = async (e) => {
        e.preventDefault();
        setIntakeSubmitting(true);
        setIntakeError('');
        setIntakeSuccess('');
        try {
            if (evidenceTab === 'url') {
                if (!evidenceUrl.trim()) throw new Error('URL is required.');
                await api.ingestUrl(selectedInvId, evidenceUrl.trim(), evidenceTitle);
            } else if (evidenceTab === 'text') {
                if (!evidenceText.trim()) throw new Error('Text content is required.');
                await api.ingestText(selectedInvId, evidenceTitle || 'Analyst memo', evidenceText);
            } else if (evidenceTab === 'file') {
                if (!evidenceFiles.length) throw new Error('Select at least one file.');
                await api.ingestDocuments(selectedInvId, evidenceFiles);
            }
            setIntakeSuccess('Evidence queued for processing.');
            setEvidenceUrl(''); setEvidenceTitle(''); setEvidenceText(''); setEvidenceFiles([]);
            setTimeout(() => { setShowEvidenceModal(false); setIntakeSuccess(''); }, 1400);
        } catch (e) {
            setIntakeError(e.message || 'Failed to submit evidence.');
        } finally {
            setIntakeSubmitting(false);
        }
    };

    const handlePause = async () => {
        if (!selectedInvId) return;
        setLifecycleLoading(true);
        try {
            await api.pauseInvestigation(selectedInvId);
            const detail = await api.getInvestigation(selectedInvId);
            setSelectedInv(detail);
            await loadList();
        } catch (e) {
            console.error(e);
        } finally {
            setLifecycleLoading(false);
        }
    };

    const handleResume = async () => {
        if (!selectedInvId) return;
        setLifecycleLoading(true);
        try {
            await api.resumeInvestigation(selectedInvId);
            const detail = await api.getInvestigation(selectedInvId);
            setSelectedInv(detail);
            await loadList();
        } catch (e) {
            console.error(e);
        } finally {
            setLifecycleLoading(false);
        }
    };

    const handleDelete = async () => {
        if (!selectedInvId) return;
        setLifecycleLoading(true);
        try {
            await api.deleteInvestigation(selectedInvId);
            setSelectedInvId(null);
            setSelectedInv(null);
            setDeleteConfirm(false);
            window.localStorage.removeItem('selectedInvestigationId');
            window.localStorage.removeItem('selectedInvestigationLabel');
            window.dispatchEvent(new CustomEvent('truth:investigation-changed', { detail: {} }));
            await loadList();
        } catch (e) {
            console.error(e);
        } finally {
            setLifecycleLoading(false);
        }
    };

    const findings = selectedInv?.findings || {};
    const status = selectedInv?.status || '';
    const statusCfg = STATUS_CONFIG[status] || { label: status, cls: 'completed' };

    return (
        <div className="investigation-workspace">
            {/* ── Left: case list ── */}
            <div className="case-list-panel">
                <div className="case-list-header">
                    <h2><FolderSearch size={18} strokeWidth={1.8} /> Cases</h2>
                    {canWrite && (
                        <button className="btn btn-primary btn-sm" onClick={() => setShowNewModal(true)}>
                            <Plus size={13} /> New
                        </button>
                    )}
                </div>
                <p className="workspace-caption">
                    {investigations.length
                        ? `${investigations.length} investigation${investigations.length !== 1 ? 's' : ''} in this project`
                        : 'No investigations yet.'}
                </p>

                {loading ? (
                    <div className="state-container" style={{ padding: '32px 0' }}>
                        <LoaderCircle size={22} className="spin" color="var(--color-blue)" />
                        <p>Loading…</p>
                    </div>
                ) : error ? (
                    <div className="notice notice-error">{error} <button className="btn btn-secondary btn-sm" style={{ marginLeft: 8 }} onClick={loadList}>Retry</button></div>
                ) : investigations.length === 0 ? (
                    <div className="empty-panel">
                        <FolderSearch size={28} color="var(--text-muted)" />
                        <h3>No investigations</h3>
                        <p>Start a new investigation to begin collecting intelligence.</p>
                        {canWrite && <button className="btn btn-primary btn-sm" onClick={() => setShowNewModal(true)}><Plus size={13} /> New investigation</button>}
                    </div>
                ) : (
                    <div className="case-list">
                        {investigations.map(inv => {
                            const cfg = STATUS_CONFIG[inv.status] || { label: inv.status, cls: 'completed' };
                            return (
                                <div
                                    key={inv.id}
                                    className={`case-card ${selectedInvId === inv.id ? 'selected' : ''}`}
                                    onClick={() => selectInvestigation(inv)}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={e => e.key === 'Enter' && selectInvestigation(inv)}
                                >
                                    <div className="case-card-title">
                                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                            {inv.target}
                                        </span>
                                        <span className={`case-status ${cfg.cls}`}>{cfg.label}</span>
                                    </div>
                                    <div className="case-card-meta">
                                        <span className="badge badge-gray" style={{ fontSize: 10 }}>{inv.goal_type?.replace(/_/g, ' ')}</span>
                                        <span className="case-card-stat"><Target size={10} /> {inv.leads_explored ?? 0} leads</span>
                                        <span className="case-card-stat"><Activity size={10} /> {inv.novel_discoveries ?? 0} novel</span>
                                        <span className="case-card-stat">
                                            <Clock size={10} />
                                            {inv.created_at ? formatDistanceToNow(new Date(inv.created_at), { addSuffix: true }) : '—'}
                                        </span>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* ── Right: case detail ── */}
            <div className="case-detail-panel">
                {!selectedInv && !selectedInvLoading ? (
                    <div className="state-container">
                        <Crosshair size={32} color="var(--text-muted)" strokeWidth={1.5} />
                        <h2>Select a case</h2>
                        <p>Choose an investigation from the left panel to view its details, leads, and graph.</p>
                    </div>
                ) : selectedInvLoading ? (
                    <div className="state-container">
                        <LoaderCircle size={24} className="spin" color="var(--color-blue)" />
                        <p>Loading investigation…</p>
                    </div>
                ) : (
                    <>
                        {/* Header */}
                        <div className="case-detail-heading">
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <div className="flex items-center gap-2 mb-1">
                                    <span className={`case-status ${statusCfg.cls}`}>{statusCfg.label}</span>
                                    <span className="badge badge-gray" style={{ fontSize: 10 }}>{selectedInv.goal_type?.replace(/_/g, ' ')}</span>
                                    {findings.target_type && (
                                        <span className="badge badge-blue" style={{ fontSize: 10 }}>{findings.target_type}</span>
                                    )}
                                </div>
                                <h3>{selectedInv.target}</h3>
                                {selectedInv.objective && <p className="case-objective">{selectedInv.objective}</p>}
                            </div>
                            <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
                                {canWrite && (
                                    <button
                                        className="btn btn-secondary btn-sm"
                                        onClick={() => setShowEvidenceModal(true)}
                                        title="Add evidence"
                                    >
                                        <Upload size={13} /> Evidence
                                    </button>
                                )}
                                {canWrite && status === 'ACTIVE' && (
                                    <button className="btn btn-secondary btn-sm" onClick={handlePause} disabled={lifecycleLoading}>
                                        <Pause size={13} /> Pause
                                    </button>
                                )}
                                {canWrite && status === 'PAUSED' && (
                                    <button className="btn btn-primary btn-sm" onClick={handleResume} disabled={lifecycleLoading}>
                                        <Play size={13} /> Resume
                                    </button>
                                )}
                                {canWrite && !deleteConfirm && (
                                    <button className="btn btn-danger btn-sm" onClick={() => setDeleteConfirm(true)}>
                                        <Trash2 size={13} />
                                    </button>
                                )}
                                {deleteConfirm && (
                                    <>
                                        <span style={{ fontSize: 11, color: 'var(--color-red)' }}>Delete?</span>
                                        <button className="btn btn-danger btn-sm" onClick={handleDelete} disabled={lifecycleLoading}>Yes</button>
                                        <button className="btn btn-secondary btn-sm" onClick={() => setDeleteConfirm(false)}>No</button>
                                    </>
                                )}
                            </div>
                        </div>

                        {/* Tabs */}
                        <div className="case-tabs">
                            {[
                                { id: 'overview', label: 'Overview', icon: Activity },
                                { id: 'report',   label: 'Report',   icon: BookOpen },
                                { id: 'evidence', label: 'Evidence', icon: FileText },
                                { id: 'graph',    label: 'Graph',    icon: Network },
                                { id: 'sources',  label: 'Sources',  icon: Link2 },
                            ].map(tab => (
                                <button
                                    key={tab.id}
                                    className={`case-tab ${activeTab === tab.id ? 'active' : ''}`}
                                    onClick={() => setActiveTab(tab.id)}
                                >
                                    <tab.icon size={13} style={{ marginRight: 5 }} strokeWidth={1.9} />
                                    {tab.label}
                                </button>
                            ))}
                        </div>

                        {/* Tab body */}
                        <div className="case-tab-body">
                            {activeTab === 'overview' && (
                                <OverviewTab
                                    inv={selectedInv}
                                    leads={leads}
                                    leadsLoading={leadsLoading}
                                    leadsTotal={leadsTotal}
                                    leadsPage={leadsPage}
                                    onLoadLeads={loadLeads}
                                />
                            )}
                            {activeTab === 'report' && (
                                <ReportTab report={report} />
                            )}
                            {activeTab === 'evidence' && (
                                <EvidenceTab
                                    loading={evidenceLoading}
                                    ledger={evidenceLedger}
                                    queue={ingestQueue}
                                    invId={selectedInvId}
                                    onRefresh={loadEvidence}
                                />
                            )}
                            {activeTab === 'graph' && (
                                <GraphTab
                                    elements={graphElements}
                                    loading={graphLoading}
                                    query={graphQuery}
                                    setQuery={setGraphQuery}
                                    onRefresh={loadGraph}
                                />
                            )}
                            {activeTab === 'sources' && (
                                <SourcesTab sources={evidenceSources} />
                            )}
                        </div>
                    </>
                )}
            </div>

            {/* ── New investigation modal ── */}
            {showNewModal && (
                <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && setShowNewModal(false)}>
                    <div className="workspace-modal">
                        <div className="modal-heading">
                            <div>
                                <p className="eyebrow">Intelligence</p>
                                <h2>New investigation</h2>
                            </div>
                            <button className="icon-button" onClick={() => setShowNewModal(false)}><X size={18} /></button>
                        </div>
                        <form className="workspace-form" onSubmit={handleNewInvestigation}>
                            <label htmlFor="inv-target">
                                Target <span style={{ color: 'var(--color-red)', marginLeft: 2 }}>*</span>
                                <input
                                    id="inv-target"
                                    type="text"
                                    placeholder="e.g. John Smith, acme-corp.io, 0x1234…"
                                    value={newTarget}
                                    onChange={e => setNewTarget(e.target.value)}
                                    autoFocus
                                    required
                                />
                                <span className="field-hint">Person, organisation, domain, IP, wallet, or open question.</span>
                            </label>
                            <label htmlFor="inv-objective">
                                Objective <span className="field-optional">(optional)</span>
                                <textarea
                                    id="inv-objective"
                                    placeholder="What do you need to find out?"
                                    value={newObjective}
                                    onChange={e => setNewObjective(e.target.value)}
                                    rows={2}
                                />
                            </label>
                            <label htmlFor="inv-goal-type">
                                Goal type
                                <select id="inv-goal-type" value={newGoalType} onChange={e => setNewGoalType(e.target.value)}>
                                    {GOAL_TYPES.map(g => (
                                        <option key={g.value} value={g.value}>{g.label} — {g.description}</option>
                                    ))}
                                </select>
                            </label>
                            <label htmlFor="inv-target-type">
                                Target type hint <span className="field-optional">(optional)</span>
                                <select id="inv-target-type" value={newTargetType} onChange={e => setNewTargetType(e.target.value)}>
                                    {TARGET_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                                </select>
                            </label>
                            <label htmlFor="inv-max-leads">
                                Max leads: <strong style={{ color: 'var(--text-primary)' }}>{newMaxLeads}</strong>
                                <input
                                    id="inv-max-leads"
                                    type="range"
                                    min={10}
                                    max={500}
                                    step={10}
                                    value={newMaxLeads}
                                    onChange={e => setNewMaxLeads(Number(e.target.value))}
                                    style={{ padding: 0, border: 0, background: 'transparent' }}
                                />
                                <span className="field-hint">Higher values run longer and consume more compute credits.</span>
                            </label>
                            {newError && <p className="notice notice-error">{newError}</p>}
                            <div className="modal-actions">
                                <button type="button" className="btn btn-secondary" onClick={() => setShowNewModal(false)}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={newSubmitting}>
                                    {newSubmitting ? <><LoaderCircle size={13} className="spin" /> Starting…</> : <><Play size={13} /> Start investigation</>}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* ── Evidence intake modal ── */}
            {showEvidenceModal && (
                <div className="modal-backdrop" onClick={e => e.target === e.currentTarget && setShowEvidenceModal(false)}>
                    <div className="workspace-modal">
                        <div className="modal-heading">
                            <div>
                                <p className="eyebrow">Intelligence feed</p>
                                <h2>Add evidence</h2>
                            </div>
                            <button className="icon-button" onClick={() => setShowEvidenceModal(false)}><X size={18} /></button>
                        </div>

                        <div className="intake-tabs">
                            {[
                                { id: 'url',  label: 'URL',    icon: Link2 },
                                { id: 'text', label: 'Memo',   icon: FileText },
                                { id: 'file', label: 'Document', icon: Upload },
                            ].map(t => (
                                <button key={t.id} className={`intake-tab ${evidenceTab === t.id ? 'active' : ''}`} onClick={() => setEvidenceTab(t.id)}>
                                    <t.icon size={13} /> {t.label}
                                </button>
                            ))}
                        </div>

                        <form className="workspace-form" onSubmit={handleIntakeSubmit}>
                            {evidenceTab === 'url' && (
                                <>
                                    <label htmlFor="ev-url">
                                        URL <span style={{ color: 'var(--color-red)', marginLeft: 2 }}>*</span>
                                        <input id="ev-url" type="url" placeholder="https://…" value={evidenceUrl} onChange={e => setEvidenceUrl(e.target.value)} required />
                                    </label>
                                    <label htmlFor="ev-url-title">
                                        Label <span className="field-optional">(optional)</span>
                                        <input id="ev-url-title" type="text" placeholder="Descriptive label" value={evidenceTitle} onChange={e => setEvidenceTitle(e.target.value)} />
                                    </label>
                                </>
                            )}
                            {evidenceTab === 'text' && (
                                <>
                                    <label htmlFor="ev-title">
                                        Title
                                        <input id="ev-title" type="text" placeholder="Analyst memo title" value={evidenceTitle} onChange={e => setEvidenceTitle(e.target.value)} />
                                    </label>
                                    <label htmlFor="ev-text">
                                        Content <span style={{ color: 'var(--color-red)', marginLeft: 2 }}>*</span>
                                        <textarea id="ev-text" placeholder="Paste or write the intelligence here…" rows={5} value={evidenceText} onChange={e => setEvidenceText(e.target.value)} required />
                                    </label>
                                </>
                            )}
                            {evidenceTab === 'file' && (
                                <label htmlFor="ev-files">
                                    Files (PDF, DOCX, TXT)
                                    <input
                                        id="ev-files"
                                        type="file"
                                        multiple
                                        accept=".pdf,.docx,.doc,.txt"
                                        onChange={e => setEvidenceFiles(Array.from(e.target.files))}
                                        style={{ padding: '8px', background: 'var(--bg-base)', fontSize: 12 }}
                                    />
                                    {evidenceFiles.length > 0 && (
                                        <span className="field-hint">{evidenceFiles.length} file(s) selected.</span>
                                    )}
                                </label>
                            )}
                            {intakeError   && <p className="notice notice-error">{intakeError}</p>}
                            {intakeSuccess && <p className="notice notice-success">{intakeSuccess}</p>}
                            <div className="modal-actions">
                                <button type="button" className="btn btn-secondary" onClick={() => setShowEvidenceModal(false)}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={intakeSubmitting}>
                                    {intakeSubmitting ? <><LoaderCircle size={13} className="spin" /> Submitting…</> : 'Submit evidence'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

/* ── Sub-components ──────────────────────────────────────────── */

function OverviewTab({ inv, leads, leadsLoading, leadsTotal, leadsPage, onLoadLeads }) {
    const f = inv?.findings || {};
    const assessment = f.evidence_assessment_summary;

    const LEAD_STATUS_COLOR = {
        PENDING:    'badge-gray',
        CLAIMED:    'badge-blue',
        EXPLORED:   'badge-green',
        IRRELEVANT: 'badge-gray',
    };

    return (
        <div>
            {/* Stats */}
            <div className="overview-stats">
                {[
                    { label: 'Leads explored',  value: inv.leads_explored ?? 0 },
                    { label: 'Novel findings',   value: inv.novel_discoveries ?? 0 },
                    { label: 'Max leads',        value: inv.max_leads ?? '—' },
                    { label: 'Days limit',       value: inv.max_days ?? '—' },
                ].map(s => (
                    <div key={s.label} className="overview-stat">
                        <div className="label">{s.label}</div>
                        <div className="value">{s.value}</div>
                    </div>
                ))}
            </div>

            {/* Evidence strength */}
            {assessment && (
                <div className="card mb-3" style={{ marginBottom: 16 }}>
                    <div className="card-body" style={{ padding: '12px 16px' }}>
                        <div className="flex items-center justify-between gap-2">
                            <span className="eyebrow">Evidence strength</span>
                            <span className={`badge ${assessment.strength === 'STRONG' ? 'badge-green' : assessment.strength === 'MODERATE' ? 'badge-amber' : 'badge-gray'}`}>
                                {assessment.strength}
                            </span>
                        </div>
                        <div className="flex gap-3 mt-2" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            <span>Hard anchors: {assessment.hard_anchor_path_count ?? 0}</span>
                            <span>Soft anchors: {assessment.soft_anchor_path_count ?? 0}</span>
                        </div>
                    </div>
                </div>
            )}

            {/* Last harvest summary */}
            {f.last_harvest_summary && (
                <div className="notice notice-info mb-3" style={{ marginBottom: 16, fontSize: 12 }}>
                    <strong style={{ display: 'block', marginBottom: 3 }}>Last harvest summary</strong>
                    {f.last_harvest_summary}
                </div>
            )}

            {/* Goal achieved */}
            {f.goal_achieved && (
                <div className="notice notice-success mb-3" style={{ marginBottom: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
                    <CheckCircle2 size={15} /> Goal achieved — investigation ready for review.
                </div>
            )}

            {/* Leads */}
            <div className="case-material-section">
                <div className="case-section-heading">
                    <div>
                        <h3>Investigation leads</h3>
                        <p>{leadsTotal} total</p>
                    </div>
                    <button className="btn btn-secondary btn-sm" onClick={() => onLoadLeads(leadsPage)}>
                        <RefreshCcw size={12} />
                    </button>
                </div>
                {leadsLoading ? (
                    <div className="flex items-center gap-2" style={{ padding: '12px 0', color: 'var(--text-muted)', fontSize: 12 }}>
                        <LoaderCircle size={14} className="spin" /> Loading leads…
                    </div>
                ) : leads.length === 0 ? (
                    <div className="empty-panel compact"><p>No leads yet — the orchestrator is seeding them.</p></div>
                ) : (
                    <div className="leads-list">
                        {leads.map(lead => (
                            <div key={lead.id} className="lead-row">
                                <div>
                                    <div className="lead-name">{lead.entity_name}</div>
                                    <div className="lead-type">{lead.lead_type?.replace(/_/g, ' ')} · Priority {lead.priority}</div>
                                </div>
                                <span className="lead-type">{lead.search_attempts ?? 0} searches</span>
                                <span className={`badge ${LEAD_STATUS_COLOR[lead.status] || 'badge-gray'}`} style={{ fontSize: 10 }}>
                                    {lead.status}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
                {leadsTotal > 20 && (
                    <div className="pagination" style={{ justifyContent: 'flex-start', paddingTop: 10 }}>
                        <button className="btn btn-secondary btn-sm" disabled={leadsPage <= 1} onClick={() => onLoadLeads(leadsPage - 1)}>Prev</button>
                        <span className="pagination-info">Page {leadsPage} of {Math.ceil(leadsTotal / 20)}</span>
                        <button className="btn btn-secondary btn-sm" disabled={leadsPage >= Math.ceil(leadsTotal / 20)} onClick={() => onLoadLeads(leadsPage + 1)}>Next</button>
                    </div>
                )}
            </div>
        </div>
    );
}

function ReportTab({ report }) {
    return (
        <div>
            {report ? (
                <ArticleRenderer content={report} />
            ) : (
                <div className="empty-panel">
                    <BookOpen size={28} color="var(--text-muted)" />
                    <h3>Report generating</h3>
                    <p>The report writer produces an incremental summary each orchestrator tick. Check back once the first harvest completes.</p>
                </div>
            )}
        </div>
    );
}

function EvidenceTab({ loading, ledger, queue, invId, onRefresh }) {
    const articles = queue?.articles?.items || [];
    const pending  = queue?.pending_scrape || [];
    const searches = ledger?.searches || [];

    if (loading) {
        return (
            <div className="state-container" style={{ padding: '32px 0' }}>
                <LoaderCircle size={22} className="spin" color="var(--color-blue)" />
            </div>
        );
    }

    return (
        <div>
            {/* Pipeline queue */}
            <div className="case-material-section">
                <div className="case-section-heading">
                    <div><h3>Processing queue</h3><p>{articles.length + pending.length} items</p></div>
                    <button className="btn btn-secondary btn-sm" onClick={onRefresh}><RefreshCcw size={12} /></button>
                </div>
                {articles.length === 0 && pending.length === 0 ? (
                    <div className="empty-panel compact"><p>Queue is empty.</p></div>
                ) : (
                    <div className="case-material-list">
                        {pending.slice(0, 8).map((item, i) => (
                            <div key={i} className="case-material-row">
                                <FileText size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                                <div className="case-material-copy">
                                    <strong>{item.url || item.title || 'Pending URL'}</strong>
                                    <span>Pending scrape</span>
                                </div>
                                <span className="material-status">PENDING</span>
                            </div>
                        ))}
                        {articles.slice(0, 8).map((item, i) => (
                            <div key={i} className="case-material-row">
                                <FileText size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                                <div className="case-material-copy">
                                    <strong>{item.title || item.url || `Article #${item.id}`}</strong>
                                    <span>{item.status}</span>
                                </div>
                                <span className="material-status">{item.status?.split('_').slice(-1)[0]}</span>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* Search ledger */}
            <div className="case-material-section">
                <div className="case-section-heading">
                    <div><h3>Search ledger</h3><p>{searches.length} queries run</p></div>
                </div>
                {searches.length === 0 ? (
                    <div className="empty-panel compact"><p>No searches recorded yet.</p></div>
                ) : (
                    <div className="case-material-list">
                        {searches.slice(0, 15).map((s, i) => (
                            <div key={i} className="case-material-row">
                                <Search size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                                <div className="case-material-copy">
                                    <strong>{s.query}</strong>
                                    <span>{s.provider} · {s.result_count ?? 0} results · {s.attached_url_count ?? 0} attached</span>
                                </div>
                                <span className={`material-status`} style={{ color: s.status === 'COMPLETED' ? 'var(--color-emerald)' : s.status === 'FAILED' ? 'var(--color-red)' : 'var(--text-muted)' }}>
                                    {s.status}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

function GraphTab({ elements, loading, query, setQuery, onRefresh }) {
    if (loading) {
        return (
            <div className="state-container" style={{ padding: '32px 0' }}>
                <LoaderCircle size={22} className="spin" color="var(--color-blue)" />
                <p>Building graph…</p>
            </div>
        );
    }

    if (!elements.length) {
        return (
            <div className="empty-panel">
                <Network size={28} color="var(--text-muted)" />
                <h3>No graph data yet</h3>
                <p>The graph will populate as pipeline stages commit claims. Try refreshing once more articles have been processed.</p>
                <button className="btn btn-secondary btn-sm" onClick={onRefresh}><RefreshCcw size={12} /> Refresh</button>
            </div>
        );
    }

    return (
        <div style={{ height: '480px', position: 'relative', borderRadius: 'var(--radius-lg)', overflow: 'hidden', border: '1px solid var(--border-subtle)', background: 'var(--bg-base)' }}>
            <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 10 }}>
                <button className="btn btn-secondary btn-sm" onClick={onRefresh}><RefreshCcw size={12} /> Refresh</button>
            </div>
            <CytoscapeComponent
                elements={elements}
                style={{ width: '100%', height: '100%' }}
                stylesheet={CY_STYLE}
                layout={{ name: 'fcose', animate: true, animationDuration: 800, randomize: false }}
                cy={cy => { cy.on('tap', 'node', e => { /* future: show inspector */ }); }}
            />
        </div>
    );
}

function SourcesTab({ sources }) {
    const ANCHOR_COLORS = { COURT: 'badge-red', REGULATOR: 'badge-amber', REGISTRY: 'badge-purple', SOFT: 'badge-blue', NONE: 'badge-gray' };

    if (!sources.length) {
        return (
            <div className="empty-panel">
                <Link2 size={28} color="var(--text-muted)" />
                <h3>No sources yet</h3>
                <p>Sources will appear as the pipeline processes articles linked to this investigation.</p>
            </div>
        );
    }

    return (
        <div className="case-material-section" style={{ marginBottom: 0 }}>
            <div className="case-section-heading">
                <h3>Sources</h3>
                <span className="badge badge-gray">{sources.length}</span>
            </div>
            <div className="case-material-list">
                {sources.map((s, i) => (
                    <div key={i} className="case-material-row">
                        <Link2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                        <div className="case-material-copy">
                            <strong>{s.name || s.domain}</strong>
                            <span>{s.domain} · Trust {((s.epistemic_trust_score ?? 0.4) * 100).toFixed(0)}%</span>
                        </div>
                        <span className={`badge ${ANCHOR_COLORS[s.anchor_type] || 'badge-gray'}`} style={{ fontSize: 9.5 }}>
                            {s.anchor_type || 'NONE'}
                        </span>
                    </div>
                ))}
            </div>
        </div>
    );
}
