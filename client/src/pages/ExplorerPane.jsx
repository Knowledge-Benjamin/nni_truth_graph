import React, { useState, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import CytoscapeComponent from 'react-cytoscapejs';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { Search, Loader2, Eye, EyeOff, Sparkles, Link as LinkIcon, FileText, Clock, ChevronLeft, ExternalLink } from 'lucide-react';
import { api, apiBase } from '../api';

cytoscape.use(fcose);

// Formats numbers social media style (e.g. 1000 -> 1k, 1500 -> 1.5k, 1000000 -> 1m)
const formatSocialCount = (count) => {
    if (!count) return '0';
    if (count >= 1000000) {
        return (count / 1000000).toFixed(1).replace(/\.0$/, '') + 'm';
    }
    if (count >= 1000) {
        return (count / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
    }
    return count.toString();
};

// ── Colour palette ────────────────────────────────────────────────────────────
const COLORS = {
    entityFocal: '#3b82f6',   // blue
    entityFocalBorder: '#93c5fd',
    entityLinked: '#10b981',   // emerald
    entityLinkedBorder: '#6ee7b7',
    claimActive: '#10b981',
    claimDisputed: '#f59e0b',
    claimSuperseded: '#6b7280',
    claimRetracted: '#ef4444',
    evidence: '#a78bfa',   // violet
    edgeDefault: '#475569',
    edgeSubject: '#64748b',
    edgeObject: '#64748b',
    edgeEvidence: '#7c3aed',
    edgeEvolves: '#3b82f6',
    edgeCorroborates: '#10b981',
    edgeContradicts: '#ef4444',
    hierarchyEdge: '#c026d3', // Fuchsia/Purple for universal ontology edges
    labelText: '#e2e8f0',
    bg: '#121216',
};

// ── Cytoscape stylesheet ──────────────────────────────────────────────────────
const CY_STYLE = [
    {
        selector: 'node[type="Entity"][role="focal"]',
        style: {
            'width': 80, 'height': 80,
            'shape': 'ellipse',
            'background-color': COLORS.entityFocal,
            'border-width': 4,
            'border-color': COLORS.entityFocalBorder,
            'label': 'data(label)',
            'color': '#ffffff',
            'font-family': 'Inter, system-ui, sans-serif',
            'font-size': 14,
            'font-weight': 700,
            'text-valign': 'center',
            'text-halign': 'center',
            'text-wrap': 'wrap',
            'text-max-width': 70,
            'z-index': 10,
        },
    },
    // ── Entity: linked ────────────────────────────────────────────────────
    {
        selector: 'node[type="Entity"][role="linked"]',
        style: {
            'width': 48, 'height': 48,
            'shape': 'ellipse',
            'background-color': COLORS.entityLinked,
            'border-width': 2,
            'border-color': COLORS.entityLinkedBorder,
            'label': 'data(label)',
            'color': '#ffffff',
            'font-family': 'Inter, system-ui, sans-serif',
            'font-size': 11,
            'font-weight': 600,
            'text-valign': 'center',
            'text-halign': 'center',
            'text-wrap': 'wrap',
            'text-max-width': 44,
        },
    },
    // ── Claim nodes ───────────────────────────────────────────────────────
    {
        selector: 'node[type="Claim"]',
        style: {
            'width': 120,
            'height': 36,
            'shape': 'round-rectangle',
            'background-color': ele => {
                const lc = ele.data('lifecycle') || 'ACTIVE';
                if (lc === 'DISPUTED') return COLORS.claimDisputed;
                if (lc === 'SUPERSEDED' || lc === 'STALE') return COLORS.claimSuperseded;
                if (lc === 'RETRACTED') return COLORS.claimRetracted;
                return COLORS.claimActive;
            },
            'background-opacity': 0.85,
            'border-width': 1,
            'border-color': 'rgba(255,255,255,0.15)',
            'label': 'data(label)',
            'color': '#ffffff',
            'font-family': 'Inter, system-ui, sans-serif',
            'font-size': 10,
            'font-weight': 600,
            'text-valign': 'center',
            'text-halign': 'center',
            'text-wrap': 'wrap',
            'text-max-width': 110,
        },
    },
    // ── Evidence nodes (diamond) ──────────────────────────────────────────
    {
        selector: 'node[type="Evidence"]',
        style: {
            'width': 22, 'height': 22,
            'shape': 'diamond',
            'background-color': COLORS.evidence,
            'border-width': 1,
            'border-color': 'rgba(255,255,255,0.2)',
            'label': '',
        },
    },
    // ── Selected state ────────────────────────────────────────────────────
    {
        selector: 'node:selected',
        style: {
            'border-width': 4,
            'border-color': '#ffffff',
        },
    },
    // ── Edges: HAS_SUBJECT / HAS_OBJECT ──────────────────────────────────
    {
        selector: 'edge[type="HAS_SUBJECT"], edge[type="HAS_OBJECT"]',
        style: {
            'width': 1.5,
            'line-color': COLORS.edgeDefault,
            'target-arrow-color': COLORS.edgeDefault,
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            'opacity': 0.7,
        },
    },
    // ── Edges: SUPPORTED_BY ───────────────────────────────────────────────
    {
        selector: 'edge[type="SUPPORTED_BY"]',
        style: {
            'width': 1,
            'line-color': COLORS.edgeEvidence,
            'target-arrow-color': COLORS.edgeEvidence,
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            'opacity': 0.5,
            'line-style': 'dashed',
            'line-dash-pattern': [4, 3],
        },
    },
    // ── Edges: EVOLVES ────────────────────────────────────────────────────
    {
        selector: 'edge[type="EVOLVES"]',
        style: {
            'width': 2,
            'line-color': COLORS.edgeEvolves,
            'target-arrow-color': COLORS.edgeEvolves,
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            'line-style': 'dashed',
            'line-dash-pattern': [6, 3],
            'label': 'data(label)',
            'font-size': 9,
            'color': COLORS.edgeEvolves,
            'text-background-opacity': 1,
            'text-background-color': COLORS.bg,
            'text-background-padding': '2px',
        },
    },
    // ── Edges: CORROBORATED_BY ────────────────────────────────────────────
    {
        selector: 'edge[type="CORROBORATED_BY"]',
        style: {
            'width': 2,
            'line-color': COLORS.edgeCorroborates,
            'target-arrow-color': COLORS.edgeCorroborates,
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            'line-style': 'dashed',
            'line-dash-pattern': [6, 3],
            'label': 'data(label)',
            'font-size': 9,
            'color': COLORS.edgeCorroborates,
            'text-background-opacity': 1,
            'text-background-color': COLORS.bg,
            'text-background-padding': '2px',
        },
    },
    // ── Edges: CONTRADICTS ────────────────────────────────────────────────
    {
        selector: 'edge[type="CONTRADICTS"]',
        style: {
            'width': 2,
            'line-color': COLORS.edgeContradicts,
            'target-arrow-color': COLORS.edgeContradicts,
            'target-arrow-shape': 'triangle',
            'curve-style': 'bezier',
            'font-size': 9,
            'color': COLORS.edgeContradicts,
            'text-background-opacity': 1,
            'text-background-color': COLORS.bg,
            'text-background-padding': '2px',
        },
    },
    // ── Ontology / Hierarchy Edges ──────────────────────────────────────────
    {
        selector: 'edge[type="CONTAINS"], edge[type="PART_OF"], edge[type="IS_A"], edge[type="SUBCLASS_OF"]',
        style: {
            'width': 2.5,
            'line-color': COLORS.hierarchyEdge,
            'target-arrow-color': COLORS.hierarchyEdge,
            'target-arrow-shape': 'vee',
            'curve-style': 'bezier',
            'label': 'data(label)',
            'font-size': 10,
            'font-weight': 700,
            'color': COLORS.hierarchyEdge,
            'text-background-opacity': 0.8,
            'text-background-color': COLORS.bg,
            'text-background-padding': '3px',
            'opacity': 0.9,
        },
    },
    // ── Hover highlight ───────────────────────────────────────────────────
    {
        selector: 'node.hovered',
        style: {
            'border-width': 3,
            'border-color': '#ffffff',
        },
    },
    // ── External Entity: focal ────────────────────────────────────────────
    {
        selector: 'node[type="Entity"][role="focal"][origin="external"]',
        style: {
            'background-color': '#0f766e',
            'border-color': '#ccfbf1',
        },
    },
    // ── External Entity: linked ───────────────────────────────────────────
    {
        selector: 'node[type="Entity"][role="linked"][origin="external"]',
        style: {
            'background-color': '#115e59',
            'border-color': '#99f6e4',
        },
    },
    // ── External Claim nodes ──────────────────────────────────────────────
    {
        selector: 'node[type="Claim"][origin="external"]',
        style: {
            'border-color': '#2dd4bf',
            'border-width': 2,
            'border-style': 'dashed',
            'background-color': 'rgba(15, 118, 110, 0.85)',
        },
    },
    // ── SAME_AS Edges ─────────────────────────────────────────────────────
    {
        selector: 'edge[type="SAME_AS"]',
        style: {
            'width': 3,
            'line-color': '#f59e0b',
            'target-arrow-shape': 'none',
            'curve-style': 'bezier',
            'line-style': 'dashed',
            'label': 'data(label)',
            'font-size': 10,
            'color': '#f59e0b',
            'text-background-opacity': 1,
            'text-background-color': COLORS.bg,
        },
    },
];

// ── Cytoscape layout options ──────────────────────────────────────────────────
const LAYOUT = {
    name: 'fcose',
    animate: true,
    animationDuration: 600,
    randomize: true, // Randomize initial positions slightly to help the algorithm
    fit: true,
    padding: 60,
    nodeDimensionsIncludeLabels: true,
    nodeRepulsion: 9000, // Increased to push nodes further apart
    idealEdgeLength: 180, // Increased to make edges longer
    edgeElasticity: 0.45,
    nestingFactor: 1.2,
    nodeSeparation: 100, // Explicitly request more space between nodes
    gravity: 0.25, // Lower gravity lets the graph expand more
    gravityRange: 3.8,
    numIter: 3000, // More iterations for a more stable layout
};

// ── Build Cytoscape elements from neighborhood payload ────────────────────────
function buildElements(data) {
    const elements = [];
    for (const node of data.nodes) {
        elements.push({ data: node });
    }
    for (const edge of data.edges) {
        elements.push({ data: edge });
    }
    return elements;
}

// ── Score bar helper ──────────────────────────────────────────────────────────
function ScoreBar({ score }) {
    const pct = Math.round((score || 0) * 100);
    const color = pct >= 70 ? '#10b981' : pct >= 40 ? '#f59e0b' : '#ef4444';
    return (
        <div style={{ marginTop: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: '#94a3b8', marginBottom: 3 }}>
                <span>Epistemic Score</span><span style={{ color }}>{pct}%</span>
            </div>
            <div style={{ height: 4, borderRadius: 2, background: '#1e293b', overflow: 'hidden' }}>
                <div style={{ width: `${pct}%`, height: '100%', background: color, borderRadius: 2, transition: 'width 0.4s' }} />
            </div>
        </div>
    );
}

// ── useIsMobile hook ───────────────────────────────────────────────
function useIsMobile() {
    const [mobile, setMobile] = React.useState(() => window.innerWidth < 768);
    React.useEffect(() => {
        const handler = () => setMobile(window.innerWidth < 768);
        window.addEventListener('resize', handler);
        return () => window.removeEventListener('resize', handler);
    }, []);
    return mobile;
}

// ── Main Component ────────────────────────────────────────────────────────────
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
    const [layoutName, setLayoutName] = useState('cose'); // fcose, grid, circle, concentric


    // Mobile
    const isMobile = useIsMobile();
    const [mobileResult, setMobileResult] = useState(null); // { type: 'article'|'snippets'|'answer'|'empty', data: {} }
    const [showMobileGraph, setShowMobileGraph] = useState(false);

    // Living Article State
    const [inspectorTab, setInspectorTab] = useState('facts');

    // Raw Facts & Timeline data
    const [entityFacts, setEntityFacts] = useState(null);
    const [factsLoading, setFactsLoading] = useState(false);

    const cyRef = useRef(null);
    const searchInputRef = useRef(null);

    // Re-run the layout explicitly when elements change
    React.useEffect(() => {
        if (cyRef.current && elements.length > 0) {
            const timer = setTimeout(() => {
                cyRef.current.layout(LAYOUT).run();
            }, 100);
            return () => clearTimeout(timer);
        }
    }, [elements]);

    // ── URL Deep-Linking Hook ────────────────────────────────────────────────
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
                    // Auto-select the focal entity so the article panel opens
                    setSelectedNode({ type: 'Entity', role: 'focal', label: decoded });
                });
            }
        } else if (id && id !== loadedIdRef.current) {
            loadedIdRef.current = id;
            setHasStarted(true);
            api.getClaim(id).then(res => {
                if (res.subject?.name) {
                    loadedSlugRef.current = encodeURIComponent(res.subject.name);
                    loadNeighborhood(res.subject.name).then(() => {
                        setSelectedNode({ type: 'Claim', ...res.claim, audit: res.audit });
                    });
                }
            }).catch(e => console.error("Fact link broken:", e));
        }
    }, [slug, id /* loadNeighborhood omitted safely */]);

    // ── Load a neighborhood ───────────────────────────────────────────────────
    const loadNeighborhood = useCallback(async (entityName, forceShowAll = showAll) => {
        if (!entityName || !entityName.trim()) return;
        setLoading(true);
        setSelectedNode(null);
        setHoveredNode(null);

        try {
            let data;
            try {
                data = await api.getNeighborhood(entityName, forceShowAll, 60);
            } catch {
                const searchRes = await api.search(entityName, 'entity');
                if (!searchRes.entities?.length) throw new Error(`No entity matching "${entityName}"`);
                data = await api.getNeighborhood(searchRes.entities[0].name, forceShowAll, 60);
            }
            setElements(buildElements(data));
        } catch (err) {
            console.error(err);
        } finally {
            setLoading(false);
        }
    }, [showAll]);

    // Fetch raw facts when user switches to facts or timeline tab
    React.useEffect(() => {
        if (!selectedNode || selectedNode.type !== 'Entity' || !selectedNode.label) return;
        if (inspectorTab !== 'facts' && inspectorTab !== 'timeline') return;
        if (entityFacts?.entity === selectedNode.label) return; // already loaded
        setFactsLoading(true);
        api.getEntity(selectedNode.label)
            .then(data => setEntityFacts(data))
            .catch(console.error)
            .finally(() => setFactsLoading(false));
    }, [inspectorTab, selectedNode?.label]);

    const loadMobileResult = async (text) => {
        setMobileResult(null);
        setIsAsking(true);
        try {
            const searchResult = await api.search(text, 'entity');
            const entityName = searchResult.entities?.[0]?.name;
            if (!entityName) {
                setMobileResult({ type: 'empty', data: { query: text } });
                return;
            }
            const entity = await api.getEntity(entityName);
            setMobileResult({ type: 'snippets', data: { entityName, claims: entity.claims || [] } });
            await loadNeighborhood(entityName);
        } catch (error) {
            console.error('[Mobile] Graph search failed:', error);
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
        const focalNode = elements.find(element => element.data.role === 'focal');
        const next = !showAll;
        setShowAll(next);
        if (focalNode) {
            const focalName = focalNode.data.id.replace(/^e:/, '');
            await loadNeighborhood(focalName, next);
        }
    };

    // ── Attach Cytoscape events ───────────────────────────────────────────────
    const attachCyEvents = useCallback((cy) => {
        cyRef.current = cy;
        cy.off('mouseover', 'node');
        cy.off('mouseout', 'node');
        cy.off('tap', 'node');
        cy.off('tap');

        cy.on('mouseover', 'node', (e) => {
            const n = e.target;
            n.addClass('hovered');
            const pos = n.renderedPosition();
            setHoveredNode({ x: pos.x, y: pos.y, data: n.data() });
        });

        cy.on('mouseout', 'node', (e) => {
            e.target.removeClass('hovered');
            setHoveredNode(null);
        });

        cy.on('tap', 'node', (e) => {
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
                        setSelectedNode(current => current?.id === d.id
                            ? { ...current, ...res.claim, audit: res.audit }
                            : current);
                    }).catch(error => {
                        console.error('Claim audit record could not be loaded:', error);
                        setSelectedNode(current => current?.id === d.id
                            ? { ...current, auditError: error.message }
                            : current);
                    });
                }
            }
        });

        cy.on('tap', (e) => {
            if (e.target === cy) setSelectedNode(null);
        });
    }, [loadNeighborhood]);

    // ── Initial Clean Screen (Google Style) ──────────────────────────────────
    if (!hasStarted) {
        return (
            <div style={{
                height: '100%', width: '100%', display: 'flex', flexDirection: 'column',
                background: COLORS.bg
            }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingBottom: '10vh' }}>

                    {/* Branding Logo Area */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 36 }}>
                        <div style={{
                            width: 60, height: 60, borderRadius: '50%',
                            background: 'linear-gradient(135deg, #3b82f6, #8b5cf6)',
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                            boxShadow: '0 8px 32px rgba(59, 130, 246, 0.4)'
                        }}>
                            <Search color="white" size={30} strokeWidth={2.5} />
                        </div>
                        <h1 style={{
                            fontSize: 48, fontWeight: 800, margin: 0, letterSpacing: '-1px',
                            background: 'linear-gradient(90deg, #60a5fa, #c084fc)',
                            WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent'
                        }}>
                            Truth
                        </h1>
                    </div>

                    {/* Search Bar Container */}
                    <form onSubmit={handleSearchSubmit} style={{ width: '100%', maxWidth: 640, position: 'relative', marginBottom: 32 }}>
                        <div className="glass-panel" style={{
                            display: 'flex', alignItems: 'center', padding: '12px 20px',
                            borderRadius: 30, background: 'rgba(255,255,255,0.03)',
                            border: '1px solid rgba(255,255,255,0.1)',
                            boxShadow: '0 4px 20px rgba(0,0,0,0.2)',
                            transition: 'all 0.3s ease'
                        }}
                            onMouseEnter={(e) => {
                                e.currentTarget.style.background = 'rgba(255,255,255,0.06)';
                                e.currentTarget.style.boxShadow = '0 6px 24px rgba(0,0,0,0.3)';
                            }}
                            onMouseLeave={(e) => {
                                e.currentTarget.style.background = 'rgba(255,255,255,0.03)';
                                e.currentTarget.style.boxShadow = '0 4px 20px rgba(0,0,0,0.2)';
                            }}>
                            {/* Search icon LEFT — only shown when bar is empty */}
                            {!query && (
                                <button
                                    type="button"
                                    onClick={() => searchInputRef.current?.focus()}
                                    style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', color: '#94a3b8', flexShrink: 0 }}
                                    aria-label="Focus search"
                                >
                                    <Search size={20} />
                                </button>
                            )}
                            <input
                                id="search-query"
                                name="query"
                                ref={searchInputRef}
                                autoFocus
                                type="text"
                                value={query}
                                onChange={e => setQuery(e.target.value)}
                                placeholder="Search people, organizations, claims, or sources..."
                                style={{
                                    flex: 1, background: 'transparent', border: 'none', color: '#fff',
                                    padding: query ? '6px 12px 6px 0' : '6px 0 6px 16px', fontSize: 17, outline: 'none'
                                }}
                            />
                            {/* Search icon RIGHT — shown when bar has text, clicking submits */}
                            {query && (
                                <button
                                    type="submit"
                                    style={{
                                        background: 'linear-gradient(135deg,#3b82f6,#8b5cf6)', border: 'none', borderRadius: '50%',
                                        width: 36, height: 36, display: 'flex', alignItems: 'center', justifyContent: 'center',
                                        cursor: 'pointer', flexShrink: 0, transition: 'transform 0.15s, box-shadow 0.15s',
                                        boxShadow: '0 2px 12px rgba(59,130,246,0.4)'
                                    }}
                                    onMouseEnter={e => { e.currentTarget.style.transform = 'scale(1.1)'; e.currentTarget.style.boxShadow = '0 4px 20px rgba(59,130,246,0.6)'; }}
                                    onMouseLeave={e => { e.currentTarget.style.transform = 'scale(1)'; e.currentTarget.style.boxShadow = '0 2px 12px rgba(59,130,246,0.4)'; }}
                                    aria-label="Search"
                                >
                                    <Search size={16} color="white" />
                                </button>
                            )}
                        </div>
                    </form>

                    {/* Action Buttons */}
                    <div style={{ display: 'flex', gap: 12 }}>
                        <button
                            onClick={handleSearchSubmit}
                            disabled={!query.trim()}
                            style={{
                                background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', border: '1px solid transparent',
                                padding: '10px 24px', borderRadius: 4, fontSize: 14, cursor: query.trim() ? 'pointer' : 'default',
                                transition: 'all 0.2s', fontFamily: 'Inter, system-ui, sans-serif'
                            }}
                            onMouseEnter={(e) => {
                                if (query.trim()) {
                                    e.currentTarget.style.background = 'rgba(255,255,255,0.1)';
                                    e.currentTarget.style.border = '1px solid rgba(255,255,255,0.1)';
                                }
                            }}
                            onMouseLeave={(e) => {
                                e.currentTarget.style.background = 'rgba(255,255,255,0.05)';
                                e.currentTarget.style.border = '1px solid transparent';
                            }}
                        >
                            Graph Search
                        </button>
                    </div>
                </div>
            </div>
        );
    }

    if (isMobile && !showMobileGraph) {
        return (
            <div style={{ display: 'flex', flexDirection: 'column', height: '100%', width: '100%', overflow: 'hidden', background: COLORS.bg }}>
                <div style={{ padding: 16, borderBottom: '1px solid rgba(255,255,255,0.05)', background: 'rgba(15, 23, 42, 0.8)' }}>
                    <div style={{ marginBottom: 14, fontWeight: 700, fontSize: 16, color: '#f8fafc' }}>Truth Investigations</div>
                    <form onSubmit={handleSearchSubmit} style={{ margin: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', padding: '8px 12px', borderRadius: 24, background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.1)' }}>
                            <Search size={16} color="#64748b" style={{ marginRight: 8 }} />
                            <input
                                type="search"
                                value={query}
                                onChange={event => setQuery(event.target.value)}
                                placeholder="Search people, claims, or sources..."
                                disabled={isAsking}
                                style={{ flex: 1, background: 'transparent', border: 'none', color: '#fff', fontSize: 14, outline: 'none' }}
                            />
                            {isAsking && <Loader2 size={16} className="spin" color="#8b5cf6" />}
                        </div>
                    </form>
                </div>
                <div style={{ flex: 1, overflowY: 'auto', padding: '20px 16px' }}>
                    {!hasStarted && <p style={{ color: '#94a3b8', fontSize: 14, lineHeight: 1.6 }}>Search an entity to inspect the claims and sources already linked in this workspace.</p>}
                    {mobileResult?.type === 'snippets' && (
                        <div className="glass-panel" style={{ padding: 20, borderRadius: 16, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.05)' }}>
                            <h2 style={{ margin: '0 0 14px', fontSize: 18, color: '#f8fafc' }}>{mobileResult.data.entityName}</h2>
                            <p style={{ color: '#94a3b8', fontSize: 12, margin: '0 0 12px' }}>Claims in this workspace</p>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
                                {mobileResult.data.claims.slice(0, 5).map((claim, index) => (
                                    <div key={claim.id || index} style={{ padding: 12, background: 'rgba(0,0,0,0.2)', borderRadius: 8, border: '1px solid rgba(255,255,255,0.04)' }}>
                                        <div style={{ fontSize: 13, color: '#e2e8f0' }}>
                                            <strong>{claim.subject || mobileResult.data.entityName}</strong>{' '}
                                            <span style={{ color: '#94a3b8' }}>{claim.predicate}</span>{' '}
                                            <strong>{claim.object || claim.target_entity}</strong>
                                        </div>
                                        {claim.source_name && <div style={{ marginTop: 6, color: '#64748b', fontSize: 11 }}>{claim.source_name}</div>}
                                    </div>
                                ))}
                                {mobileResult.data.claims.length === 0 && <p style={{ color: '#64748b', fontSize: 13 }}>No claims are linked to this entity yet.</p>}
                            </div>
                            <button onClick={() => { setShowMobileGraph(true); navigate(`/entity/${encodeURIComponent(mobileResult.data.entityName)}`); }} style={{ width: '100%', padding: 10, background: 'rgba(59,130,246,0.1)', color: '#60a5fa', border: '1px solid rgba(59,130,246,0.2)', borderRadius: 8, fontSize: 13, fontWeight: 600 }}>
                                Explore graph
                            </button>
                        </div>
                    )}
                    {mobileResult?.type === 'empty' && <p style={{ color: '#64748b', fontSize: 14 }}>No matching entity found for "{mobileResult.data.query}".</p>}
                </div>
            </div>
        );
    }

    // ── Investigation graph layout
    return (
        <div style={{ display: 'flex', height: '100%', width: '100%', overflow: 'hidden', background: COLORS.bg }}>

            {/* Search panel */}
            {!isMobile && (
                <div className="glass-panel" style={{
                    width: 340, height: '100%', display: 'flex', flexDirection: 'column',
                    borderRight: '1px solid rgba(255,255,255,0.05)', backgroundColor: 'rgba(15, 23, 42, 0.6)',
                    padding: 20
                }}>
                    <h2 style={{ margin: '0 0 12px', color: '#e2e8f0', fontSize: 15 }}>Graph Search</h2>
                    <p style={{ color: '#94a3b8', fontSize: 13, lineHeight: 1.6 }}>
                        Search this workspace for people, organizations, claims, and their linked sources.
                    </p>
                    <form onSubmit={handleSearchSubmit} style={{ marginTop: 'auto' }}>
                        <div className="glass-panel" style={{
                            display: 'flex', alignItems: 'center', padding: '6px 12px',
                            borderRadius: 24, background: 'rgba(0,0,0,0.3)', border: '1px solid rgba(255,255,255,0.1)'
                        }}>
                            <input
                                type="search"
                                value={query}
                                onChange={event => setQuery(event.target.value)}
                                placeholder="Search the graph..."
                                disabled={isAsking}
                                style={{ flex: 1, background: 'transparent', border: 'none', color: '#fff', padding: 8, outline: 'none' }}
                            />
                            <button type="submit" disabled={isAsking || !query.trim()} aria-label="Search graph" style={{
                                background: 'transparent', color: query.trim() ? '#60a5fa' : '#64748b',
                                border: 'none', padding: 6, cursor: query.trim() ? 'pointer' : 'default'
                            }}>
                                {isAsking ? <Loader2 size={16} className="spin" /> : <Search size={16} />}
                            </button>
                        </div>
                    </form>
                </div>
            )}

            {/* ── Center Column: Graph Canvas ──────────────────────────────── */}
            <div style={{ flex: 1, position: 'relative' }}>

                {/* Mobile Back Button */}
                {isMobile && (
                    <button onClick={() => setShowMobileGraph(false)} className="glass-panel" style={{
                        position: 'absolute', top: 20, left: 20, zIndex: 10,
                        display: 'flex', alignItems: 'center', gap: 6, padding: '8px 14px',
                        borderRadius: 20, border: 'none', cursor: 'pointer', color: '#fff',
                        background: 'rgba(15,23,42,0.8)'
                    }}>
                        <ChevronLeft size={16} /> <span style={{fontSize: 13, fontWeight: 500}}>Back to Results</span>
                    </button>
                )}

                {/* Controls (Top Right of graph) */}
                <div style={{ position: 'absolute', top: 20, right: 20, zIndex: 10, display: 'flex', gap: 10 }}>
                    <button onClick={handleToggleShowAll} className="glass-panel" style={{
                        display: 'flex', alignItems: 'center', gap: 8, padding: '8px 16px',
                        borderRadius: 20, border: 'none', cursor: 'pointer', color: '#fff',
                        background: showAll ? '#7c3aed' : 'rgba(255,255,255,0.1)'
                    }}>
                        {showAll ? <Eye size={16} /> : <EyeOff size={16} />}
                        <span style={{ fontSize: 13, fontWeight: 500 }}>
                            {showAll ? 'Hide History' : 'Show History'}
                        </span>
                    </button>
                </div>

                {elements.length === 0 && !loading && !isAsking && (
                    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b' }}>
                        No graph results. Search for a person, organization, claim, or source.
                    </div>
                )}

                {elements.length > 0 && (
                    <CytoscapeComponent
                        elements={elements}
                        style={{ width: '100%', height: '100%' }}
                        stylesheet={CY_STYLE}
                        layout={LAYOUT}
                        cy={attachCyEvents}
                        wheelSensitivity={1}
                    />
                )}

                {/* Hover tooltip */}
                {hoveredNode && !selectedNode && (
                    <div className="hover-tooltip" style={{ left: hoveredNode.x + 18, top: hoveredNode.y - 36, position: 'absolute', zIndex: 50 }}>
                        <div className="tooltip-title" style={{ fontSize: 12, fontWeight: 600, color: '#f8fafc', marginBottom: 2 }}>
                            {hoveredNode.data.type === 'Evidence' ? 'Evidence' : hoveredNode.data.type === 'Entity' ? 'Entity' : `${hoveredNode.data.predicate}`}
                        </div>
                        {hoveredNode.data.type === 'Claim' && (
                            <div className="tooltip-text" style={{ fontSize: 11, color: '#cbd5e1' }}>
                                {hoveredNode.data.subject} → {hoveredNode.data.object}
                            </div>
                        )}
                        {hoveredNode.data.type === 'Evidence' && hoveredNode.data.raw_text && (
                            <div className="tooltip-text" style={{ fontSize: 10, color: '#94a3b8', fontStyle: 'italic' }}>
                                "{hoveredNode.data.raw_text.slice(0, 80)}…"
                            </div>
                        )}
                        {hoveredNode.data.score != null && hoveredNode.data.type === 'Claim' && (
                            <div className="tooltip-score" style={{ marginTop: 4, fontSize: 10, color: '#10b981' }}>Score: {Number(hoveredNode.data.score).toFixed(2)}</div>
                        )}
                    </div>
                )}

                {/* Legend (Now Bottom-Left) */}
                <div className="legend glass-panel" style={{
                    position: 'absolute', bottom: 20, left: 20, zIndex: 10,
                    padding: 16, borderRadius: 12, fontSize: 11, color: '#cbd5e1'
                }}>
                    <div style={{ fontWeight: 600, color: '#f8fafc', marginBottom: 12, fontSize: 12, letterSpacing: 0.5, textTransform: 'uppercase' }}>Graph Legend</div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                        <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                <div style={{ width: 12, height: 12, borderRadius: '50%', background: COLORS.entityFocal }} /> Focal Entity
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                <div style={{ width: 10, height: 10, borderRadius: '50%', background: COLORS.entityLinked }} /> Linked Entity
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <div style={{ width: 10, height: 10, transform: 'rotate(45deg)', background: COLORS.evidence }} /> Evidence
                            </div>
                        </div>
                        <div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                <div style={{ width: 14, height: 6, borderRadius: 2, background: COLORS.claimActive }} /> Active Claim
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                <div style={{ width: 14, height: 6, borderRadius: 2, background: COLORS.claimDisputed }} /> Disputed
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <div style={{ width: 14, height: 6, borderRadius: 2, background: COLORS.claimSuperseded }} /> Superseded
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* ── Right Column: Inspector Sidebar ──────────────────────────── */}
            {selectedNode && (
                <div className="inspector-sidebar glass-panel" style={{
                    position: 'fixed',
                    top: 56,           /* below the app header */
                    right: 0,
                    width: 360,
                    height: 'calc(100vh - 56px)',
                    borderLeft: '1px solid rgba(255,255,255,0.08)',
                    backgroundColor: 'rgba(10, 15, 30, 0.95)',
                    backdropFilter: 'blur(20px)',
                    boxShadow: '-12px 0 40px rgba(0,0,0,0.6)',
                    zIndex: 100,
                    display: 'flex',
                    flexDirection: 'column',
                    animation: 'slideInRight 0.22s ease',
                }}>
                    <div className="inspector-header" style={{
                        padding: '20px', borderBottom: '1px solid rgba(255,255,255,0.05)',
                        display: 'flex', justifyContent: 'space-between', alignItems: 'center'
                    }}>
                        <h2 style={{ fontSize: 15, fontWeight: 600, margin: 0 }}>
                            {selectedNode.type === 'Entity' ? 'Entity Details'
                                : selectedNode.type === 'Claim' ? 'Claim Analysis'
                                    : 'Evidence Provenance'}
                        </h2>
                        <button onClick={() => setSelectedNode(null)} style={{
                            background: 'transparent', border: 'none', color: '#94a3b8',
                            fontSize: 20, cursor: 'pointer', padding: 0
                        }}>×</button>
                    </div>

                    <div className="inspector-body" style={{ padding: 20, overflowY: 'auto', height: 'calc(100% - 65px)' }}>

                        {selectedNode.type === 'Entity' && (
                            <div>
                                <h3 style={{ fontSize: 18, color: '#f8fafc', marginBottom: 8 }}>{selectedNode.label}</h3>
                                <div style={{ display: 'flex', gap: 12, marginBottom: 16 }}>
                                    <p style={{ margin: 0, color: '#94a3b8', fontSize: 13, background: 'rgba(255,255,255,0.05)', padding: '6px 12px', borderRadius: 6, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                        <Sparkles size={14} color="#3b82f6" />
                                        <strong style={{ color: '#e2e8f0' }}>{formatSocialCount(selectedNode.mention_count || 0)}</strong> mentions
                                    </p>
                                    <button onClick={() => {
                                        navigator.clipboard.writeText(`${window.location.origin}/entity/${encodeURIComponent(selectedNode.label)}`);
                                        alert('Entity link copied to clipboard!');
                                    }} style={{
                                        background: 'rgba(59, 130, 246, 0.2)', border: '1px solid #3b82f6', color: '#60a5fa',
                                        borderRadius: 6, padding: '4px 10px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 500
                                    }}>
                                        <LinkIcon size={14} /> Copy Link
                                    </button>

                                </div>

                                {/* Tab Navigation */}
                                <div style={{ display: 'flex', gap: 4, marginBottom: 20, borderBottom: '1px solid rgba(255,255,255,0.1)', paddingBottom: 8 }}>
                                    <button
                                        onClick={() => setInspectorTab('facts')}
                                        style={{
                                            background: inspectorTab === 'facts' ? 'rgba(59, 130, 246, 0.1)' : 'transparent',
                                            color: inspectorTab === 'facts' ? '#60a5fa' : '#94a3b8',
                                            border: 'none', padding: '6px 12px', borderRadius: 6, cursor: 'pointer',
                                            display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500,
                                            transition: 'all 0.2s'
                                        }}>
                                        <FileText size={14} /> Raw Facts
                                    </button>
                                    <button
                                        onClick={() => setInspectorTab('timeline')}
                                        style={{
                                            background: inspectorTab === 'timeline' ? 'rgba(59, 130, 246, 0.1)' : 'transparent',
                                            color: inspectorTab === 'timeline' ? '#60a5fa' : '#94a3b8',
                                            border: 'none', padding: '6px 12px', borderRadius: 6, cursor: 'pointer',
                                            display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500,
                                            transition: 'all 0.2s'
                                        }}>
                                        <Clock size={14} /> Timeline
                                    </button>
                                </div>

                                {/* Tab Content */}
                                {inspectorTab === 'facts' && (
                                    <div>
                                        {factsLoading && (
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#64748b', fontSize: 13, padding: '20px 0' }}>
                                                <Loader2 size={14} className="spin" /> Loading facts…
                                            </div>
                                        )}
                                        {!factsLoading && entityFacts && (() => {
                                            const active = (entityFacts.claims || []).filter(c => c && c.id);
                                            if (active.length === 0) return (
                                                <div style={{ color: '#64748b', fontSize: 13, padding: '20px 0' }}>No claims found for this entity yet.</div>
                                            );
                                            return (
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                                                    {active.map((claim, i) => {
                                                        const rawId = claim.id || '';
                                                        const predicateWords = (claim.predicate || '').replace(/_/g, ' ').toLowerCase();
                                                        const citation = `${claim.subject} ${predicateWords} ${claim.object}.${claim.source_name ? ` ${claim.source_name}` : ''}${claim.publish_date ? `, ${new Date(claim.publish_date).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}` : ''}. ${window.location.origin}/claim/${rawId}`;
                                                        const lc = claim.lifecycle || 'ACTIVE';
                                                        const lcColor = lc === 'ACTIVE' ? '#10b981' : lc === 'DISPUTED' ? '#f59e0b' : '#64748b';
                                                        const lcBg = lc === 'ACTIVE' ? 'rgba(16,185,129,0.12)' : lc === 'DISPUTED' ? 'rgba(245,158,11,0.12)' : 'rgba(100,116,139,0.12)';
                                                        return (
                                                            <div key={rawId || i} style={{ padding: '12px 14px', background: 'rgba(0,0,0,0.25)', borderRadius: 10, border: '1px solid rgba(255,255,255,0.06)' }}>
                                                                <div style={{ fontSize: 13, color: '#f1f5f9', lineHeight: 1.5, marginBottom: 8 }}>
                                                                    <strong>{claim.subject}</strong>{' '}
                                                                    <span style={{ color: '#8b5cf6' }}>{predicateWords}</span>{' '}
                                                                    <strong>{claim.object}</strong>
                                                                </div>
                                                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                                                    <span style={{ fontSize: 10, padding: '2px 7px', borderRadius: 10, fontWeight: 600, background: lcBg, color: lcColor }}>{lc}</span>
                                                                    {claim.source_name && <span style={{ fontSize: 11, color: '#64748b' }}>{claim.source_name}</span>}
                                                                    {claim.publish_date && <span style={{ fontSize: 11, color: '#475569' }}>{new Date(claim.publish_date).toLocaleDateString()}</span>}
                                                                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                                                                        <button
                                                                            onClick={() => navigator.clipboard.writeText(citation)}
                                                                            title="Copy APA-style citation"
                                                                            style={{ background: 'rgba(139,92,246,0.1)', border: '1px solid rgba(139,92,246,0.2)', color: '#a78bfa', borderRadius: 6, padding: '3px 9px', fontSize: 11, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 }}
                                                                        >
                                                                            <LinkIcon size={10} /> Cite
                                                                        </button>
                                                                        {claim.source_url && (
                                                                            <a href={claim.source_url} target="_blank" rel="noreferrer" style={{ fontSize: 11, color: '#60a5fa', textDecoration: 'none', display: 'flex', alignItems: 'center', gap: 3, padding: '3px 9px', background: 'rgba(59,130,246,0.08)', borderRadius: 6, border: '1px solid rgba(59,130,246,0.2)' }}>
                                                                                <ExternalLink size={10} /> Source
                                                                            </a>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            );
                                        })()}
                                        {!factsLoading && !entityFacts && (
                                            <div style={{ color: '#64748b', fontSize: 13, padding: '20px 0' }}>Switch to this tab after selecting an entity.</div>
                                        )}
                                    </div>
                                )}
                                
                                {inspectorTab === 'timeline' && (
                                    <div>
                                        {factsLoading && (
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#64748b', fontSize: 13, padding: '20px 0' }}>
                                                <Loader2 size={14} className="spin" /> Loading timeline…
                                            </div>
                                        )}
                                        {!factsLoading && entityFacts && (() => {
                                            const all = (entityFacts.claims || []).filter(c => c && c.id);
                                            if (all.length === 0) return (
                                                <div style={{ color: '#64748b', fontSize: 13, padding: '20px 0' }}>No fact history found for this entity.</div>
                                            );
                                            // Group by predicate, sort each group oldest→newest
                                            const byPred = {};
                                            for (const c of all) {
                                                const k = c.predicate || 'unknown';
                                                if (!byPred[k]) byPred[k] = [];
                                                byPred[k].push(c);
                                            }
                                            for (const k of Object.keys(byPred)) {
                                                byPred[k].sort((a, b) => new Date(a.valid_from || 0) - new Date(b.valid_from || 0));
                                            }
                                            const groups = Object.entries(byPred);
                                            return (
                                                <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                                                    {groups.map(([pred, versions]) => (
                                                        <div key={pred}>
                                                            <div style={{ fontSize: 11, fontWeight: 700, color: '#7c3aed', textTransform: 'uppercase', letterSpacing: 0.8, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
                                                                {pred.replace(/_/g, ' ')}
                                                                <span style={{ fontWeight: 400, color: '#334155' }}>· {versions.length} version{versions.length > 1 ? 's' : ''}</span>
                                                            </div>
                                                            <div style={{ paddingLeft: 16, borderLeft: '2px solid rgba(124,58,237,0.25)' }}>
                                                                {versions.map((v, vi) => (
                                                                    <div key={v.id || vi} style={{ marginBottom: vi < versions.length - 1 ? 14 : 0, position: 'relative' }}>
                                                                        <div style={{ position: 'absolute', left: -21, top: 5, width: 8, height: 8, borderRadius: '50%', background: v.is_current ? '#8b5cf6' : '#1e293b', border: `2px solid ${v.is_current ? '#8b5cf6' : '#334155'}` }} />
                                                                        <div style={{ fontSize: 13, color: v.is_current ? '#f1f5f9' : '#64748b', lineHeight: 1.5 }}>
                                                                            <strong style={{ color: v.is_current ? '#f1f5f9' : '#475569' }}>{v.object}</strong>
                                                                        </div>
                                                                        <div style={{ display: 'flex', gap: 8, marginTop: 3, alignItems: 'center', flexWrap: 'wrap' }}>
                                                                            <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 8, fontWeight: 600, background: v.is_current ? 'rgba(139,92,246,0.15)' : 'rgba(30,41,59,0.8)', color: v.is_current ? '#a78bfa' : '#475569' }}>
                                                                                {v.is_current ? '● CURRENT' : v.lifecycle || 'SUPERSEDED'}
                                                                            </span>
                                                                            {v.valid_from && <span style={{ fontSize: 10, color: '#475569' }}>{new Date(v.valid_from).toLocaleDateString()}</span>}
                                                                            {v.source_name && <span style={{ fontSize: 10, color: '#334155' }}>{v.source_name}</span>}
                                                                            {v.source_url && <a href={v.source_url} target="_blank" rel="noreferrer" style={{ fontSize: 10, color: '#3b82f6', textDecoration: 'none' }}>↗</a>}
                                                                        </div>
                                                                    </div>
                                                                ))}
                                                            </div>
                                                        </div>
                                                    ))}
                                                </div>
                                            );
                                        })()}
                                        {!factsLoading && !entityFacts && (
                                            <div style={{ color: '#64748b', fontSize: 13, padding: '20px 0' }}>Select an entity to view its fact evolution.</div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {selectedNode.type === 'Claim' && (
                            <>
                                <div style={{ marginBottom: 24 }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 8 }}>
                                        <h3 style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', margin: 0 }}>Full Statement</h3>
                                        <button onClick={() => {
                                            const rawId = (selectedNode.id || '').replace(/^c:/, '');
                                            const pred = (selectedNode.predicate || '').replace(/_/g, ' ').toLowerCase();
                                            const citation = `${selectedNode.subject} ${pred} ${selectedNode.object}.${selectedNode.source_name ? ` ${selectedNode.source_name}` : ''}${selectedNode.publish_date ? `, ${new Date(selectedNode.publish_date).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}` : ''}. ${window.location.origin}/claim/${rawId}`;
                                            navigator.clipboard.writeText(citation);
                                            alert('Fact Citation copied to clipboard!');
                                        }} style={{
                                            background: 'rgba(124, 58, 237, 0.15)', border: '1px solid #7c3aed', color: '#c4b5fd',
                                            borderRadius: 4, padding: '4px 8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 600
                                        }}>
                                            <LinkIcon size={12} /> Cite Fact
                                        </button>
                                    </div>
                                    <p style={{ fontSize: 15, lineHeight: 1.6, color: '#f8fafc', margin: '0 0 8px 0' }}>
                                        <strong>{selectedNode.subject}</strong>{' '}
                                        <span style={{ color: '#8b5cf6' }}>{selectedNode.predicate?.replace(/_/g, ' ').toLowerCase()}</span>{' '}
                                        <strong>{selectedNode.object}</strong>
                                    </p>
                                    {selectedNode.temporal && (
                                        <p style={{ fontSize: 12, color: '#64748b', marginTop: 8, display: 'flex', gap: 6 }}>
                                            ⏱ {selectedNode.temporal}
                                            {selectedNode.spatial ? <span>· 📍 {selectedNode.spatial}</span> : ''}
                                        </p>
                                    )}
                                </div>

                                <div style={{
                                    background: 'rgba(0,0,0,0.3)', padding: 16, borderRadius: 12,
                                    border: '1px solid rgba(255,255,255,0.05)', marginBottom: 24
                                }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
                                        <span style={{ fontSize: 12, color: '#94a3b8' }}>Status</span>
                                        <span style={{
                                            fontSize: 12, fontWeight: 600,
                                            color: selectedNode.lifecycle === 'ACTIVE' ? '#10b981' : selectedNode.lifecycle === 'DISPUTED' ? '#f59e0b' : '#ef4444'
                                        }}>
                                            {selectedNode.lifecycle || 'ACTIVE'}
                                        </span>
                                    </div>
                                    <ScoreBar score={selectedNode.score} />
                                </div>

                                {selectedNode.media_items && selectedNode.media_items.length > 0 && (
                                    <div style={{ marginBottom: 24 }}>
                                        <h3 style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', marginBottom: 8 }}>Visual Intelligence</h3>
                                        {selectedNode.media_items.map((m, i) => (
                                            <div key={i} style={{ 
                                                marginBottom: 12, background: 'rgba(0,0,0,0.4)', borderRadius: 12, 
                                                overflow: 'hidden', border: '1px solid rgba(148, 163, 184, 0.25)'
                                            }}>
                                                {m.url && (
                                                    <div style={{ position: 'relative' }}>
                                                        <img src={m.url} alt="Evidence" style={{ 
                                                            width: '100%', maxHeight: 200, objectFit: 'cover', 
                                                            filter: 'none'
                                                        }} />
                                                    </div>
                                                )}
                                                <div style={{ padding: 12 }}>
                                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                                        <span style={{ fontSize: 12, fontWeight: 600, color: '#cbd5e1' }}>
                                                            Uncalibrated legacy model score
                                                        </span>
                                                        <span style={{ fontSize: 11, color: '#94a3b8' }}>
                                                            {m.synthetic_probability === null || m.synthetic_probability === undefined
                                                                ? 'No score recorded'
                                                                : Number(m.synthetic_probability).toFixed(3)}
                                                        </span>
                                                    </div>
                                                    {m.cross_modal_similarity > 0 && (
                                                        <div style={{ fontSize: 11, color: '#cbd5e1', marginTop: 6, display: 'flex', justifyContent: 'space-between' }}>
                                                            <span>Text-Image Alignment:</span>
                                                            <strong style={{ color: '#8b5cf6' }}>{Math.round(m.cross_modal_similarity * 100)}%</strong>
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {selectedNode.audit?.extraction && (
                                    <div style={{ marginBottom: 20, padding: 12, borderRadius: 8, background: 'rgba(139,92,246,0.06)', border: '1px solid rgba(139,92,246,0.18)' }}>
                                        <h3 style={{ fontSize: 12, color: '#c4b5fd', textTransform: 'uppercase', margin: '0 0 8px' }}>System extraction (not source text)</h3>
                                        <div style={{ fontSize: 13, lineHeight: 1.5, color: '#e2e8f0' }}>{selectedNode.audit.extraction.statement || 'No standalone extraction statement recorded.'}</div>
                                        <div style={{ marginTop: 8, fontSize: 11, color: '#94a3b8' }}>
                                            Model: {selectedNode.audit.extraction.modelVersion || 'not recorded'} · Prompt: {selectedNode.audit.extraction.promptVersion || 'not recorded'}
                                        </div>
                                    </div>
                                )}

                                {selectedNode.auditError && (
                                    <div role="alert" style={{ marginBottom: 16, padding: 10, borderRadius: 6, color: '#fecaca', background: 'rgba(127,29,29,0.25)', fontSize: 12 }}>
                                        Audit record unavailable: {selectedNode.auditError}
                                    </div>
                                )}

                                {(selectedNode.audit?.sourcePassage?.text || selectedNode.quote_context) && (
                                    <div style={{ marginBottom: 24 }}>
                                        <h3 style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', marginBottom: 8 }}>Recorded source passage</h3>
                                        <div style={{ fontSize: 11, marginBottom: 8, color: selectedNode.audit?.sourcePassage?.exactMatch ? '#86efac' : '#fcd34d' }}>
                                            {selectedNode.audit?.sourcePassage?.exactMatch
                                                ? 'Exact passage match in captured source text'
                                                : selectedNode.audit?.sourcePassage?.origin === 'CAPTURED_TRANSCRIPT'
                                                    ? 'Speech-to-text transcript; not verbatim-verified against original audio'
                                                    : selectedNode.audit?.sourcePassage?.origin === 'TRANSLATED_TRANSCRIPT'
                                                        ? 'Translated speech-to-text transcript; not verbatim-verified against original audio'
                                                    : selectedNode.audit?.sourcePassage?.origin === 'MODEL_GENERATED_VISUAL_NARRATIVE'
                                                        ? 'Model-generated visual description; not a source quotation'
                                                        : 'Passage is not verified as an exact source quotation'}
                                        </div>
                                        <div style={{
                                            fontSize: 13, lineHeight: 1.6, color: '#cbd5e1', fontStyle: 'italic',
                                            borderLeft: '2px solid #3b82f6', paddingLeft: 12
                                        }}>
                                            "{selectedNode.audit?.sourcePassage?.text || selectedNode.quote_context}"
                                        </div>
                                    </div>
                                )}

                                {selectedNode.audit && (
                                    <div style={{ marginBottom: 20, padding: 12, borderRadius: 8, background: 'rgba(59,130,246,0.05)', border: '1px solid rgba(59,130,246,0.16)' }}>
                                        <h3 style={{ fontSize: 12, color: '#93c5fd', textTransform: 'uppercase', margin: '0 0 8px' }}>Captured source document</h3>
                                        {[
                                            ['Publisher', selectedNode.audit.sourceDocument.publisher],
                                            ['Author', selectedNode.audit.sourceDocument.author],
                                            ['Publication date', selectedNode.audit.sourceDocument.publicationDate],
                                            ['Ingested', selectedNode.audit.sourceDocument.ingestedAt],
                                            ['Captured', selectedNode.audit.sourceDocument.capturedAt],
                                            ['SHA-256', selectedNode.audit.sourceDocument.sha256],
                                            ['Snapshot reference', selectedNode.audit.sourceDocument.snapshotPath]
                                        ].filter(([, value]) => value).map(([label, value]) => (
                                            <div key={label} style={{ fontSize: 11, color: '#cbd5e1', marginBottom: 4, overflowWrap: 'anywhere' }}>
                                                <strong style={{ color: '#94a3b8' }}>{label}:</strong> {String(value)}
                                            </div>
                                        ))}
                                        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 8 }}>
                                            {selectedNode.audit.sourceDocument.url && (
                                                <a href={selectedNode.audit.sourceDocument.url} target="_blank" rel="noreferrer" style={{ color: '#60a5fa', fontSize: 11 }}>Original URL ↗</a>
                                            )}
                                            {selectedNode.audit.sourceDocument.archivedUrl && (
                                                <a href={selectedNode.audit.sourceDocument.archivedUrl} target="_blank" rel="noreferrer" style={{ color: '#60a5fa', fontSize: 11 }}>Archive ↗</a>
                                            )}
                                            {selectedNode.id && (
                                                <a href={`${apiBase}/claim/${encodeURIComponent(String(selectedNode.id).replace(/^c:/, ''))}/source`} target="_blank" rel="noreferrer" style={{ color: '#60a5fa', fontSize: 11 }}>Captured text ↗</a>
                                            )}
                                            {selectedNode.id && ['CAPTURED_TRANSCRIPT', 'TRANSLATED_TRANSCRIPT'].includes(selectedNode.audit.sourcePassage?.origin) && (
                                                <a href={`${apiBase}/claim/${encodeURIComponent(String(selectedNode.id).replace(/^c:/, ''))}/source?transcript=source`} target="_blank" rel="noreferrer" style={{ color: '#60a5fa', fontSize: 11 }}>Original speech transcript ↗</a>
                                            )}
                                            {selectedNode.id && selectedNode.audit.sourceDocument.snapshotPath && (
                                                <a href={`${apiBase}/claim/${encodeURIComponent(String(selectedNode.id).replace(/^c:/, ''))}/source-file`} target="_blank" rel="noreferrer" style={{ color: '#60a5fa', fontSize: 11 }}>Captured original file ↗</a>
                                            )}
                                        </div>
                                    </div>
                                )}

                                {(selectedNode.audit?.automatedAssessment || selectedNode.audit?.assessmentHistory?.length > 0) && (
                                    <div style={{ marginBottom: 16, padding: 12, borderRadius: 8, background: 'rgba(245,158,11,0.05)', border: '1px solid rgba(245,158,11,0.16)' }}>
                                        <h3 style={{ fontSize: 12, color: '#fcd34d', textTransform: 'uppercase', margin: '0 0 6px' }}>Automated relation assessment</h3>
                                        {selectedNode.audit.automatedAssessment ? (
                                            <>
                                                <div style={{ fontSize: 12, color: '#e2e8f0' }}>
                                                    {selectedNode.audit.automatedAssessment.stance} · {selectedNode.audit.automatedAssessment.method}
                                                </div>
                                                <div style={{ fontSize: 11, color: '#fbbf24', marginTop: 4 }}>This is a system inference, not source verification or human confirmation.</div>
                                                <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 4 }}>
                                                    Model: {selectedNode.audit.automatedAssessment.modelVersion || 'not recorded'} · Prompt: {selectedNode.audit.automatedAssessment.promptVersion || 'not recorded'}
                                                </div>
                                            </>
                                        ) : (
                                            <div style={{ fontSize: 11, color: '#fbbf24' }}>Current assessment record is unavailable; historical events are shown below.</div>
                                        )}
                                        {selectedNode.audit.assessmentHistory?.length > 0 && (
                                            <div style={{ marginTop: 10, borderTop: '1px solid rgba(148,163,184,0.2)', paddingTop: 8 }}>
                                                <div style={{ fontSize: 10, color: '#94a3b8', marginBottom: 6 }}>Recorded assessment history</div>
                                                {selectedNode.audit.assessmentHistory.map((assessment, index) => (
                                                    <div key={`${assessment.stage}-${assessment.assessedAt || index}`} style={{ fontSize: 10, color: '#cbd5e1', marginBottom: 6 }}>
                                                        {assessment.stage}: {assessment.stance} · {assessment.method}
                                                        <div style={{ color: '#94a3b8' }}>
                                                            Model: {assessment.modelVersion || 'not applicable'} · Prompt: {assessment.promptVersion || 'not applicable'}
                                                            {assessment.assessedAt ? ` · ${new Date(assessment.assessedAt).toLocaleString()}` : ''}
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {selectedNode.audit?.humanReview && (
                                    <div style={{ marginBottom: 20, padding: 12, borderRadius: 8, background: 'rgba(16,185,129,0.04)', border: '1px solid rgba(16,185,129,0.14)' }}>
                                        <h3 style={{ fontSize: 12, color: '#6ee7b7', textTransform: 'uppercase', margin: '0 0 6px' }}>Human review</h3>
                                        <div style={{ fontSize: 11, color: '#cbd5e1' }}>Current state: {selectedNode.audit.humanReview.currentStatus} · {selectedNode.audit.humanReview.currentLifecycle}</div>
                                        {selectedNode.audit.humanReview.events.map(event => (
                                            <div key={event.id} style={{ marginTop: 8, fontSize: 11, color: '#cbd5e1' }}>
                                                {event.decision} by {event.reviewerEmail || `reviewer ${event.reviewerId || 'unknown'}`} · {event.createdAt ? new Date(event.createdAt).toLocaleString() : 'time not recorded'}
                                                {event.note && <div>Note: {event.note}</div>}
                                            </div>
                                        ))}
                                        {selectedNode.audit.humanReview.events.length === 0 && (
                                            <div style={{ fontSize: 11, color: '#94a3b8' }}>No human decision is recorded for this claim.</div>
                                        )}
                                    </div>
                                )}

                                {selectedNode.source_name && (
                                    <div>
                                        <h3 style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', marginBottom: 8 }}>Provenance</h3>
                                        <div style={{ fontSize: 13, color: '#cbd5e1', marginBottom: 4 }}>
                                            <strong style={{ color: '#94a3b8' }}>Publisher:</strong> {selectedNode.source_name}
                                        </div>
                                        {selectedNode.publish_date && (
                                            <div style={{ fontSize: 13, color: '#cbd5e1', marginBottom: 8 }}>
                                                <strong style={{ color: '#94a3b8' }}>Date:</strong> {new Date(selectedNode.publish_date).toLocaleDateString()}
                                            </div>
                                        )}
                                        {selectedNode.source_url && (
                                            <a href={selectedNode.source_url} target="_blank" rel="noreferrer"
                                                style={{ color: '#3b82f6', fontSize: 13, textDecoration: 'none', display: 'inline-block', marginTop: 4 }}>
                                                Read Article ↗
                                            </a>
                                        )}
                                    </div>
                                )}
                            </>
                        )}

                        {selectedNode.type === 'Evidence' && (
                            <>
                                <div style={{ marginBottom: 24 }}>
                                    <h3 style={{ fontSize: 12, color: '#94a3b8', textTransform: 'uppercase', marginBottom: 8 }}>Raw Evidence Text</h3>
                                    <div style={{ fontSize: 13, lineHeight: 1.6, color: '#cbd5e1', fontStyle: 'italic', borderLeft: '2px solid #8b5cf6', paddingLeft: 12 }}>
                                        {selectedNode.raw_text || '—'}
                                    </div>
                                </div>
                                {selectedNode.published_by && (
                                    <div>
                                        <div style={{ fontSize: 13, color: '#cbd5e1', marginBottom: 4 }}>
                                            <strong style={{ color: '#94a3b8' }}>Source:</strong> {selectedNode.published_by}
                                        </div>
                                        {selectedNode.epistemic_conf > 0 && (
                                            <div style={{ fontSize: 13, color: '#cbd5e1' }}>
                                                <strong style={{ color: '#94a3b8' }}>Confidence:</strong> {Math.round(selectedNode.epistemic_conf * 100)}%
                                            </div>
                                        )}
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
