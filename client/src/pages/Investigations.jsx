import React, { useState, useEffect, useRef } from 'react';
import { 
    Activity, Play, Pause, Trash2, Search, Crosshair, Target, Clock, AlertTriangle, 
    ChevronRight, CheckCircle2, ChevronDown, List, FolderSearch, Plus, X, BookOpen, Network, Download,
    FileText, Link2, Upload, LoaderCircle, ShieldCheck
} from 'lucide-react';
import { api } from '../api';
import ArticleRenderer from '../components/ArticleRenderer';
import CytoscapeComponent from 'react-cytoscapejs';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';

cytoscape.use(fcose);

function buildGraphElements(data) {
    const elements = [];
    for (const node of data?.nodes || []) {
        elements.push({ data: node });
    }
    for (const edge of data?.edges || []) {
        elements.push({ data: edge });
    }
    return elements;
}

export const CY_STYLE = [
    { selector: 'node[type="Entity"]', style: { width: 60, height: 60, shape: 'ellipse', 'background-color': '#3b82f6', 'border-width': 2, 'border-color': '#93c5fd', label: 'data(label)', color: '#ffffff', 'font-size': 12, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 50 } },
    { selector: 'node[type="Claim"]', style: { width: 100, height: 30, shape: 'round-rectangle', 'background-color': '#10b981', label: 'data(label)', color: '#ffffff', 'font-size': 10, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 90 } },
    { selector: 'node[type="Evidence"]', style: { width: 20, height: 20, shape: 'diamond', 'background-color': '#a78bfa' } },
    { selector: 'edge', style: { width: 1.5, 'line-color': '#64748b', 'target-arrow-color': '#64748b', 'target-arrow-shape': 'triangle', 'curve-style': 'bezier' } },
    { selector: 'node:selected', style: { 'border-width': 4, 'border-color': '#ffffff' } }
];

function Investigations({ canWrite = false, canManageSharedSources = false }) {
    const [investigations, setInvestigations] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [showNewModal, setShowNewModal] = useState(false);
    
    const [selectedInvId, setSelectedInvId] = useState(() => {
        const storedId = window.localStorage.getItem('selectedInvestigationId');
        return storedId ? Number(storedId) : null;
    });
    const [selectedInvestigation, setSelectedInvestigation] = useState(null);
    const [selectedInvestigationLoading, setSelectedInvestigationLoading] = useState(false);
    const [leads, setLeads] = useState([]);
    const [leadsLoading, setLeadsLoading] = useState(false);

    // Tabs
    const [activeTab, setActiveTab] = useState('overview'); // overview | report | evidence | graph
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

    // New investigation form state
    const [target, setTarget] = useState('');
    const [objective, setObjective] = useState('');
    const [goalType, setGoalType] = useState('PROFILING');
    const [targetTypeHint, setTargetTypeHint] = useState('');
    const [maxLeads, setMaxLeads] = useState(100);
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

    const selectInvestigation = investigation => {
        const id = Number(investigation.id);
        window.localStorage.setItem('selectedInvestigationId', String(id));
        if (investigation.target) window.localStorage.setItem('selectedInvestigationLabel', investigation.target);
        window.dispatchEvent(new CustomEvent('truth:investigation-changed', {
            detail: { id, target: investigation.target || '' },
        }));
        setSelectedInvestigation(investigation);
        setSelectedInvId(id);
    };

    const fetchInvestigations = async () => {
        try {
            const data = await api.listInvestigations();
            setInvestigations(data);
            const activeInvestigationId = selectedInvIdRef.current;
            if (activeInvestigationId) {
                const current = data.find(inv => Number(inv.id) === Number(activeInvestigationId));
                if (current) {
                    setSelectedInvestigation(current);
                } else {
                    window.localStorage.removeItem('selectedInvestigationId');
                    setSelectedInvId(null);
                    setSelectedInvestigation(null);
                }
            } else {
                const storedId = window.localStorage.getItem('selectedInvestigationId');
                const storedInvestigation = data.find(inv => String(inv.id) === storedId);
                if (storedInvestigation) setSelectedInvId(Number(storedInvestigation.id));
            }
        } catch (err) {
            setError(err.message);
        } finally {
            setLoading(false);
        }
    };

    const fetchInvestigation = async (id) => {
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

    useEffect(() => {
        fetchInvestigations();
        const intv = setInterval(fetchInvestigations, 5000);
        return () => clearInterval(intv);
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
            window.dispatchEvent(new CustomEvent('truth:investigation-changed', { detail: { id: null, target: '' } }));
            setLeads([]);
            setSelectedInvestigation(null);
        }
    }, [selectedInvId]);

    useEffect(() => {
        const target = selectedInvestigation?.target || '';
        if (target) window.localStorage.setItem('selectedInvestigationLabel', target);
        else if (!selectedInvId) window.localStorage.removeItem('selectedInvestigationLabel');
        window.dispatchEvent(new CustomEvent('truth:investigation-changed', {
            detail: { id: selectedInvId, target },
        }));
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

    const fetchGraph = async (targetEntity) => {
        if (!targetEntity) return;
        setGraphLoading(true);
        setGraphError('');
        try {
            let data;
            try {
                data = await api.getNeighborhood(targetEntity, true, 60, 'internal', selectedInvId);
            } catch (firstErr) {
                const searchRes = await api.search(targetEntity, 'entity');
                const resolvedEntity = searchRes?.entities?.[0]?.name || targetEntity;
                if (!resolvedEntity) throw firstErr;
                data = await api.getNeighborhood(resolvedEntity, true, 60, 'internal', selectedInvId);
            }
            setGraphElements(buildGraphElements(data));
        } catch (err) {
            console.error('Graph fetch error', err);
            setGraphError(err.message || 'Unable to load graph');
        } finally {
            setGraphLoading(false);
        }
    };

    const fetchLeads = async (id) => {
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

    const fetchEvidence = async (id) => {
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

    const saveSourceClassification = async (source) => {
        const draft = sourceDrafts[source.id] || {};
        try {
            const updated = await api.classifyInvestigationSource(source.id, {
                source_type: draft.source_type ?? source.source_type,
                anchor_type: draft.anchor_type ?? source.anchor_type,
                source_origin_key: draft.source_origin_key ?? source.source_origin_key ?? null,
            });
            setEvidenceSources(current => current.map(item => item.id === updated.id ? updated : item));
            setEvidenceError('');
        } catch (err) {
            setEvidenceError(err.message || 'Unable to save source classification');
        }
    };

    const verifyPrediction = async (prediction) => {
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

    const handleAddEvidence = async (event) => {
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

    const buildReportText = (report) => {
        if (!report || typeof report !== 'object') return '';
        const lines = [
            'INVESTIGATION DOSSIER',
            '',
            `Investigation ID: #${selectedInvestigation?.id || 'unknown'}`,
            `Target: ${selectedInvestigation?.target || 'Unknown'}`,
            '',
        ];

        const chapterEntries = Object.entries(report)
            .filter(([key]) => !key.startsWith('_'))
            .sort(([, a], [, b]) => (a?.order ?? 999) - (b?.order ?? 999));

        for (const [key, chapter] of chapterEntries) {
            const content = chapter?.content || chapter?.text || chapter?.body || '';
            if (!content) continue;
            const title = chapter?.title || key;
            lines.push(title.toUpperCase());
            lines.push('');
            lines.push(content.trim());
            lines.push('');
        }

        const refs = Array.isArray(report._references) ? report._references : [];
        if (refs.length > 0) {
            lines.push('REFERENCES');
            lines.push('');
            refs.forEach((ref, index) => {
                const src = ref?.source_name || ref?.source || ref?.original_source || 'Unknown';
                const url = ref?.source_url || ref?.original_url || '';
                const title = ref?.article_title || '';
                const cid = ref?.claim_id || ref?.uuid || ref?.id || index + 1;
                lines.push(`- [${cid}] ${src}${title ? ` — ${title}` : ''}${url ? ` (${url})` : ''}`);
            });
        }

        return lines.join('\n').trim();
    };

    const escapeHtml = (value) => String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const safeHttpUrl = (value) => {
        try {
            const url = new URL(value);
            return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
        } catch {
            return '';
        }
    };

    const renderPrintInline = (value, includeReferences, referenceIds) => escapeHtml(value)
        .replace(/\[\[(.*?)\]\]/g, '$1')
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\[(?:REF|ref):([a-zA-Z0-9\-_]+)\]/g, (_match, id) => {
            const escapedId = escapeHtml(id);
            return includeReferences && referenceIds.has(String(id))
                ? `<a class="citation" href="#ref-${encodeURIComponent(id)}">[${escapedId}]</a>`
                : `<sup class="citation">[${escapedId}]</sup>`;
        });

    const renderReportHtmlForPrint = (report, includeReferences = false) => {
        if (!report || typeof report !== 'object') return '';
        const chapterEntries = Object.entries(report)
            .filter(([key]) => !key.startsWith('_'))
            .sort(([, a], [, b]) => (a?.order ?? 999) - (b?.order ?? 999));
        const refs = Array.isArray(report._references) ? report._references : [];
        const referenceIds = new Set(refs.map(ref => String(ref?.claim_id || ref?.uuid || ref?.id || '')));

        const docSections = chapterEntries.map(([key, chapter]) => {
            const content = chapter?.content || chapter?.text || chapter?.body || '';
            const title = chapter?.title || key;
            let listType = null;
            let listItems = [];
            const blocks = [];
            const flushList = () => {
                if (!listType || listItems.length === 0) return;
                blocks.push(`<${listType}>${listItems.join('')}</${listType}>`);
                listType = null;
                listItems = [];
            };

            (content || '').split(/\r?\n/).forEach((rawLine) => {
                const line = rawLine.trim();
                if (!line) {
                    flushList();
                    return;
                }

                const graphMatch = /^(GRAPH|RELATIONSHIP_MAP|DIAGRAM)\s*:\s*(.+)$/i.exec(line);
                if (graphMatch) {
                    flushList();
                    const nodes = graphMatch[2]
                        .split(/\s*(?:\|\s*|\s*↓\s*|\s*->\s*|\s*→\s*)\s*/)
                        .map(node => node.trim())
                        .filter(Boolean);
                    const chainHtml = nodes.map((node, idx) => {
                        const cell = `<div class="graph-node">${renderPrintInline(node, includeReferences, referenceIds)}</div>`;
                        const arrow = idx < nodes.length - 1 ? '<div class="graph-arrow" aria-hidden="true">↓</div>' : '';
                        return `${cell}${arrow}`;
                    }).join('');
                    blocks.push(`<figure class="graph-block"><figcaption>Reported relationship chain</figcaption>${chainHtml}</figure>`);
                    return;
                }

                const headingMatch = /^(#{2,3})\s+(.+)$/.exec(line);
                if (headingMatch) {
                    flushList();
                    const headingTag = headingMatch[1].length === 2 ? 'h3' : 'h4';
                    blocks.push(`<${headingTag}>${renderPrintInline(headingMatch[2], includeReferences, referenceIds)}</${headingTag}>`);
                    return;
                }

                const unorderedMatch = /^[-*]\s+(.+)$/.exec(line);
                const orderedMatch = /^\d+[.)]\s+(.+)$/.exec(line);
                if (unorderedMatch || orderedMatch) {
                    const nextListType = orderedMatch ? 'ol' : 'ul';
                    if (listType && listType !== nextListType) flushList();
                    listType = nextListType;
                    listItems.push(`<li>${renderPrintInline((orderedMatch || unorderedMatch)[1], includeReferences, referenceIds)}</li>`);
                    return;
                }

                flushList();
                blocks.push(`<p>${renderPrintInline(line, includeReferences, referenceIds)}</p>`);
            });
            flushList();

            return `<section class="chapter"><h2>${escapeHtml(title)}</h2>${blocks.join('')}</section>`;
        }).join('');

        const refsHtml = includeReferences && refs.length > 0
            ? `<section class="references"><h2>References</h2><ol>${refs.map((ref, idx) => {
                const claimId = ref?.claim_id || ref?.uuid || ref?.id || idx + 1;
                const referenceDomId = encodeURIComponent(String(claimId));
                const sourceUrl = safeHttpUrl(ref?.source_url || ref?.original_url);
                return `<li id="ref-${escapeHtml(referenceDomId)}"><strong>[${escapeHtml(claimId)}] ${escapeHtml(ref.source_name || ref.source || ref.original_source || 'Source')}</strong>${ref.publish_date ? ` · ${escapeHtml(String(ref.publish_date).split('T')[0])}` : ''}${ref.stance === 'CONTRADICTS' ? ' <span class="warn">CONTRADICTED</span>' : ''}<br />${escapeHtml(ref.article_title || '')}${sourceUrl ? `<br /><a href="${escapeHtml(sourceUrl)}">${escapeHtml(sourceUrl)}</a>` : ''}</li>`;
            }).join('')}</ol></section>`
            : '';

        return `<h1>Investigation Dossier</h1><div class="meta">Investigation ID: #${escapeHtml(selectedInvestigation?.id || 'unknown')}<br />Target: ${escapeHtml(selectedInvestigation?.target || 'Unknown')}</div>${docSections}${refsHtml}`;
    };

    const performDownloadReport = (includeReferences = false) => {
        const report = selectedInvestigation?.report;
        const html = renderReportHtmlForPrint(report, includeReferences);
        if (!html) return;

        const doc = window.open('', '_blank', 'width=800,height=1000');
        if (!doc) return;

        doc.document.write(`<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Investigation Report</title>
    <style>
      body { max-width: 46rem; font: 11pt/1.6 Georgia, "Times New Roman", serif; color: #111827; margin: 32px auto; }
      h1, h2, h3, h4 { color: #0f172a; font-family: Arial, sans-serif; break-after: avoid; }
      h1 { font-size: 24pt; margin-bottom: 8pt; }
      h2 { font-size: 16pt; margin-top: 24pt; margin-bottom: 8pt; }
      h3 { font-size: 13pt; margin-top: 18pt; }
      p { margin: 0 0 10pt; }
      .meta { color: #334155; margin-bottom: 18pt; font-family: Arial, sans-serif; }
      .chapter { margin-bottom: 20pt; }
      .chapter h2 { border-bottom: 1px solid #cbd5e1; padding-bottom: 5pt; }
      .graph-block { display: flex; flex-direction: column; align-items: center; gap: 6px; margin: 12px 0 18px; }
      .graph-block figcaption { font: 700 9pt Arial, sans-serif; color: #334155; text-transform: uppercase; }
      .graph-node { min-width: 180px; max-width: 420px; width: 100%; padding: 9px 12px; border-radius: 10px; background: #eaf2ff; border: 1px solid #93c5fd; color: #0f172a; text-align: center; font-size: 13px; font-weight: 600; }
      .graph-arrow { color: #1d4ed8; font-size: 16px; line-height: 1; }
      .warn { color: #92400e; font-weight: 700; }
      .citation { font: 700 8pt Arial, sans-serif; color: #1d4ed8; }
      a { color: #1d4ed8; overflow-wrap: anywhere; }
      ol, ul { padding-left: 22px; margin-top: 0; margin-bottom: 12pt; }
      li { margin-bottom: 5pt; }
      .references li { break-inside: avoid; margin-bottom: 10pt; }
      @media print { body { max-width: none; margin: 18mm; } }
    </style>
  </head>
  <body>
    ${html}
  </body>
</html>`);
        doc.document.close();
        doc.focus();
        setTimeout(() => {
            doc.print();
        }, 250);
    };

    const downloadReport = () => {
        setShowDownloadOptions(true);
    };

    const renderCompletedReport = () => {
        if (selectedInvestigation?.status !== 'COMPLETED') return null;

        const report = selectedInvestigation?.report || {};
        const findings = selectedInvestigation?.findings || {};
        const summary = report?.ch0_executive_summary?.content;
        const reportFile = findings?.report_file;
        const reportLink = reportFile ? `/api/investigations/${selectedInvestigation.id}/report/file` : null;

        const findingsItems = [
            ['Goal Achieved', findings?.goal_achieved ?? 'N/A'],
            ['Termination Reason', findings?.termination_reason ?? 'N/A'],
            ['Last Harvest Summary', findings?.last_harvest_summary ?? 'N/A'],
            ['Completed At', findings?.completed_at ?? 'N/A'],
            ['Report File', reportFile ? reportFile : 'Not available'],
        ];

        return (
            <div style={{ background: '#111827', border: '1px solid #334155', borderRadius: '12px', padding: '16px', marginBottom: '16px', overflow: 'hidden' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px', marginBottom: '12px', alignItems: 'flex-start' }}>
                    <div>
                        <div style={{ fontSize: '16px', fontWeight: '700', color: '#f8fafc' }}>Final Investigation Report</div>
                        <div style={{ marginTop: '6px', fontSize: '13px', color: '#94a3b8' }}>Sealed report content and findings for this completed investigation.</div>
                    </div>
                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                        {reportLink && (
                            <a
                                href={reportLink}
                                target="_blank"
                                rel="noreferrer"
                                style={{
                                    padding: '10px 16px', background: '#2563eb', color: 'white', borderRadius: '10px', textDecoration: 'none', fontWeight: 700,
                                }}
                            >
                                Download Report
                            </a>
                        )}
                        {summary && (
                            <button
                                onClick={downloadSummary}
                                type="button"
                                style={{
                                    padding: '10px 16px', background: '#047857', color: 'white', borderRadius: '10px', border: 'none', fontWeight: 700, cursor: 'pointer'
                                }}
                            >
                                Export Summary
                            </button>
                        )}
                        {!reportLink && !summary && (
                            <span style={{ padding: '10px 16px', background: '#334155', color: '#94a3b8', borderRadius: '10px', fontSize: '12px' }}>
                                No downloadable report available
                            </span>
                        )}
                    </div>
                </div>

                {summary ? (
                    <div style={{ padding: '14px', background: '#0f172a', borderRadius: '10px', color: '#cbd5e1', lineHeight: '1.6', fontSize: '13px', whiteSpace: 'pre-wrap' }}>
                        {summary}
                    </div>
                ) : (
                    <div style={{ padding: '14px', background: '#0f172a', borderRadius: '10px', color: '#94a3b8', fontSize: '13px' }}>
                        Executive summary not available for this investigation.
                    </div>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginTop: '16px' }}>
                    {findingsItems.map(([label, value]) => (
                        <div key={label} style={{ background: '#0f172a', border: '1px solid #1e293b', borderRadius: '10px', padding: '12px' }}>
                            <div style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '6px' }}>{label}</div>
                            <div style={{ fontSize: '14px', color: '#f8fafc', wordBreak: 'break-word' }}>{String(value)}</div>
                        </div>
                    ))}
                </div>
            </div>
        );
    };

    const handleStart = async (e) => {
        e.preventDefault();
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

    const handlePauseResume = async (inv) => {
        try {
            if (inv.status === 'ACTIVE') await api.pauseInvestigation(inv.id);
            else if (inv.status === 'PAUSED') await api.resumeInvestigation(inv.id);
            await fetchInvestigations();
            if (selectedInvId === inv.id) {
                await fetchInvestigation(inv.id);
            }
        } catch (err) {
            console.error(err);
        }
    };

    const handleDelete = async (id) => {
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

    const getStatusColor = (status) => {
        switch (status) {
            case 'ACTIVE': return 'text-emerald-400 bg-emerald-400/10 border-emerald-400/20';
            case 'PAUSED': return 'text-amber-400 bg-amber-400/10 border-amber-400/20';
            case 'COMPLETED': return 'text-blue-400 bg-blue-400/10 border-blue-400/20';
            case 'FAILED': return 'text-red-400 bg-red-400/10 border-red-400/20';
            default: return 'text-gray-400 bg-gray-400/10 border-gray-400/20';
        }
    };

    return (
        <div className="investigation-workspace" style={{ padding: '24px', maxWidth: '1400px', margin: '0 auto', display: 'flex', gap: '24px', height: '100%', minHeight: 0 }}>
            
            {/* Left Panel: Investigations List */}
            <div className="case-list-panel" style={{ flex: '1', display: 'flex', flexDirection: 'column', gap: '16px', minWidth: '400px', minHeight: 0 }}>
                <div className="case-list-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <h2 style={{ fontSize: '24px', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <FolderSearch size={22} /> Investigations
                    </h2>
                    {canWrite && <button 
                        onClick={() => setShowNewModal(true)}
                        className="btn btn-primary"
                    >
                        <Plus size={16} /> New case
                    </button>}
                </div>
                <p className="workspace-caption">Project members can access these cases. Set a subject and question, collect sources and case material, then triage leads and review evidence.</p>

                {error && <div role="alert" className="notice notice-error">{error}</div>}

                <div className="case-list" style={{ display: 'flex', flexDirection: 'column', gap: '12px', overflowY: 'auto' }}>
                    {loading ? (
                        <div className="empty-panel">Loading investigations…</div>
                    ) : investigations.length === 0 ? (
                        <div className="empty-panel">
                            <Crosshair size={30} />
                            <h3>No investigations yet</h3>
                            <p>Investigate an organization, its connected people, and related events. Add source material, follow leads, review conflicting claims, and draft a referenced case report.</p>
                        </div>
                    ) : investigations.map(inv => (
                        <div 
                            key={inv.id} 
                            onClick={() => selectInvestigation(inv)}
                            className={`case-card ${Number(selectedInvId) === Number(inv.id) ? 'selected' : ''}`}
                            role="button"
                            tabIndex={0}
                            onKeyDown={event => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    selectInvestigation(inv);
                                }
                            }}
                            style={{ 
                                padding: '16px', background: selectedInvId === inv.id ? '#1e293b' : '#0f172a', 
                                borderRadius: '12px', border: `1px solid ${selectedInvId === inv.id ? '#3b82f6' : '#1e293b'}`,
                                cursor: 'pointer', transition: 'all 0.2s'
                            }}
                        >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '12px' }}>
                                <div>
                                    <div>
                                        <div className="case-card-title" style={{ fontWeight: 'bold', fontSize: '16px', color: '#f8fafc' }}>{inv.target}</div>
                                        <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                            <Target size={12} /> {inv.goal_type}
                                        </div>
                                        {inv.last_summary && (
                                            <div style={{ marginTop: '8px', fontSize: '12px', color: '#cbd5e1', lineHeight: '1.4' }}>
                                                {inv.last_summary.length > 120 ? `${inv.last_summary.slice(0, 117)}...` : inv.last_summary}
                                            </div>
                                        )}
                                    </div>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span className={`case-status ${getStatusColor(inv.status)}`} style={{ padding: '4px 8px', borderRadius: '9999px', fontSize: '11px', fontWeight: 'bold' }}>
                                        {inv.status}
                                    </span>
                                </div>
                            </div>
                            
                            <div style={{ display: 'flex', gap: '16px', fontSize: '13px', color: '#cbd5e1' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <List size={14} color="#64748b" /> {inv.leads_explored} / {inv.max_leads} Explored
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <Activity size={14} color="#64748b" /> {inv.pending_leads} Pending
                                </div>
                            </div>

                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '12px', borderTop: '1px solid #1e293b', paddingTop: '12px' }}>
                                {canWrite && (inv.status === 'ACTIVE' || inv.status === 'PAUSED') && (
                                    <button 
                                        onClick={(e) => { e.stopPropagation(); handlePauseResume(inv); }}
                                        style={{ background: 'transparent', border: '1px solid #334155', color: '#cbd5e1', padding: '6px 12px', borderRadius: '6px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}
                                    >
                                        {inv.status === 'ACTIVE' ? <><Pause size={14} /> Pause</> : <><Play size={14} /> Resume</>}
                                    </button>
                                )}
                                {canWrite && <button 
                                    onClick={(e) => { e.stopPropagation(); handleDelete(inv.id); }}
                                    style={{ background: 'transparent', border: '1px solid #334155', color: '#ef4444', padding: '6px 12px', borderRadius: '6px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px', fontSize: '12px' }}
                                >
                                    <Trash2 size={14} /> Delete
                                </button>}
                            </div>
                        </div>
                    ))}
                </div>
            </div>

            {/* Right Panel: Investigation Details & Leads */}
            <div className="case-detail-panel" style={{ flex: '2', background: '#0f172a', borderRadius: '12px', border: '1px solid #1e293b', display: 'flex', flexDirection: 'column', overflow: 'hidden', minHeight: 0 }}>
                {selectedInvId ? (
                    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1, overflow: 'hidden' }}>
                        <div className="case-detail-heading" style={{ padding: '20px', borderBottom: '1px solid #1e293b', background: '#1e293b' }}>
                            <div>
                                <h3 style={{ fontSize: '18px', fontWeight: 'bold' }}>Case workspace</h3>
                                <p style={{ color: '#94a3b8', fontSize: '13px', marginTop: '4px' }}>Evidence, leads, reports, and graph stay with this investigation.</p>
                            </div>
                            {canWrite && (
                                <button type="button" className="btn btn-primary" onClick={() => { setIntakeError(''); setShowEvidenceModal(true); }}>
                                    <Plus size={16} /> Add evidence
                                </button>
                            )}
                        </div>
                        <div style={{ flex: '1', display: 'flex', flexDirection: 'column', minHeight: 0, overflowY: 'auto', padding: '20px', gap: '16px' }}>
                            <div style={{ background: '#111827', border: '1px solid #1e293b', borderRadius: '12px', padding: '16px' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', gap: '16px', alignItems: 'flex-start' }}>
                                    <div>
                                        <div style={{ fontSize: '18px', fontWeight: '700', color: '#f8fafc' }}>
                                            {selectedInvestigation?.target || 'Investigation'}
                                        </div>
                                        {selectedInvestigation?.objective && (
                                            <div className="case-objective">{selectedInvestigation.objective}</div>
                                        )}
                                        <div style={{ marginTop: '8px', color: '#94a3b8', fontSize: '13px' }}>
                                            {{
                                                PROFILING: 'Subject research',
                                                EXHAUSTIVE_COLLECTION: 'Defined-category mapping',
                                                INFRASTRUCTURE: 'Infrastructure mapping',
                                                FINANCIAL: 'Financial flows',
                                            }[selectedInvestigation?.goal_type] || selectedInvestigation?.goal_type} · {selectedInvestigation?.status}
                                            {selectedInvestigation?.goal_achieved === 'true' && ' · Goal Achieved'}
                                        </div>
                                        {selectedInvestigation?.findings?.target_type && (
                                            <div style={{ marginTop: '6px', color: '#94a3b8', fontSize: '12px' }}>
                                                Primary subject: {selectedInvestigation.findings.target_type.replace('ORGANISATION', 'Organization').replace('QUESTION', 'Unspecified')}
                                                {' · '}
                                                {selectedInvestigation.findings.target_type_source === 'ANALYST'
                                                    ? 'Analyst-selected'
                                                    : 'Automated suggestion — confirm before relying'}
                                            </div>
                                        )}
                                    </div>
                                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                                        <div style={{ padding: '10px 14px', background: '#111827', border: '1px solid #334155', borderRadius: '10px', color: '#f8fafc' }}>
                                            <div style={{ fontSize: '12px', color: '#94a3b8' }}>Explored</div>
                                            <div style={{ fontSize: '16px', fontWeight: '700' }}>{selectedInvestigation?.leads_explored ?? 0}</div>
                                        </div>
                                        <div style={{ padding: '10px 14px', background: '#111827', border: '1px solid #334155', borderRadius: '10px', color: '#f8fafc' }}>
                                            <div style={{ fontSize: '12px', color: '#94a3b8' }}>Pending</div>
                                            <div style={{ fontSize: '16px', fontWeight: '700' }}>{selectedInvestigation?.pending_leads ?? 0}</div>
                                        </div>
                                        <div style={{ padding: '10px 14px', background: '#111827', border: '1px solid #334155', borderRadius: '10px', color: '#f8fafc' }}>
                                            <div style={{ fontSize: '12px', color: '#94a3b8' }}>Active Leads</div>
                                            <div style={{ fontSize: '16px', fontWeight: '700' }}>{selectedInvestigation?.active_leads ?? 0}</div>
                                        </div>
                                    </div>
                                </div>
                                {selectedInvestigation?.last_summary && (
                                    <div style={{ marginTop: '16px', color: '#cbd5e1', lineHeight: '1.6', fontSize: '13px' }}>
                                        <strong style={{ color: '#f8fafc' }}>Latest insight:</strong> {selectedInvestigation.last_summary}
                                    </div>
                                )}
                                {selectedInvestigation?.status === 'COMPLETED' && renderCompletedReport()}
                            </div>
                        </div>
                        {/* TAB BAR */}
                        <div style={{ display: 'flex', borderBottom: '1px solid #1e293b', background: '#0f172a', padding: '0 16px' }}>
                            <button
                                onClick={() => setActiveTab('overview')}
                                style={{ padding: '12px 16px', background: 'transparent', border: 'none', color: activeTab === 'overview' ? '#3b82f6' : '#94a3b8', borderBottom: activeTab === 'overview' ? '2px solid #3b82f6' : '2px solid transparent', cursor: 'pointer', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}
                            >
                                <List size={16} /> Overview & Leads
                            </button>
                            <button
                                onClick={() => setActiveTab('report')}
                                style={{ padding: '12px 16px', background: 'transparent', border: 'none', color: activeTab === 'report' ? '#3b82f6' : '#94a3b8', borderBottom: activeTab === 'report' ? '2px solid #3b82f6' : '2px solid transparent', cursor: 'pointer', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}
                            >
                                <BookOpen size={16} /> Live Report
                            </button>
                            <button
                                onClick={() => setActiveTab('evidence')}
                                style={{ padding: '12px 16px', background: 'transparent', border: 'none', color: activeTab === 'evidence' ? '#3b82f6' : '#94a3b8', borderBottom: activeTab === 'evidence' ? '2px solid #3b82f6' : '2px solid transparent', cursor: 'pointer', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}
                            >
                                <BookOpen size={16} /> Evidence Ledger
                            </button>
                            <button
                                onClick={() => setActiveTab('graph')}
                                style={{ padding: '12px 16px', background: 'transparent', border: 'none', color: activeTab === 'graph' ? '#3b82f6' : '#94a3b8', borderBottom: activeTab === 'graph' ? '2px solid #3b82f6' : '2px solid transparent', cursor: 'pointer', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}
                            >
                                <Network size={16} /> Network Graph
                            </button>
                        </div>
                        
                        {/* TAB CONTENT */}
                        <div style={{ background: '#111827', padding: '16px', minHeight: 0, flex: 1, overflowY: 'auto' }}>
                            {activeTab === 'overview' && (
                                <>
                            {leadsLoading ? (
                                <div style={{ color: '#94a3b8' }}>Loading leads...</div>
                            ) : leads.length === 0 ? (
                                <div style={{ color: '#64748b' }}>No leads generated yet.</div>
                            ) : (
                                <div style={{ overflowX: 'auto' }}>
                                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px' }}>
                                        <thead>
                                            <tr style={{ color: '#94a3b8', borderBottom: '1px solid #334155', textAlign: 'left' }}>
                                                <th style={{ padding: '12px 8px' }}>Entity</th>
                                                <th style={{ padding: '12px 8px' }}>Type</th>
                                                <th style={{ padding: '12px 8px' }}>Status</th>
                                                <th style={{ padding: '12px 8px' }}>Priority</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {leads.map(lead => (
                                                <tr key={lead.id} style={{ borderBottom: '1px solid #1e293b' }}>
                                                    <td style={{ padding: '12px 8px', color: '#f8fafc', fontWeight: '500' }}>{lead.entity_name}</td>
                                                    <td style={{ padding: '12px 8px', color: '#94a3b8' }}>{lead.lead_type}</td>
                                                    <td style={{ padding: '12px 8px' }}>
                                                        <span style={{ 
                                                            fontSize: '11px', padding: '4px 8px', borderRadius: '4px',
                                                            background: lead.status === 'EXPLORED' ? 'rgba(16, 185, 129, 0.1)' : 
                                                                      lead.status === 'CLAIMED' ? 'rgba(59, 130, 246, 0.1)' : 'rgba(255, 255, 255, 0.05)',
                                                            color: lead.status === 'EXPLORED' ? '#34d399' : 
                                                                  lead.status === 'CLAIMED' ? '#60a5fa' : '#94a3b8'
                                                        }}>
                                                            {lead.status}
                                                        </span>
                                                    </td>
                                                    <td style={{ padding: '12px 8px', color: '#cbd5e1' }}>{lead.priority}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            )}
                                </>
                            )}
                            {activeTab === 'report' && (
                                <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, background: '#0f172a', borderRadius: '12px', border: '1px solid #1e293b', overflow: 'hidden' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '16px 18px', borderBottom: '1px solid #1e293b', background: 'rgba(15, 23, 42, 0.96)', position: 'sticky', top: 0, zIndex: 5 }}>
                                        <div>
                                            <div style={{ fontSize: '15px', fontWeight: 700, color: '#f8fafc' }}>Investigation Report</div>
                                            <div style={{ fontSize: '12px', color: '#94a3b8', marginTop: '2px' }}>Structured investigation report with source references</div>
                                        </div>
                                        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                            <button
                                                type="button"
                                                onClick={downloadReport}
                                                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 12px', borderRadius: '8px', border: '1px solid #334155', background: '#1d4ed8', color: '#fff', cursor: 'pointer', fontWeight: 600 }}
                                            >
                                                <Download size={14} /> Download Report
                                            </button>
                                            {selectedInvestigation?.report?.ch0_executive_summary?.content && (
                                                <button
                                                    type="button"
                                                    onClick={downloadSummary}
                                                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '8px 12px', borderRadius: '8px', border: '1px solid #334155', background: '#047857', color: '#fff', cursor: 'pointer', fontWeight: 600 }}
                                                >
                                                    <Download size={14} /> Export Summary
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '20px 22px 32px' }}>
                                        {selectedInvestigation?.report ? (
                                            <ArticleRenderer 
                                                articleObj={{ 
                                                    article: selectedInvestigation.report, 
                                                    references: selectedInvestigation.report._references || [] 
                                                }} 
                                            />
                                        ) : (
                                            <div style={{ color: '#64748b', textAlign: 'center', padding: '40px' }}>
                                                No investigation report is available yet.
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}
                            {activeTab === 'evidence' && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '18px', color: '#cbd5e1' }}>
                                    {evidenceError && (
                                        <div role="alert" style={{ padding: '10px 12px', borderRadius: '8px', background: '#451a1a', color: '#fecaca' }}>
                                            {evidenceError}
                                        </div>
                                    )}
                                    {evidenceLoading ? (
                                        <div style={{ color: '#94a3b8' }}>Loading evidence ledger...</div>
                                    ) : (
                                        <>
                                            <section className="case-material-section">
                                                <div className="case-section-heading">
                                                    <div>
                                                        <h3>Case material</h3>
                                                        <p>Sources and files collected for this investigation.</p>
                                                    </div>
                                                    {canWrite && (
                                                        <button type="button" className="btn btn-secondary" onClick={() => setShowEvidenceModal(true)}>
                                                            <Plus size={15} /> Add evidence
                                                        </button>
                                                    )}
                                                </div>
                                                {intakeSuccess && <div role="status" className="notice notice-success">{intakeSuccess}</div>}
                                                {[
                                                    ...(ingestQueue.pending_scrape || []).map(item => ({
                                                        id: `url-${item.id}`,
                                                        title: item.metadata?.label || item.url,
                                                        url: item.url,
                                                        status: 'QUEUED',
                                                        date: item.ingested_at,
                                                    })),
                                                    ...((ingestQueue.articles?.items || []).map(item => ({
                                                        id: `article-${item.id}`,
                                                        title: item.title || item.url,
                                                        url: item.url,
                                                        status: item.status,
                                                        date: item.scraped_at,
                                                    }))),
                                                ].length ? (
                                                    <div className="case-material-list">
                                                        {[
                                                            ...(ingestQueue.pending_scrape || []).map(item => ({
                                                                id: `url-${item.id}`,
                                                                title: item.metadata?.label || item.url,
                                                                url: item.url,
                                                                status: 'QUEUED',
                                                                date: item.ingested_at,
                                                            })),
                                                            ...((ingestQueue.articles?.items || []).map(item => ({
                                                                id: `article-${item.id}`,
                                                                title: item.title || item.url,
                                                                url: item.url,
                                                                status: item.status,
                                                                date: item.scraped_at,
                                                            }))),
                                                        ].map(item => (
                                                            <div key={item.id} className="case-material-row">
                                                                <FileText size={17} />
                                                                <div className="case-material-copy">
                                                                    <strong>{item.title}</strong>
                                                                    <span>{item.url}</span>
                                                                </div>
                                                                <span className="material-status">{String(item.status).replace(/_/g, ' ')}</span>
                                                            </div>
                                                        ))}
                                                    </div>
                                                ) : (
                                                    <div className="empty-panel compact">
                                                        <p>No source material yet. Add a URL, note, or document to begin.</p>
                                                    </div>
                                                )}
                                            </section>

                                            <section style={{ padding: '16px', border: '1px solid #334155', borderRadius: '10px', background: '#0f172a' }}>
                                                <h3 style={{ margin: '0 0 6px', color: '#f8fafc' }}>Anchor-path assessment</h3>
                                                <div style={{ fontSize: '12px', color: '#fbbf24', marginBottom: '12px' }}>
                                                    The support index is not a calibrated probability. Only reviewed source classifications establish typed anchors; path counts use bounded greedy search and are not guaranteed maxima.
                                                </div>
                                                {selectedInvestigation?.findings?.evidence_assessment ? (
                                                    <div style={{ display: 'flex', gap: '18px', flexWrap: 'wrap', fontSize: '13px' }}>
                                                        <span>Strength: <strong>{selectedInvestigation.findings.evidence_assessment.strength}</strong></span>
                                                        <span>Hard-anchor paths: <strong>{selectedInvestigation.findings.evidence_assessment.hard_anchor_path_count}</strong></span>
                                                        <span>Soft-anchor paths: <strong>{selectedInvestigation.findings.evidence_assessment.soft_anchor_path_count}</strong></span>
                                                        <span>Support index: <strong>{selectedInvestigation.findings.evidence_assessment.support_index}</strong></span>
                                                        <span>Search truncated: <strong>{String(selectedInvestigation.findings.evidence_assessment.path_search_truncated)}</strong></span>
                                                    </div>
                                                ) : (
                                                    <div style={{ fontSize: '13px', color: '#94a3b8' }}>No path assessment has been recorded yet.</div>
                                                )}
                                            </section>

                                            <section style={{ padding: '16px', border: '1px solid #334155', borderRadius: '10px', background: '#0f172a' }}>
                                                <h3 style={{ margin: '0 0 5px', color: '#f8fafc' }}>Source classification</h3>
                                                <p className="source-classification-note">
                                                    {canManageSharedSources
                                                        ? 'Shared source reference data.'
                                                        : 'Shared source reference data is managed by workspace administrators.'}
                                                </p>
                                                {evidenceSources.length === 0 ? (
                                                    <div style={{ color: '#94a3b8', fontSize: '13px' }}>No sources are attached to this investigation.</div>
                                                ) : evidenceSources.map(source => {
                                                    const draft = sourceDrafts[source.id] || {};
                                                    return (
                                                        <div key={source.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(160px, 1fr) 130px 130px minmax(160px, 1fr) auto', gap: '8px', alignItems: 'center', padding: '10px 0', borderTop: '1px solid #1e293b' }}>
                                                            <div style={{ minWidth: 0 }}>
                                                                <div style={{ color: '#f8fafc', overflow: 'hidden', textOverflow: 'ellipsis' }}>{source.name}</div>
                                                                <div style={{ color: '#64748b', fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis' }}>{source.domain} · {source.classification_reviewed ? 'reviewed' : 'unreviewed'}</div>
                                                            </div>
                                                            <input
                                                                aria-label={`Source type for ${source.name}`}
                                                                value={draft.source_type ?? source.source_type ?? 'UNKNOWN'}
                                                                onChange={event => setSourceDrafts(current => ({ ...current, [source.id]: { ...current[source.id], source_type: event.target.value.toUpperCase() } }))}
                                                                placeholder="Source type"
                                                                disabled={!canManageSharedSources}
                                                                style={{ minWidth: 0, padding: '7px', border: '1px solid #334155', borderRadius: '6px', background: '#111827', color: '#f8fafc' }}
                                                            />
                                                            <select
                                                                aria-label={`Anchor type for ${source.name}`}
                                                                value={draft.anchor_type ?? source.anchor_type ?? 'NONE'}
                                                                onChange={event => setSourceDrafts(current => ({ ...current, [source.id]: { ...current[source.id], anchor_type: event.target.value } }))}
                                                                disabled={!canManageSharedSources}
                                                                style={{ padding: '7px', border: '1px solid #334155', borderRadius: '6px', background: '#111827', color: '#f8fafc' }}
                                                            >
                                                                {['NONE', 'SOFT', 'REGULATOR', 'COURT', 'REGISTRY'].map(type => <option key={type} value={type}>{type}</option>)}
                                                            </select>
                                                            <input
                                                                aria-label={`Shared origin key for ${source.name}`}
                                                                value={draft.source_origin_key ?? source.source_origin_key ?? ''}
                                                                onChange={event => setSourceDrafts(current => ({ ...current, [source.id]: { ...current[source.id], source_origin_key: event.target.value } }))}
                                                                placeholder="Shared-origin key (optional)"
                                                                disabled={!canManageSharedSources}
                                                                style={{ minWidth: 0, padding: '7px', border: '1px solid #334155', borderRadius: '6px', background: '#111827', color: '#f8fafc' }}
                                                            />
                                                            {canManageSharedSources && (
                                                                <button type="button" onClick={() => saveSourceClassification(source)} style={{ padding: '7px 10px', border: '1px solid #334155', borderRadius: '6px', background: '#1d4ed8', color: '#fff', cursor: 'pointer' }}>Save</button>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </section>

                                            <section style={{ padding: '16px', border: '1px solid #334155', borderRadius: '10px', background: '#0f172a' }}>
                                                <h3 style={{ margin: '0 0 12px', color: '#f8fafc' }}>Pre-registered predictions</h3>
                                                {evidenceLedger.predictions?.length ? evidenceLedger.predictions.map(prediction => {
                                                    const draft = verificationDrafts[prediction.id] || {};
                                                    const laterSearches = (evidenceLedger.searches || []).filter(search =>
                                                        search.status === 'COMPLETED' && new Date(search.started_at) > new Date(prediction.registered_at)
                                                    );
                                                    return (
                                                        <div key={prediction.id} style={{ padding: '12px 0', borderTop: '1px solid #1e293b' }}>
                                                            <div style={{ color: '#f8fafc', fontWeight: 600 }}>{prediction.prediction}</div>
                                                            <div style={{ margin: '5px 0 10px', fontSize: '12px', color: '#94a3b8' }}>Plan: {prediction.verification_plan} · Status: {prediction.status}</div>
                                                            {prediction.status === 'REGISTERED' && (
                                                                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 1fr) 140px minmax(180px, 1fr) auto', gap: '8px' }}>
                                                                    <select
                                                                        aria-label="Later completed verification search"
                                                                        value={draft.verification_search_id ?? ''}
                                                                        onChange={event => setVerificationDrafts(current => ({ ...current, [prediction.id]: { ...current[prediction.id], verification_search_id: event.target.value } }))}
                                                                        style={{ minWidth: 0, padding: '7px', border: '1px solid #334155', borderRadius: '6px', background: '#111827', color: '#f8fafc' }}
                                                                    >
                                                                        <option value="">Select later completed search</option>
                                                                        {laterSearches.map(search => <option key={search.id} value={search.id}>{search.query}</option>)}
                                                                    </select>
                                                                    <select
                                                                        aria-label="Prediction outcome"
                                                                        value={draft.status || 'INCONCLUSIVE'}
                                                                        onChange={event => setVerificationDrafts(current => ({ ...current, [prediction.id]: { ...current[prediction.id], status: event.target.value } }))}
                                                                        style={{ padding: '7px', border: '1px solid #334155', borderRadius: '6px', background: '#111827', color: '#f8fafc' }}
                                                                    >
                                                                        {['CONFIRMED', 'REFUTED', 'INCONCLUSIVE'].map(status => <option key={status} value={status}>{status}</option>)}
                                                                    </select>
                                                                    <input
                                                                        aria-label="Prediction verification notes"
                                                                        value={draft.outcome_notes || ''}
                                                                        onChange={event => setVerificationDrafts(current => ({ ...current, [prediction.id]: { ...current[prediction.id], outcome_notes: event.target.value } }))}
                                                                        placeholder="Outcome notes"
                                                                        style={{ minWidth: 0, padding: '7px', border: '1px solid #334155', borderRadius: '6px', background: '#111827', color: '#f8fafc' }}
                                                                    />
                                                                    <button type="button" onClick={() => verifyPrediction(prediction)} disabled={!draft.verification_search_id || !draft.outcome_notes?.trim()} style={{ padding: '7px 10px', border: '1px solid #334155', borderRadius: '6px', background: '#047857', color: '#fff', cursor: 'pointer' }}>Record</button>
                                                                </div>
                                                            )}
                                                            {prediction.outcome_notes && <div style={{ marginTop: '8px', fontSize: '12px' }}>Outcome: {prediction.outcome_notes}</div>}
                                                        </div>
                                                    );
                                                }) : <div style={{ color: '#94a3b8', fontSize: '13px' }}>No predictions have been registered.</div>}
                                            </section>

                                            <section style={{ padding: '16px', border: '1px solid #334155', borderRadius: '10px', background: '#0f172a' }}>
                                                <h3 style={{ margin: '0 0 12px', color: '#f8fafc' }}>Search log</h3>
                                                {evidenceLedger.searches?.length ? evidenceLedger.searches.map(search => (
                                                    <div key={search.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(180px, 1fr) 90px 90px 100px', gap: '10px', padding: '8px 0', borderTop: '1px solid #1e293b', fontSize: '12px' }}>
                                                        <span>{search.query}</span>
                                                        <span>{search.status}</span>
                                                        <span>{search.result_count ?? '—'} results</span>
                                                        <span>{search.attached_url_count ?? '—'} attached</span>
                                                    </div>
                                                )) : <div style={{ color: '#94a3b8', fontSize: '13px' }}>No searches have been logged.</div>}
                                            </section>
                                        </>
                                    )}
                                </div>
                            )}
                            {activeTab === 'graph' && (
                                <div style={{ height: '100%', display: 'flex', flexDirection: 'column', gap: '12px', background: '#0f172a', borderRadius: '12px', border: '1px solid #1e293b', overflow: 'hidden' }}>
                                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center', padding: '12px 14px', borderBottom: '1px solid #1e293b', background: 'rgba(15, 23, 42, 0.95)' }}>
                                        <input
                                            value={graphQuery}
                                            onChange={(e) => setGraphQuery(e.target.value)}
                                            placeholder="Search entity or investigation target"
                                            style={{ flex: 1, padding: '9px 12px', borderRadius: '8px', border: '1px solid #334155', background: '#111827', color: '#f8fafc' }}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => fetchGraph(graphQuery || selectedInvestigation?.target)}
                                            style={{ padding: '9px 12px', borderRadius: '8px', border: '1px solid #334155', background: '#2563eb', color: '#fff', cursor: 'pointer', fontWeight: 600 }}
                                        >
                                            Query Graph
                                        </button>
                                    </div>
                                    {graphError ? (
                                        <div style={{ padding: '16px', color: '#fca5a5' }}>{graphError}</div>
                                    ) : graphLoading ? (
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#94a3b8' }}>Loading Graph...</div>
                                    ) : graphElements.length === 0 ? (
                                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#64748b' }}>No graph data found for {graphQuery || selectedInvestigation?.target}</div>
                                    ) : (
                                        <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
                                            <CytoscapeComponent
                                                elements={CytoscapeComponent.normalizeElements(graphElements)}
                                                style={{ width: '100%', height: '100%' }}
                                                stylesheet={CY_STYLE}
                                                layout={{ name: 'fcose', animate: false, nodeRepulsion: 4500 }}
                                                cy={(cy) => { cyRef.current = cy; }}
                                            />
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                ) : (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#64748b' }}>
                        Select an investigation to view details
                    </div>
                )}
            </div>

            {showEvidenceModal && selectedInvId && (
                <div className="modal-backdrop" onMouseDown={event => {
                    if (event.target === event.currentTarget && !intakeSubmitting) setShowEvidenceModal(false);
                }}>
                    <section className="workspace-modal" role="dialog" aria-modal="true" aria-labelledby="evidence-modal-title">
                        <div className="modal-heading">
                            <div>
                                <span className="eyebrow">Investigation evidence</span>
                                <h2 id="evidence-modal-title">Add material</h2>
                            </div>
                            <button type="button" className="icon-button" aria-label="Close" onClick={() => setShowEvidenceModal(false)} disabled={intakeSubmitting}>
                                <X size={18} />
                            </button>
                        </div>
                        <div className="intake-tabs" role="tablist" aria-label="Evidence type">
                            {[
                                { id: 'url', label: 'Web source', icon: <Link2 size={15} /> },
                                { id: 'note', label: 'Analyst note', icon: <FileText size={15} /> },
                                { id: 'files', label: 'Documents', icon: <Upload size={15} /> },
                            ].map(option => (
                                <button
                                    key={option.id}
                                    type="button"
                                    role="tab"
                                    aria-selected={evidenceType === option.id}
                                    className={`intake-tab ${evidenceType === option.id ? 'active' : ''}`}
                                    onClick={() => { setEvidenceType(option.id); setIntakeError(''); }}
                                >
                                    {option.icon}{option.label}
                                </button>
                            ))}
                        </div>
                        <form onSubmit={handleAddEvidence} className="workspace-form">
                            {evidenceType === 'url' && (
                                <>
                                    <label>
                                        Source URL
                                        <input type="url" required value={evidenceUrl} onChange={event => setEvidenceUrl(event.target.value)} placeholder="https://…" autoFocus />
                                    </label>
                                    <label>
                                        Label <span className="field-optional">Optional</span>
                                        <input value={evidenceTitle} onChange={event => setEvidenceTitle(event.target.value)} placeholder="Why this source matters" />
                                    </label>
                                </>
                            )}
                            {evidenceType === 'note' && (
                                <>
                                    <label>
                                        Note title
                                        <input required value={evidenceTitle} onChange={event => setEvidenceTitle(event.target.value)} placeholder="Interview notes, lead, or observation" autoFocus />
                                    </label>
                                    <label>
                                        Note
                                        <textarea required minLength={50} rows={7} value={evidenceText} onChange={event => setEvidenceText(event.target.value)} placeholder="Record the information and its context. Minimum 50 characters." />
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
                                        onChange={event => setEvidenceFiles(Array.from(event.target.files || []))}
                                    />
                                    <span className="field-hint">PDF, TXT, CSV, DOC, DOCX, PPTX, XLSX, ODT, ODP, ODS, Markdown, or JSON. Up to 10 files, 50 MB each.</span>
                                </label>
                            )}
                            {intakeError && <div role="alert" className="notice notice-error">{intakeError}</div>}
                            <div className="modal-actions">
                                <button type="button" className="btn btn-secondary" onClick={() => setShowEvidenceModal(false)} disabled={intakeSubmitting}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={intakeSubmitting || (evidenceType === 'files' && evidenceFiles.length > 10)}>
                                    {intakeSubmitting ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}
                                    {intakeSubmitting ? 'Adding…' : 'Add to case'}
                                </button>
                            </div>
                        </form>
                    </section>
                </div>
            )}

            {/* New Investigation Modal */}
            {showDownloadOptions && (
                <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 120 }}>
                    <div style={{ background: '#0f172a', padding: '24px', borderRadius: '12px', width: '420px', border: '1px solid #1e293b', boxShadow: '0 12px 40px rgba(0,0,0,0.4)' }}>
                        <div style={{ fontSize: '18px', fontWeight: 'bold', color: '#f8fafc', marginBottom: '10px' }}>Download PDF Options</div>
                        <div style={{ color: '#cbd5e1', fontSize: '14px', lineHeight: '1.6', marginBottom: '18px' }}>
                            Choose whether to include the final references chapter in the exported PDF. The default is to omit references.
                        </div>
                        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                            <button
                                type="button"
                                onClick={() => { setShowDownloadOptions(false); performDownloadReport(false); }}
                                style={{ padding: '10px 14px', borderRadius: '8px', border: '1px solid #334155', background: '#1d4ed8', color: '#fff', cursor: 'pointer', fontWeight: '700' }}
                            >
                                Download without references
                            </button>
                            <button
                                type="button"
                                onClick={() => { setShowDownloadOptions(false); performDownloadReport(true); }}
                                style={{ padding: '10px 14px', borderRadius: '8px', border: '1px solid #334155', background: '#0f172a', color: '#f8fafc', cursor: 'pointer', fontWeight: '600' }}
                            >
                                Include references
                            </button>
                        </div>
                        <button
                            type="button"
                            onClick={() => setShowDownloadOptions(false)}
                            style={{ marginTop: '16px', background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: 0 }}
                        >
                            Cancel
                        </button>
                    </div>
                </div>
            )}

            {canWrite && showNewModal && (
                <div className="modal-backdrop">
                    <div className="workspace-modal" role="dialog" aria-modal="true" aria-labelledby="new-investigation-title">
                        <div className="modal-heading">
                            <div>
                                <span className="eyebrow">New case</span>
                                <h2 id="new-investigation-title">Define the investigation</h2>
                            </div>
                            <button type="button" className="icon-button" aria-label="Close" onClick={() => setShowNewModal(false)}><X size={18}/></button>
                        </div>
                        <form onSubmit={handleStart} className="workspace-form">
                            <label>
                                Case subject
                                <input type="text" value={target} onChange={e => setTarget(e.target.value)} placeholder="Organization, person, event, or identifier" required autoFocus />
                            </label>
                            <label>
                                Primary subject type <span className="field-optional">Optional</span>
                                <select value={targetTypeHint} onChange={e => setTargetTypeHint(e.target.value)}>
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
                                <textarea value={objective} onChange={e => setObjective(e.target.value)} placeholder="What do you need to establish about the subject or its connections?" rows={3} required />
                            </label>
                            <label>
                                Investigation type
                                <select value={goalType} onChange={e => setGoalType(e.target.value)}>
                                    <option value="PROFILING">Subject research</option>
                                    <option value="EXHAUSTIVE_COLLECTION">Map a defined category</option>
                                    <option value="INFRASTRUCTURE">Map technical infrastructure</option>
                                    <option value="FINANCIAL">Trace financial relationships</option>
                                </select>
                            </label>
                            <label>
                                Maximum leads <span className="field-optional">Optional</span>
                                <input type="number" min="1" max="5000" value={maxLeads} onChange={e => setMaxLeads(e.target.value)} />
                            </label>
                            <div className="case-paused-note"><ShieldCheck size={16} /> Case access is limited to project members. New cases start paused; add sources or start lead discovery when ready.</div>
                            {createError && <div role="alert" className="notice notice-error">{createError}</div>}
                            <div className="modal-actions">
                                <button type="button" className="btn btn-secondary" onClick={() => setShowNewModal(false)} disabled={creating}>Cancel</button>
                                <button type="submit" className="btn btn-primary" disabled={creating}>
                                    {creating ? <LoaderCircle size={16} className="spin" /> : <Plus size={16} />}
                                    {creating ? 'Creating…' : 'Create investigation'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

export default Investigations;
