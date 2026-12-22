import React, { useState, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import CytoscapeComponent from 'react-cytoscapejs';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import {
    Search, Loader2, Eye, EyeOff, ExternalLink, ShieldCheck,
    ChevronLeft, FileText, Clock, X,
} from 'lucide-react';
import { api } from '../api';

cytoscape.use(fcose);

// ── Colour palette ─────────────────────────────────────────────────────────
const BG = '#f5f5f7';

const COLORS = {
    entityFocal: '#2867c7',
    entityFocalBorder: '#93c5fd',
    entityLinked: '#25815a',
    entityLinkedBorder: '#6ee7b7',
    claimActive: '#25815a',
    claimDisputed: '#a76e14',
    claimSuperseded: '#858992',
    claimRetracted: '#b94a48',
    evidence: '#7653a6',
    edgeDefault: '#c9cdd5',
    edgeEvidence: '#7653a6',
    edgeEvolves: '#2867c7',
    edgeCorroborates: '#25815a',
    edgeContradicts: '#b94a48',
    hierarchyEdge: '#7653a6',
};

// ── Cytoscape stylesheet ───────────────────────────────────────────────────
const CY_STYLE = [
    {
        selector: 'node[type="Entity"][role="focal"]',
        style: {
            width: 72, height: 72, shape: 'ellipse',
            'background-color': COLORS.entityFocal,
            'border-width': 3, 'border-color': COLORS.entityFocalBorder,
            label: 'data(label)', color: '#fff',
            'font-family': '-apple-system, BlinkMacSystemFont, sans-serif',
            'font-size': 12, 'font-weight': 700,
            'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 62,
        },
    },
    {
        selector: 'node[type="Entity"][role="linked"]',
        style: {
            width: 44, height: 44, shape: 'ellipse',
            'background-color': COLORS.entityLinked,
            'border-width': 2, 'border-color': COLORS.entityLinkedBorder,
            label: 'data(label)', color: '#fff',
            'font-family': '-apple-system, BlinkMacSystemFont, sans-serif',
            'font-size': 10, 'font-weight': 600,
            'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 38,
        },
    },
    {
        selector: 'node[type="Claim"]',
        style: {
            width: 110, height: 32, shape: 'round-rectangle',
            'background-color': ele => {
                const lc = ele.data('lifecycle') || 'ACTIVE';
                if (lc === 'DISPUTED') return COLORS.claimDisputed;
                if (lc === 'SUPERSEDED' || lc === 'STALE') return COLORS.claimSuperseded;
                if (lc === 'RETRACTED') return COLORS.claimRetracted;
                return COLORS.claimActive;
            },
            'background-opacity': 0.9,
            'border-width': 1, 'border-color': 'rgba(255,255,255,0.3)',
            label: 'data(label)', color: '#fff',
            'font-size': 9, 'font-weight': 600,
            'text-valign': 'center', 'text-halign': 'center',
            'text-wrap': 'wrap', 'text-max-width': 100,
        },
    },
    {
        selector: 'node[type="Evidence"]',
        style: {
            width: 18, height: 18, shape: 'diamond',
            'background-color': COLORS.evidence,
            'border-width': 1, 'border-color': 'rgba(255,255,255,0.3)',
            label: '',
        },
    },
    {
        selector: 'node:selected',
        style: { 'border-width': 4, 'border-color': '#1d1d1f' },
    },
    {
        selector: 'edge[type="HAS_SUBJECT"], edge[type="HAS_OBJECT"]',
        style: {
            width: 1.5, 'line-color': COLORS.edgeDefault,
            'target-arrow-color': COLORS.edgeDefault,
            'target-arrow-shape': 'triangle', 'curve-style': 'bezier', opacity: 0.7,
        },
    },
    {
        selector: 'edge[type="SUPPORTED_BY"]',
        style: {
            width: 1, 'line-color': COLORS.edgeEvidence,
            'target-arrow-color': COLORS.edgeEvidence,
            'target-arrow-shape': 'triangle', 'curve-style': 'bezier',
            opacity: 0.5, 'line-style': 'dashed', 'line-dash-pattern': [4, 3],
        },
    },
    {
        selector: 'edge[type="EVOLVES"]',
        style: {
            width: 2, 'line-color': COLORS.edgeEvolves,
            'target-arrow-color': COLORS.edgeEvolves,
            'target-arrow-shape': 'triangle', 'curve-style': 'bezier',
            'line-style': 'dashed', 'line-dash-pattern': [6, 3],
            label: 'data(label)', 'font-size': 9, color: COLORS.edgeEvolves,
            'text-background-opacity': 1, 'text-background-color': BG,
            'text-background-padding': '2px',
        },
    },
    {
        selector: 'edge[type="CORROBORATED_BY"]',
        style: {
            width: 2, 'line-color': COLORS.edgeCorroborates,
            'target-arrow-color': COLORS.edgeCorroborates,
            'target-arrow-shape': 'triangle', 'curve-style': 'bezier',
            'line-style': 'dashed', label: 'data(label)', 'font-size': 9,
            color: COLORS.edgeCorroborates, 'text-background-opacity': 1,
            'text-background-color': BG, 'text-background-padding': '2px',
        },
    },
    {
        selector: 'edge[type="CONTRADICTS"]',
        style: {
            width: 2, 'line-color': COLORS.edgeContradicts,
            'target-arrow-color': COLORS.edgeContradicts,
            'target-arrow-shape': 'triangle', 'curve-style': 'bezier',
            'font-size': 9, color: COLORS.edgeContradicts,
            'text-background-opacity': 1, 'text-background-color': BG,
        },
    },
    {
        selector: 'edge[type="CONTAINS"], edge[type="PART_OF"], edge[type="IS_A"], edge[type="SUBCLASS_OF"]',
        style: {
            width: 2.5, 'line-color': COLORS.hierarchyEdge,
            'target-arrow-color': COLORS.hierarchyEdge,
            'target-arrow-shape': 'vee', 'curve-style': 'bezier',
            label: 'data(label)', 'font-size': 9, 'font-weight': 700,
            color: COLORS.hierarchyEdge, 'text-background-opacity': 0.8,
            'text-background-color': BG, 'text-background-padding': '3px', opacity: 0.9,
        },
    },
    {
        selector: 'edge[type="SAME_AS"]',
        style: {
            width: 3, 'line-color': COLORS.claimDisputed,
            'target-arrow-shape': 'none', 'curve-style': 'bezier',
            'line-style': 'dashed', label: 'data(label)', 'font-size': 10,
            color: COLORS.claimDisputed, 'text-background-opacity': 1,
            'text-background-color': BG,
        },
    },
    {
        selector: 'node.hovered',
        style: { 'border-width': 3, 'border-color': '#1d1d1f' },
    },
];

const LAYOUT = {
    name: 'fcose', animate: true, animationDuration: 500,
    randomize: true, fit: true, padding: 60,
    nodeDimensionsIncludeLabels: true, nodeRepulsion: 9000,
    idealEdgeLength: 170, edgeElasticity: 0.45,
    nestingFactor: 1.2, nodeSeparation: 100, gravity: 0.25,
    gravityRange: 3.8, numIter: 2500,
};

function buildElements(data) {
    const elements = [];
    for (const node of data.nodes) elements.push({ data: node });
    for (const edge of data.edges) elements.push({ data: edge });
    return elements;
}

function ScoreBar({ score }) {
    const pct = Math.round((score || 0) * 100);
    const color = pct >= 70 ? '#25815a' : pct >= 40 ? '#a76e14' : '#b94a48';
    return (
        <div style={{ marginTop: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: '#858992', marginBottom: 3 }}>
                <span>Epistemic score</span>
                <span style={{ color, fontWeight: 600 }}>{pct}%</span>
            </div>
            <div style={{ height: 4, borderRadius: 2, background: '#e7e8eb', overflow: 'hidden' }}>
                <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 2, transition: 'width 0.4s' }} />
            </div>
        </div>
    );
}

function useIsMobile() {
    const [mobile, setMobile] = React.useState(() => window.innerWidth < 700);
    React.useEffect(() => {
        const handler = () => setMobile(window.innerWidth < 700);
        window.addEventListener('resize', handler);
        return () => window.removeEventListener('resize', handler);
    }, []);
    return mobile;
}

export default function ExplorerPane() {
    const { slug, id } = useParams();
    const navigate = useNavigate();

    const [query, setQuery] = useState('');
    const [loading, setLoading] = useState(false);
    const [elements, setElements] = useState([]);
    const [selectedNode, setSelectedNode] = useState(null);
    const [hoveredNode, setHoveredNode] = useState(null);
    const [showAll, setShowAll] = useState(false);
    const [hasStarted, setHasStarted] = useState(false);
    const [isAsking, setIsAsking] = useState(false);
    const [inspectorTab, setInspectorTab] = useState('facts');
    const [entityFacts, setEntityFacts] = useState(null);
    const [factsLoading, setFactsLoading] = useState(false);

    const isMobile = useIsMobile();
    const [mobileResult, setMobileResult] = useState(null);
    const [showMobileGraph, setShowMobileGraph] = useState(false);

    const investigationLabel =
        window.localStorage.getItem('selectedInvestigationLabel') ||
        `Investigation #${window.localStorage.getItem('selectedInvestigationId') || ''}`;

    const cyRef = useRef(null);
    const searchInputRef = useRef(null);

    // Re-run layout when elements change
    React.useEffect(() => {
        if (cyRef.current && elements.length > 0) {
            const timer = setTimeout(() => {
                cyRef.current.layout(LAYOUT).run();
            }, 100);
            return () => clearTimeout(timer);
        }
    }, [elements]);

    // Deep-link hook
    const loadedSlugRef = useRef(null);
    const loadedIdRef = useRef(null);

    React.useEffect(() => {
        if (slug && slug !== loadedSlugRef.current) {
            loadedSlugRef.current = slug;
            setHasStarted(true);
            const decoded = decodeURIComponent(slug);
            if (isMobile && !showMobileGraph) {
                setQuery(decoded);
                loadMobileResult(decoded);
            } else {
                loadNeighborhood(decoded).then(() => {
                    setSelectedNode({ type: 'Entity', role: 'focal', label: decoded });
                });
            }
        } else if (id && id !== loadedIdRef.current) {
            loadedIdRef.current = id;
            setHasStarted(true);
            api.getClaim(id).then(res => {
                if (res.subject?.name) {
                    loadNeighborhood(res.subject.name).then(() => {
                        setSelectedNode({ type: 'Claim', ...res.claim, audit: res.audit });
                    });
                }
            }).catch(e => console.error('Fact link broken:', e));
        }
    }, [slug, id]);

    // Load entity facts for inspector
    React.useEffect(() => {
        if (!selectedNode || selectedNode.type !== 'Entity' || !selectedNode.label) return;
        if (inspectorTab !== 'facts' && inspectorTab !== 'timeline') return;
        if (entityFacts?.entity === selectedNode.label) return;
        setFactsLoading(true);
        api.getEntity(selectedNode.label)
            .then(data => setEntityFacts(data))
            .catch(console.error)
            .finally(() => setFactsLoading(false));
    }, [inspectorTab, selectedNode?.label]);

    const loadNeighborhood = useCallback(async (entityName, forceShowAll = showAll) => {
        if (!entityName?.trim()) return;
        setLoading(true);
        setSelectedNode(null);
        setHoveredNode(null);
        try {
            let data;
            try {
                data = await api.getNeighborhood(entityName, forceShowAll, 60);
            } catch {
                const sr = await api.search(entityName, 'entity');
                if (!sr.entities?.length) throw new Error(`No entity matching "${entityName}"`);
                data = await api.getNeighborhood(sr.entities[0].name, forceShowAll, 60);
            }
            setElements(buildElements(data));
        } catch (err) {
            console.error(err);
        } finally {
            setLoading(false);
        }
    }, [showAll]);

    const loadMobileResult = async text => {
        setMobileResult(null);
        setIsAsking(true);
        try {
            const sr = await api.search(text, 'entity');
            const entityName = sr.entities?.[0]?.name;
            if (!entityName) {
                setMobileResult({ type: 'empty', data: { query: text } });
                return;
            }
            const entity = await api.getEntity(entityName);
            setMobileResult({ type: 'snippets', data: { entityName, claims: entity.claims || [] } });
            await loadNeighborhood(entityName);
        } catch (error) {
            console.error('[Mobile] search failed:', error);
            setMobileResult({ type: 'empty', data: { query: text } });
        } finally {
            setIsAsking(false);
        }
    };

    const handleSearchSubmit = async (event, optionalText) => {
        if (event) event.preventDefault();
        const text = (optionalText ?? query).trim();
        if (!text || isAsking) return;
        setQuery('');
        setHasStarted(true);
        if (isMobile) {
            setShowMobileGraph(false);
            await loadMobileResult(text);
            return;
        }
        setIsAsking(true);
        try {
            await loadNeighborhood(text);
        } finally {
            setIsAsking(false);
        }
    };

    const handleToggleShowAll = async () => {
        const focalNode = elements.find(el => el.data.role === 'focal');
        const next = !showAll;
        setShowAll(next);
        if (focalNode) {
            const focalName = focalNode.data.id.replace(/^e:/, '');
            await loadNeighborhood(focalName, next);
        }
    };

    const attachCyEvents = useCallback(cy => {
        cyRef.current = cy;
        cy.off('mouseover', 'node');
        cy.off('mouseout', 'node');
        cy.off('tap', 'node');
        cy.off('tap');

        cy.on('mouseover', 'node', e => {
            const n = e.target;
            n.addClass('hovered');
            const pos = n.renderedPosition();
            setHoveredNode({ x: pos.x, y: pos.y, data: n.data() });
        });

        cy.on('mouseout', 'node', e => {
            e.target.removeClass('hovered');
            setHoveredNode(null);
        });

        cy.on('tap', 'node', e => {
            const d = e.target.data();
            if (d.type === 'Entity' && d.role === 'linked') {
                navigate(`/entity/${encodeURIComponent(d.label)}`);
                return;
            }
            if (d.type === 'Claim' || d.type === 'Evidence' || (d.type === 'Entity' && d.role === 'focal')) {
                setSelectedNode(d);
                if (d.type === 'Claim') {
                    const claimId = (d.id || '').replace(/^c:/, '');
                    api.getClaim(claimId).then(res => {
                        setSelectedNode(current =>
                            current?.id === d.id
                                ? { ...current, ...res.claim, audit: res.audit }
                                : current
                        );
                    }).catch(err => {
                        console.error('Claim audit could not be loaded:', err);
                    });
                }
            }
        });

        cy.on('tap', e => {
            if (e.target === cy) setSelectedNode(null);
        });
    }, [loadNeighborhood, navigate]);

    // ── Search home screen ─────────────────────────────────────────────────────
    if (!hasStarted) {
        return (
            <div className="graph-explorer graph-search-home">
                <section className="graph-home-card">
                    <span className="graph-home-icon">
                        <Search size={18} />
                    </span>
                    <p className="graph-home-eyebrow">Investigation graph</p>
                    <h1>Explore this investigation</h1>
                    <p className="graph-home-case">{investigationLabel}</p>

                    <form className="graph-search-form" onSubmit={handleSearchSubmit}>
                        <Search size={15} aria-hidden="true" />
                        <input
                            id="search-query"
                            ref={searchInputRef}
                            autoFocus
                            type="search"
                            value={query}
                            onChange={e => setQuery(e.target.value)}
                            placeholder="Search people, claims, or sources"
                            aria-label="Search this investigation"
                        />
                        <button type="submit" disabled={!query.trim() || isAsking}>
                            {isAsking ? <Loader2 size={14} className="spin" /> : 'Search'}
                        </button>
                    </form>

                    <div className="graph-scope-note">
                        <ShieldCheck size={13} />
                        Results are limited to this investigation
                    </div>
                </section>
            </div>
        );
    }

    // ── Mobile results view ────────────────────────────────────────────────────
    if (isMobile && !showMobileGraph) {
        return (
            <div className="graph-explorer" style={{ display: 'flex', flexDirection: 'column', height: '100%', background: BG }}>
                <div style={{ padding: '14px 16px', borderBottom: '1px solid #e7e8eb', background: '#fff' }}>
                    <div style={{ marginBottom: 3, fontWeight: 630, fontSize: 14, color: '#25282d' }}>
                        Investigation graph
                    </div>
                    <div className="graph-mobile-case">{investigationLabel}</div>
                    <form onSubmit={handleSearchSubmit}>
                        <div className="graph-search-form" style={{ margin: 0 }}>
                            <Search size={14} aria-hidden="true" />
                            <input
                                type="search"
                                value={query}
                                onChange={e => setQuery(e.target.value)}
                                placeholder="Search this investigation"
                                disabled={isAsking}
                            />
                            <button type="submit" disabled={isAsking || !query.trim()}>
                                {isAsking ? <Loader2 size={14} className="spin" /> : 'Search'}
                            </button>
                        </div>
                    </form>
                </div>

                <div style={{ flex: 1, overflowY: 'auto', padding: '18px 16px' }}>
                    {!hasStarted && (
                        <p style={{ color: '#858992', fontSize: 13, lineHeight: 1.6 }}>
                            Search an entity to inspect the claims and sources linked in this workspace.
                        </p>
                    )}
                    {mobileResult?.type === 'snippets' && (
                        <div style={{ padding: 16, background: '#fff', border: '1px solid #e6e8ec', borderRadius: 12 }}>
                            <h2 style={{ fontSize: 17, fontWeight: 650, color: '#25282d', marginBottom: 12 }}>
                                {mobileResult.data.entityName}
                            </h2>
                            <p style={{ color: '#858992', fontSize: 11, marginBottom: 10 }}>
                                Claims in this workspace
                            </p>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                                {mobileResult.data.claims.slice(0, 5).map((claim, idx) => (
                                    <div key={claim.id || idx} style={{ padding: 10, background: '#f8f9fb', borderRadius: 8, border: '1px solid #eceef1' }}>
                                        <div style={{ fontSize: 12, color: '#454a52' }}>
                                            <strong>{claim.subject || mobileResult.data.entityName}</strong>{' '}
                                            <span style={{ color: '#858992' }}>{claim.predicate}</span>{' '}
                                            <strong>{claim.object || claim.target_entity}</strong>
                                        </div>
                                        {claim.source_name && (
                                            <div style={{ marginTop: 5, color: '#858992', fontSize: 10 }}>
                                                {claim.source_name}
                                            </div>
                                        )}
                                    </div>
                                ))}
                                {mobileResult.data.claims.length === 0 && (
                                    <p style={{ color: '#858992', fontSize: 12 }}>
                                        No claims linked to this entity yet.
                                    </p>
                                )}
                            </div>
                            <button
                                onClick={() => {
                                    setShowMobileGraph(true);
                                    navigate(`/entity/${encodeURIComponent(mobileResult.data.entityName)}`);
                                }}
                                style={{ width: '100%', marginTop: 12, padding: 10, background: 'rgba(40,103,199,0.1)', color: '#2867c7', border: '1px solid rgba(40,103,199,0.2)', borderRadius: 8, fontSize: 12, fontWeight: 580, cursor: 'pointer' }}
                            >
                                Explore graph
                            </button>
                        </div>
                    )}
                    {mobileResult?.type === 'empty' && (
                        <p style={{ color: '#858992', fontSize: 13 }}>
                            No matching entity found for "{mobileResult.data.query}".
                        </p>
                    )}
                </div>
            </div>
        );
    }

    // ── Full graph view ────────────────────────────────────────────────────────
    return (
        <div className="graph-explorer" style={{ display: 'flex', height: '100%', width: '100%', overflow: 'hidden', background: BG }}>

            {/* Search sidebar */}
            {!isMobile && (
                <div
                    className="graph-search-sidebar"
                    style={{ width: 320, height: '100%', display: 'flex', flexDirection: 'column', borderRight: '1px solid #e6e8ec', padding: '20px 16px', gap: 14 }}
                >
                    <h2 style={{ fontSize: 15, fontWeight: 630, color: '#25282d' }}>
                        Investigation graph
                    </h2>
                    <p style={{ fontSize: 12, color: '#737882', lineHeight: 1.6 }}>
                        Search people, claims, and sources attached to this investigation.
                    </p>

                    <div className="graph-scope-card">
                        <ShieldCheck size={13} />
                        <span>
                            {investigationLabel}
                            <small>Results stay within this investigation</small>
                        </span>
                    </div>

                    <form onSubmit={handleSearchSubmit} style={{ marginTop: 'auto' }}>
                        <div className="graph-search-form" style={{ margin: 0 }}>
                            <Search size={14} />
                            <input
                                type="search"
                                value={query}
                                onChange={e => setQuery(e.target.value)}
                                placeholder="Search the graph…"
                                disabled={isAsking}
                            />
                            <button type="submit" disabled={isAsking || !query.trim()}>
                                {isAsking ? <Loader2 size={14} className="spin" /> : 'Search'}
                            </button>
                        </div>
                    </form>

                    <button
                        type="button"
                        onClick={handleToggleShowAll}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '8px 11px', background: '#f5f6f8', border: '1px solid #dfe2e7', borderRadius: 7, fontSize: 11, color: '#5f636b', cursor: 'pointer', marginTop: 4 }}
                    >
                        {showAll ? <EyeOff size={13} /> : <Eye size={13} />}
                        {showAll ? 'Hide historical claims' : 'Show all claims'}
                    </button>
                </div>
            )}

            {/* Graph canvas */}
            <div className="graph-canvas" style={{ flex: 1, position: 'relative', background: BG }}>
                {/* Mobile back button */}
                {isMobile && (
                    <button
                        onClick={() => setShowMobileGraph(false)}
                        style={{ position: 'absolute', top: 14, left: 14, zIndex: 10, display: 'flex', alignItems: 'center', gap: 6, padding: '7px 12px', background: '#fff', border: '1px solid #e6e8ec', borderRadius: 20, fontSize: 12, color: '#5f636b', cursor: 'pointer', boxShadow: '0 2px 8px rgba(27,35,48,0.08)' }}
                    >
                        <ChevronLeft size={14} /> Back
                    </button>
                )}

                {/* Loading / empty states */}
                {loading && (
                    <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', display: 'flex', alignItems: 'center', gap: 10, padding: '12px 18px', background: '#fff', borderRadius: 10, boxShadow: '0 4px 16px rgba(27,35,48,0.1)', zIndex: 20, fontSize: 13, color: '#5f636b' }}>
                        <Loader2 size={16} className="spin" /> Loading graph…
                    </div>
                )}

                {!loading && elements.length === 0 && hasStarted && (
                    <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', textAlign: 'center', color: '#858992', fontSize: 13 }}>
                        <p>No graph data found.</p>
                    </div>
                )}

                {elements.length > 0 && (
                    <CytoscapeComponent
                        elements={CytoscapeComponent.normalizeElements(elements)}
                        style={{ width: '100%', height: '100%' }}
                        stylesheet={CY_STYLE}
                        layout={LAYOUT}
                        cy={attachCyEvents}
                    />
                )}

                {/* Legend */}
                {elements.length > 0 && !isMobile && (
                    <div className="legend">
                        <div className="legend-title">Claim status</div>
                        {[
                            ['active', 'Active'],
                            ['disputed', 'Disputed'],
                            ['stale', 'Superseded'],
                            ['retracted', 'Retracted'],
                        ].map(([cls, label]) => (
                            <div key={cls} className="legend-item">
                                <div className={`legend-dot ${cls}`} />
                                <span style={{ fontSize: 11, color: '#5f636b' }}>{label}</span>
                            </div>
                        ))}
                    </div>
                )}

                {/* Hover tooltip */}
                {hoveredNode && !isMobile && (
                    <div
                        className="hover-tooltip"
                        style={{ left: hoveredNode.x, top: hoveredNode.y - 8 }}
                    >
                        <div className="tooltip-title">{hoveredNode.data.type}</div>
                        <div className="tooltip-text">{hoveredNode.data.label}</div>
                        {hoveredNode.data.epistemic_score != null && (
                            <div className="tooltip-score">
                                Score: {Math.round(hoveredNode.data.epistemic_score * 100)}%
                            </div>
                        )}
                    </div>
                )}

                {/* Inspector panel */}
                {selectedNode && (
                    <div className="inspector-sidebar">
                        <div className="inspector-header">
                            <h2>
                                {selectedNode.type === 'Entity'
                                    ? selectedNode.label
                                    : selectedNode.type === 'Claim'
                                        ? 'Claim detail'
                                        : 'Evidence'}
                            </h2>
                            <button
                                className="icon-button"
                                onClick={() => setSelectedNode(null)}
                                aria-label="Close inspector"
                            >
                                <X size={16} />
                            </button>
                        </div>

                        <div className="inspector-body">
                            {selectedNode.type === 'Entity' && (
                                <>
                                    <div className="inspector-full-text">
                                        <h3>Entity</h3>
                                        <p>{selectedNode.label}</p>
                                    </div>
                                    {/* Inspector tabs */}
                                    <div style={{ display: 'flex', gap: 4, borderBottom: '1px solid #e7e8eb', marginBottom: 12 }}>
                                        {['facts', 'timeline'].map(tab => (
                                            <button
                                                key={tab}
                                                type="button"
                                                onClick={() => setInspectorTab(tab)}
                                                style={{ padding: '7px 11px', fontSize: 11, fontWeight: 540, color: inspectorTab === tab ? '#2867c7' : '#737882', background: 'transparent', border: 'none', borderBottom: inspectorTab === tab ? '2px solid #2867c7' : '2px solid transparent', cursor: 'pointer', textTransform: 'capitalize' }}
                                            >
                                                {tab}
                                            </button>
                                        ))}
                                    </div>

                                    {factsLoading ? (
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#858992', fontSize: 12 }}>
                                            <Loader2 size={14} className="spin" /> Loading…
                                        </div>
                                    ) : entityFacts && inspectorTab === 'facts' ? (
                                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                            {(entityFacts.claims || []).slice(0, 10).map((claim, idx) => (
                                                <div key={claim.id || idx} style={{ padding: '9px 10px', background: '#f8f9fb', border: '1px solid #eceef1', borderRadius: 8 }}>
                                                    <div style={{ fontSize: 12, color: '#30343a', marginBottom: 3 }}>
                                                        <span style={{ color: '#737882', fontWeight: 400 }}>{claim.subject}</span>{' '}
                                                        <span style={{ color: '#2867c7', fontStyle: 'italic', fontSize: 11 }}>{claim.predicate}</span>{' '}
                                                        <strong>{claim.object || claim.target_entity}</strong>
                                                    </div>
                                                    {claim.source_name && (
                                                        <div style={{ fontSize: 10, color: '#858992' }}>{claim.source_name}</div>
                                                    )}
                                                    {claim.epistemic_score != null && (
                                                        <ScoreBar score={claim.epistemic_score} />
                                                    )}
                                                </div>
                                            ))}
                                            {!entityFacts.claims?.length && (
                                                <p style={{ fontSize: 12, color: '#858992' }}>No claims found for this entity.</p>
                                            )}
                                        </div>
                                    ) : entityFacts && inspectorTab === 'timeline' ? (
                                        <div style={{ fontSize: 12, color: '#454a52' }}>
                                            {(entityFacts.timeline || []).slice(0, 10).map((item, idx) => (
                                                <div key={idx} style={{ display: 'flex', gap: 10, padding: '7px 0', borderBottom: '1px solid #f0f1f3' }}>
                                                    <div style={{ width: 60, flex: '0 0 60px', fontSize: 10, color: '#858992' }}>{item.date || item.valid_from}</div>
                                                    <div>{item.predicate} {item.object || item.object_entity}</div>
                                                </div>
                                            ))}
                                            {!entityFacts.timeline?.length && (
                                                <p style={{ color: '#858992' }}>No timeline data.</p>
                                            )}
                                        </div>
                                    ) : null}
                                </>
                            )}

                            {selectedNode.type === 'Claim' && (
                                <>
                                    <div className="inspector-full-text">
                                        <h3>Claim statement</h3>
                                        <p>
                                            {selectedNode.claim_statement ||
                                                `${selectedNode.subject} ${selectedNode.predicate} ${selectedNode.object_entity}`}
                                        </p>
                                    </div>

                                    <div className="inspector-metric-grid">
                                        <div className="metric-box">
                                            <label>Status</label>
                                            <div className="metric-val" style={{ fontSize: 13 }}>
                                                {selectedNode.lifecycle || 'ACTIVE'}
                                            </div>
                                        </div>
                                        <div className="metric-box">
                                            <label>Epistemic score</label>
                                            <div className="metric-val">
                                                {selectedNode.epistemic_score != null
                                                    ? `${Math.round(selectedNode.epistemic_score * 100)}%`
                                                    : '—'}
                                            </div>
                                        </div>
                                    </div>

                                    {selectedNode.temporal_anchor && (
                                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#a76e14' }}>
                                            <Clock size={12} />
                                            {selectedNode.temporal_anchor}
                                        </div>
                                    )}

                                    {selectedNode.quote_context && (
                                        <div className="inspector-evidence">
                                            <h3>Source passage</h3>
                                            <blockquote className="evidence-quote">
                                                {selectedNode.quote_context}
                                            </blockquote>
                                        </div>
                                    )}

                                    {(selectedNode.article_url || selectedNode.source_name) && (
                                        <div className="inspector-source">
                                            <h3>Source</h3>
                                            {selectedNode.source_name && (
                                                <div className="source-meta">
                                                    <strong>{selectedNode.source_name}</strong>
                                                </div>
                                            )}
                                            {selectedNode.article_title && (
                                                <div className="source-meta">
                                                    {selectedNode.article_title}
                                                </div>
                                            )}
                                            {selectedNode.article_url && (
                                                <a
                                                    href={selectedNode.article_url}
                                                    target="_blank"
                                                    rel="noreferrer"
                                                    className="source-link"
                                                >
                                                    <ExternalLink size={12} /> Open source
                                                </a>
                                            )}
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
}
