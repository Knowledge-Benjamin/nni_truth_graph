import React, { useState, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import CytoscapeComponent from 'react-cytoscapejs';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import {
    ChevronLeft, ExternalLink, Eye, EyeOff, LoaderCircle,
    Network, RefreshCcw, Search, ShieldCheck, Sparkles, X,
} from 'lucide-react';
import { api, apiBase } from '../api';

cytoscape.use(fcose);

const COLORS = {
    entityFocal:        '#2867c7',
    entityFocalBorder:  '#93c5fd',
    entityLinked:       '#10b981',
    entityLinkedBorder: '#6ee7b7',
    claimActive:        '#1d1d1f',
    claimDisputed:      '#a76e14',
    claimSuperseded:    '#858992',
    claimRetracted:     '#b94a48',
    evidence:           '#8b5cf6',
    edge:               '#c9cdd5',
};

const CY_STYLE = [
    { selector: 'node[type="Entity"][role="focal"]',  style: { width: 80, height: 80, shape: 'ellipse', 'background-color': COLORS.entityFocal, 'border-width': 4, 'border-color': COLORS.entityFocalBorder, label: 'data(label)', color: '#fff', 'font-size': 13, 'font-weight': 700, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 70 } },
    { selector: 'node[type="Entity"]',               style: { width: 50, height: 50, shape: 'ellipse', 'background-color': COLORS.entityLinked, 'border-width': 2, 'border-color': COLORS.entityLinkedBorder, label: 'data(label)', color: '#fff', 'font-size': 11, 'text-valign': 'center', 'text-halign': 'center', 'text-wrap': 'wrap', 'text-max-width': 46 } },
    { selector: 'node[type="Claim"][lifecycle="ACTIVE"]',      style: { width: 120, height: 28, shape: 'round-rectangle', 'background-color': COLORS.claimActive, label: 'data(label)', color: '#fff', 'font-size': 9, 'text-valign': 'center', 'text-wrap': 'wrap', 'text-max-width': 110 } },
    { selector: 'node[type="Claim"][lifecycle="DISPUTED"]',    style: { width: 120, height: 28, shape: 'round-rectangle', 'background-color': COLORS.claimDisputed, label: 'data(label)', color: '#fff', 'font-size': 9, 'text-valign': 'center', 'text-wrap': 'wrap', 'text-max-width': 110 } },
    { selector: 'node[type="Claim"][lifecycle="SUPERSEDED"]',  style: { width: 120, height: 24, shape: 'round-rectangle', 'background-color': COLORS.claimSuperseded, label: 'data(label)', color: '#fff', 'font-size': 9, 'text-valign': 'center', 'text-wrap': 'wrap', 'text-max-width': 110 } },
    { selector: 'node[type="Claim"][lifecycle="RETRACTED"]',   style: { width: 120, height: 24, shape: 'round-rectangle', 'background-color': COLORS.claimRetracted, label: 'data(label)', color: '#fff', 'font-size': 9, 'text-valign': 'center', 'text-wrap': 'wrap', 'text-max-width': 110 } },
    { selector: 'node[type="Evidence"]',             style: { width: 14, height: 14, shape: 'diamond', 'background-color': COLORS.evidence } },
    { selector: 'edge',                              style: { width: 1.5, 'line-color': COLORS.edge, 'target-arrow-color': COLORS.edge, 'target-arrow-shape': 'triangle', 'curve-style': 'bezier' } },
    { selector: 'edge[type="CONTRADICTS"]',          style: { 'line-color': '#b94a48', 'target-arrow-color': '#b94a48', 'line-style': 'dashed', width: 2 } },
    { selector: 'edge[type="SUPERSEDES"]',           style: { 'line-color': '#2867c7', 'target-arrow-color': '#2867c7', width: 1.5 } },
    { selector: 'edge[type="CORROBORATES"]',         style: { 'line-color': '#10b981', 'target-arrow-color': '#10b981', width: 1.5 } },
    { selector: 'node:selected',                     style: { 'border-width': 4, 'border-color': '#2867c7' } },
];

function buildElements(data) {
    const els = [];
    for (const n of (data?.nodes || [])) els.push({ data: n });
    for (const e of (data?.edges || [])) els.push({ data: e });
    return els;
}

export default function ExplorerPane() {
    const { slug, id: claimId } = useParams();
    const navigate = useNavigate();

    const [query, setQuery] = useState(slug ? decodeURIComponent(slug) : '');
    const [searchResults, setSearchResults] = useState([]);
    const [searching, setSearching] = useState(false);

    const [elements, setElements] = useState([]);
    const [graphLoading, setGraphLoading] = useState(false);
    const [focalName, setFocalName] = useState(slug ? decodeURIComponent(slug) : '');

    const [selectedNode, setSelectedNode] = useState(null);
    const [claimDetail, setClaimDetail] = useState(null);
    const [inspectorLoading, setInspectorLoading] = useState(false);

    const [showAll, setShowAll] = useState(false);

    const cyRef = useRef(null);

    const loadNeighborhood = useCallback(async (name) => {
        setGraphLoading(true);
        setSelectedNode(null);
        setClaimDetail(null);
        setFocalName(name);
        const invId = window.localStorage.getItem('selectedInvestigationId') || '';
        try {
            const data = await api.getNeighborhood(name, showAll, 80, 'investigation', invId);
            setElements(buildElements(data));
        } catch (e) {
            console.error('Neighborhood load failed:', e);
        } finally {
            setGraphLoading(false);
        }
    }, [showAll]);

    const handleSearch = async () => {
        if (!query.trim()) return;
        setSearching(true);
        try {
            const data = await api.search(query.trim());
            setSearchResults(Array.isArray(data) ? data : data?.results ?? []);
        } catch (e) {
            console.error('Search failed:', e);
        } finally {
            setSearching(false);
        }
    };

    const handleSelectResult = (result) => {
        setSearchResults([]);
        setQuery(result.name || result.subject || '');
        navigate(`/entity/${encodeURIComponent(result.name || result.subject || '')}`, { replace: true });
        loadNeighborhood(result.name || result.subject || '');
    };

    const handleNodeTap = useCallback(async (node) => {
        const data = node.data();
        setSelectedNode(data);
        setClaimDetail(null);
        if (data.type === 'Claim' && data.id) {
            setInspectorLoading(true);
            try {
                const detail = await api.getClaim(data.id);
                setClaimDetail(detail);
            } catch (e) {
                console.error('Claim fetch failed:', e);
            } finally {
                setInspectorLoading(false);
            }
        } else if (data.type === 'Entity' && data.label) {
            loadNeighborhood(data.label);
        }
    }, [loadNeighborhood]);

    // Load from URL params on mount
    React.useEffect(() => {
        if (slug) loadNeighborhood(decodeURIComponent(slug));
        else if (claimId) {
            api.getClaim(claimId).then(detail => {
                if (detail?.subject) loadNeighborhood(detail.subject);
                setClaimDetail(detail);
                setSelectedNode({ type: 'Claim', id: claimId, label: detail?.claim_statement });
            }).catch(console.error);
        }
    }, []);

    return (
        <div className="explorer-container" style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
            {/* Toolbar */}
            <div className="graph-toolbar">
                <button className="btn btn-ghost btn-sm" onClick={() => navigate(-1)}>
                    <ChevronLeft size={15} /> Back
                </button>

                <div className="graph-search-box" style={{ position: 'relative' }}>
                    <Search size={14} color="var(--text-muted)" />
                    <input
                        type="text"
                        placeholder="Search entities or claims…"
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') handleSearch(); }}
                        aria-label="Search graph"
                    />
                    {searching && <LoaderCircle size={14} className="spin" color="var(--text-muted)" />}
                </div>

                <button className="btn btn-primary btn-sm" onClick={handleSearch} disabled={searching}>
                    Search
                </button>

                {focalName && (
                    <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => setShowAll(v => !v)}
                        title={showAll ? 'Hide background claims' : 'Show all claims'}
                    >
                        {showAll ? <EyeOff size={13} /> : <Eye size={13} />}
                        {showAll ? 'Investigation only' : 'Show all'}
                    </button>
                )}

                {focalName && (
                    <button className="btn btn-secondary btn-sm" onClick={() => loadNeighborhood(focalName)}>
                        <RefreshCcw size={13} />
                    </button>
                )}

                {focalName && (
                    <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 4 }}>
                        Exploring: <strong style={{ color: 'var(--text-primary)' }}>{focalName}</strong>
                    </span>
                )}
            </div>

            {/* Search results dropdown */}
            {searchResults.length > 0 && (
                <div className="graph-search-results" style={{ top: 54, left: 60 }}>
                    {searchResults.slice(0, 10).map((r, i) => (
                        <div key={i} className="search-result-item" onClick={() => handleSelectResult(r)}>
                            <div>
                                <div className="name">{r.name || r.subject}</div>
                                <div className="sub">{r.type || 'Entity'} · {r.mention_count ?? 0} mentions</div>
                            </div>
                        </div>
                    ))}
                    <button
                        className="btn btn-ghost"
                        style={{ width: '100%', padding: '8px 14px', borderRadius: 0, fontSize: 11.5, color: 'var(--text-muted)' }}
                        onClick={() => setSearchResults([])}
                    >
                        Close
                    </button>
                </div>
            )}

            {/* Graph canvas */}
            <div className="graph-canvas" style={{ flex: 1, position: 'relative' }}>
                {graphLoading && (
                    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(245,245,247,0.7)', zIndex: 20, gap: 10, flexDirection: 'column' }}>
                        <LoaderCircle size={24} className="spin" color="var(--color-blue)" />
                        <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Building graph…</span>
                    </div>
                )}

                {!graphLoading && elements.length === 0 ? (
                    <div className="state-container">
                        <Network size={36} color="var(--text-muted)" strokeWidth={1.3} />
                        <h2>Search to explore</h2>
                        <p>Enter an entity name above to load its knowledge graph neighborhood.</p>
                    </div>
                ) : (
                    <CytoscapeComponent
                        elements={elements}
                        style={{ width: '100%', height: '100%' }}
                        stylesheet={CY_STYLE}
                        layout={{ name: 'fcose', animate: true, animationDuration: 600, randomize: false, nodeRepulsion: 8000 }}
                        cy={cy => {
                            cyRef.current = cy;
                            cy.on('tap', 'node', e => handleNodeTap(e.target));
                        }}
                    />
                )}

                {/* Legend */}
                {elements.length > 0 && (
                    <div className="legend">
                        <div className="legend-title">Legend</div>
                        {[
                            { cls: 'active',   label: 'Active claim' },
                            { cls: 'disputed', label: 'Disputed' },
                            { cls: 'stale',    label: 'Superseded' },
                            { cls: 'retracted',label: 'Retracted' },
                        ].map(l => (
                            <div key={l.cls} className="legend-item">
                                <span className={`legend-dot ${l.cls}`} />
                                {l.label}
                            </div>
                        ))}
                    </div>
                )}

                {/* Inspector sidebar */}
                {selectedNode && (
                    <div className="inspector-sidebar">
                        <div className="inspector-header">
                            <h2>{selectedNode.type === 'Entity' ? 'Entity' : 'Claim'}</h2>
                            <button className="icon-button sm" onClick={() => { setSelectedNode(null); setClaimDetail(null); }}>
                                <X size={16} />
                            </button>
                        </div>
                        <div className="inspector-body">
                            {inspectorLoading ? (
                                <div className="flex items-center gap-2" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                                    <LoaderCircle size={16} className="spin" /> Loading claim…
                                </div>
                            ) : selectedNode.type === 'Entity' ? (
                                <EntityInspector name={selectedNode.label || selectedNode.name} />
                            ) : claimDetail ? (
                                <ClaimInspector claim={claimDetail} />
                            ) : (
                                <div>
                                    <div className="inspector-section">
                                        <h3>Statement</h3>
                                        <div className="inspector-claim-text">{selectedNode.label || '—'}</div>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}

function EntityInspector({ name }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        api.getEntity(name)
            .then(setData)
            .catch(console.error)
            .finally(() => setLoading(false));
    }, [name]);

    if (loading) return <div className="flex items-center gap-2" style={{ color: 'var(--text-muted)', fontSize: 12 }}><LoaderCircle size={14} className="spin" /> Loading…</div>;

    return (
        <div>
            <div className="inspector-section" style={{ marginBottom: 16 }}>
                <h3>Entity</h3>
                <div className="inspector-claim-text">{name}</div>
                {data?.mention_count && (
                    <div style={{ marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>{data.mention_count} mentions in graph</div>
                )}
            </div>
            {data?.claims && data.claims.length > 0 && (
                <div className="inspector-section">
                    <h3>Recent claims ({data.claims.length})</h3>
                    <div style={{ display: 'grid', gap: 8 }}>
                        {data.claims.slice(0, 6).map(c => (
                            <div key={c.id} style={{ padding: '8px 10px', background: 'var(--bg-base)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-subtle)', fontSize: 11.5 }}>
                                <div style={{ fontWeight: 550, marginBottom: 3, color: 'var(--text-primary)' }}>{c.claim_statement || `${c.predicate} ${c.object_entity}`}</div>
                                <div style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontSize: 10.5 }}>
                                    Score {c.epistemic_score != null ? (c.epistemic_score * 100).toFixed(0) + '%' : '—'} · {c.lifecycle}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}

function ClaimInspector({ claim }) {
    const score = claim.epistemic_score;
    const prov  = claim.provenance || {};

    return (
        <div>
            <div className="inspector-section">
                <h3>Statement</h3>
                <div className="inspector-claim-text">{claim.claim_statement || `${claim.subject} ${claim.predicate?.replace(/_/g, ' ')} ${claim.object_entity}`}</div>
            </div>

            <div className="inspector-metric-grid">
                {score != null && (
                    <div className="metric-box">
                        <label>Epistemic score</label>
                        <div className="metric-val">{(score * 100).toFixed(1)}%</div>
                    </div>
                )}
                {claim.lifecycle && (
                    <div className="metric-box">
                        <label>Status</label>
                        <div className="metric-val" style={{ fontSize: 12 }}>{claim.lifecycle}</div>
                    </div>
                )}
                {claim.temporal_anchor && (
                    <div className="metric-box">
                        <label>When</label>
                        <div className="metric-val" style={{ fontSize: 12 }}>{claim.temporal_anchor}</div>
                    </div>
                )}
                {claim.spatial_anchor && (
                    <div className="metric-box">
                        <label>Where</label>
                        <div className="metric-val" style={{ fontSize: 12 }}>{claim.spatial_anchor}</div>
                    </div>
                )}
            </div>

            {claim.quote_context && (
                <div className="inspector-section">
                    <h3>Source passage</h3>
                    <blockquote className="evidence-quote">"{claim.quote_context}"</blockquote>
                </div>
            )}

            {(prov.internet_original_url || claim.source_url) && (
                <a
                    href={prov.internet_original_url || claim.source_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="source-link"
                >
                    <ExternalLink size={12} /> View source
                </a>
            )}

            {claim.corroborations && claim.corroborations.length > 0 && (
                <div className="inspector-section">
                    <h3>Corroborations ({claim.corroborations.length})</h3>
                    <div style={{ display: 'grid', gap: 6 }}>
                        {claim.corroborations.slice(0, 4).map((c, i) => (
                            <div key={i} style={{ padding: '7px 10px', background: 'var(--bg-base)', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-subtle)', fontSize: 11 }}>
                                <div style={{ color: 'var(--text-muted)' }}>{c.evidence_source || c.source_name || 'Unknown source'}</div>
                                {c.quote_context && <div style={{ color: 'var(--text-secondary)', marginTop: 3, fontStyle: 'italic' }}>"{c.quote_context.slice(0, 120)}…"</div>}
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </div>
    );
}
