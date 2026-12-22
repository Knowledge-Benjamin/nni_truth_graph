import React, { useMemo } from 'react';
import { AlertTriangle, BookOpen, Clock, ExternalLink } from 'lucide-react';

// ── Helpers ────────────────────────────────────────────────────────────────
const getReferenceKey = ref =>
    ref.uuid || ref.claim_id || ref.claim_uuid || ref.id || ref._id || ref.source_id;

const getReferenceDomId = (ref, index) => {
    const key = getReferenceKey(ref);
    return `ref-${encodeURIComponent(String(key || index + 1))}`;
};

const getSafeHttpUrl = value => {
    if (!value) return '';
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : '';
    } catch {
        return '';
    }
};

/**
 * ArticleRenderer
 *
 * Renders both:
 *   - Sectioned format: articleObj.article is an object with chapter keys and
 *     _references array
 *   - Legacy string format: articleObj.article is a markdown-ish string
 */
export default function ArticleRenderer({ articleObj, onEntityClick }) {
    if (!articleObj || articleObj.status === 'generating') {
        return (
            <div className="article-renderer-generating">
                <BookOpen size={28} style={{ color: 'var(--color-blue)', animation: 'spin 1s linear infinite' }} />
                <p style={{ fontSize: 14, fontWeight: 500, margin: 0 }}>Generating report…</p>
                <p style={{ fontSize: 12, maxWidth: 300, textAlign: 'center', margin: 0, color: 'var(--text-muted)' }}>
                    The report is being assembled from available claims and source records. Check back soon.
                </p>
            </div>
        );
    }

    const { article: rawArticle, references } = articleObj;

    // Try to parse if stored as JSON string
    let article = rawArticle;
    if (typeof rawArticle === 'string') {
        try {
            const parsed = JSON.parse(rawArticle);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                article = parsed;
            }
        } catch {
            // Not JSON — keep as string
        }
    }

    const isSectioned = article && typeof article === 'object' && !Array.isArray(article);
    const isLegacyString = typeof article === 'string';

    // References from top level or _references key
    const refs = Array.isArray(references) && references.length > 0
        ? references
        : (isSectioned && Array.isArray(article._references) ? article._references : []);

    const refMap = useMemo(() => {
        const map = {};
        refs.forEach((ref, index) => {
            const key = getReferenceKey(ref);
            if (key) {
                map[String(key)] = {
                    ...ref,
                    displayIndex: index + 1,
                    domId: getReferenceDomId(ref, index),
                };
            }
        });
        return map;
    }, [refs]);

    // ── Inline renderer ────────────────────────────────────────────────────
    const renderInline = (text, keyPrefix) => {
        if (!text) return null;
        const parts = text.split(/(\[\[.*?\]\]|\[(?:REF|ref):[a-zA-Z0-9\-_]+\]|\*\*.*?\*\*)/g);
        return parts.map((part, i) => {
            // Bold
            if (part.startsWith('**') && part.endsWith('**')) {
                return (
                    <strong key={`${keyPrefix}-b${i}`}>
                        {renderInline(part.slice(2, -2), `${keyPrefix}-b${i}`)}
                    </strong>
                );
            }
            // Entity link
            if (part.startsWith('[[') && part.endsWith(']]')) {
                const entityName = part.slice(2, -2);
                return (
                    <button
                        key={`${keyPrefix}-e${i}`}
                        type="button"
                        className="article-renderer entity-link"
                        onClick={() => onEntityClick && onEntityClick(entityName)}
                    >
                        {entityName}
                    </button>
                );
            }
            // Citation
            const citationMatch = part.match(/^\[(?:REF|ref):([a-zA-Z0-9\-_]+)\]$/);
            if (citationMatch) {
                const refKey = citationMatch[1];
                const refInfo = refMap[refKey];
                if (!refInfo) {
                    return (
                        <span
                            key={`${keyPrefix}-missing-ref${i}`}
                            title="This citation has no matching source record."
                            style={{ color: 'var(--color-amber)', fontWeight: 700 }}
                        >
                            {part}
                        </span>
                    );
                }
                const externalUrl = getSafeHttpUrl(refInfo.source_url || refInfo.original_url);
                const targetUrl = externalUrl || `#${refInfo.domId}`;
                return (
                    <sup key={`${keyPrefix}-r${i}`} style={{ marginLeft: 2 }}>
                        <a
                            href={targetUrl}
                            target={externalUrl ? '_blank' : undefined}
                            rel={externalUrl ? 'noopener noreferrer' : undefined}
                            aria-label={`Source reference ${refInfo.displayIndex}: ${refInfo.source_name || refKey}`}
                            className="article-renderer citation"
                        >
                            {refInfo.displayIndex}
                        </a>
                    </sup>
                );
            }
            return <span key={`${keyPrefix}-t${i}`}>{part}</span>;
        });
    };

    // ── Relationship map block ─────────────────────────────────────────────
    const renderRelationshipMap = (text, keyPrefix) => {
        const cleaned = String(text || '')
            .replace(/^(GRAPH|RELATIONSHIP_MAP|DIAGRAM)\s*:\s*/i, '')
            .trim();
        if (!cleaned) return null;

        const nodes = cleaned
            .split(/\s*(?:\n|\|\s*|\s*↓\s*|\s*->\s*|\s*→\s*)\s*/)
            .map(n => n.trim())
            .filter(Boolean);

        if (nodes.length < 2) return null;

        return (
            <figure key={`${keyPrefix}-diagram`} className="article-renderer graph-block">
                <figcaption>Reported relationship chain</figcaption>
                {nodes.map((node, idx) => (
                    <React.Fragment key={`${keyPrefix}-node-${idx}`}>
                        <div className="article-renderer graph-node">
                            {renderInline(node, `${keyPrefix}-node-${idx}`)}
                        </div>
                        {idx < nodes.length - 1 && (
                            <div className="article-renderer graph-arrow" aria-hidden="true">↓</div>
                        )}
                    </React.Fragment>
                ))}
            </figure>
        );
    };

    // ── Paragraph/block renderer ───────────────────────────────────────────
    const renderParagraphs = (text, sectionKey) => {
        if (!text) return null;
        const blocks = [];
        let listType = null;
        let listItems = [];

        const flushList = () => {
            if (!listType || listItems.length === 0) return;
            const Tag = listType;
            blocks.push(
                <Tag key={`${sectionKey}-list-${blocks.length}`} className="article-renderer">
                    {listItems}
                </Tag>
            );
            listType = null;
            listItems = [];
        };

        text.split(/\r?\n/).forEach((para, pIdx) => {
            const line = para.trim();
            if (!line) {
                flushList();
                return;
            }

            // Relationship map
            if (/^(GRAPH|RELATIONSHIP_MAP|DIAGRAM)\s*:/i.test(line)) {
                flushList();
                blocks.push(renderRelationshipMap(line, `${sectionKey}-graph-${pIdx}`));
                return;
            }

            // Headings
            const headingMatch = /^(#{2,3})\s+(.+)$/.exec(line);
            if (headingMatch) {
                flushList();
                const Tag = headingMatch[1].length === 2 ? 'h3' : 'h4';
                const headingText = headingMatch[2].trim();
                const isControversy = headingText.toLowerCase() === 'controversies';
                blocks.push(
                    <div key={`${sectionKey}-h${pIdx}`} style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 20, marginBottom: 8 }}>
                        {isControversy && (
                            <AlertTriangle size={15} style={{ color: 'var(--color-warning)', flexShrink: 0 }} />
                        )}
                        <Tag className="article-renderer" style={{ margin: 0, color: isControversy ? 'var(--color-warning)' : undefined }}>
                            {renderInline(headingText, `${sectionKey}-h${pIdx}`)}
                        </Tag>
                    </div>
                );
                return;
            }

            // Lists
            const uMatch = /^[-*]\s+(.+)$/.exec(line);
            const oMatch = /^\d+[.)]\s+(.+)$/.exec(line);
            if (uMatch || oMatch) {
                const nextType = oMatch ? 'ol' : 'ul';
                if (listType && listType !== nextType) flushList();
                listType = nextType;
                listItems.push(
                    <li key={`${sectionKey}-li${pIdx}`}>
                        {renderInline((oMatch || uMatch)[1], `${sectionKey}-li${pIdx}`)}
                    </li>
                );
                return;
            }

            flushList();
            blocks.push(
                <p key={`${sectionKey}-p${pIdx}`} className="article-renderer">
                    {renderInline(line, `${sectionKey}-p${pIdx}`)}
                </p>
            );
        });

        flushList();
        return blocks;
    };

    // ── Sectioned renderer ─────────────────────────────────────────────────
    const renderSectioned = () => {
        const sections = Object.entries(article)
            .filter(([key, section]) => !key.startsWith('_') && section && typeof section.content === 'string')
            .sort(([, a], [, b]) => (a.order ?? 999) - (b.order ?? 999));

        return sections.map(([title, section], idx) => {
            const isControversy = title.toLowerCase() === 'controversies';
            const updatedDate = section.last_updated
                ? new Date(section.last_updated).toLocaleDateString('en-US', {
                    month: 'short', day: 'numeric', year: 'numeric',
                  })
                : null;

            return (
                <section key={`section-${title}`} style={{ marginBottom: 32 }}>
                    <div className="article-renderer section-heading-row">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            {isControversy && (
                                <AlertTriangle size={15} style={{ color: 'var(--color-warning)', flexShrink: 0 }} />
                            )}
                            <h2
                                className="article-renderer"
                                style={{
                                    margin: 0,
                                    color: isControversy ? 'var(--color-warning)' : undefined,
                                }}
                            >
                                {title}
                            </h2>
                        </div>
                        {updatedDate && (
                            <span className="article-renderer section-timestamp">
                                <Clock size={11} /> {updatedDate}
                            </span>
                        )}
                    </div>
                    {renderParagraphs(section.content, `s${idx}`)}
                </section>
            );
        });
    };

    // ── References section ─────────────────────────────────────────────────
    const renderReferences = () => {
        if (!refs || refs.length === 0) return null;
        return (
            <div className="article-renderer references-section">
                <h3 className="article-renderer references-heading">References</h3>
                <ol style={{ paddingLeft: 20, margin: 0, listStyle: 'decimal' }}>
                    {refs.map((ref, i) => {
                        const url = getSafeHttpUrl(ref.source_url || ref.original_url);
                        return (
                            <li
                                key={getReferenceKey(ref) || i}
                                id={getReferenceDomId(ref, i)}
                                className="article-renderer reference-item"
                                style={{ scrollMarginTop: 80 }}
                            >
                                <div className="article-renderer reference-source">
                                    {ref.source_name || ref.source || 'Source'}
                                    {ref.publish_date && ` · ${String(ref.publish_date).split('T')[0]}`}
                                    {ref.stance === 'CONTRADICTS' && (
                                        <span className="article-renderer contradiction-badge">
                                            CONTRADICTED
                                        </span>
                                    )}
                                </div>
                                {ref.article_title && (
                                    <div className="article-renderer reference-title">
                                        "{ref.article_title}"
                                    </div>
                                )}
                                {url && (
                                    <a
                                        href={url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="article-renderer reference-url"
                                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                                    >
                                        {url} <ExternalLink size={10} />
                                    </a>
                                )}
                            </li>
                        );
                    })}
                </ol>
            </div>
        );
    };

    // ── Root ───────────────────────────────────────────────────────────────
    return (
        <div className="article-renderer" style={{ maxWidth: 820 }}>
            {isSectioned
                ? renderSectioned()
                : isLegacyString
                    ? renderParagraphs(article, 'legacy')
                    : null}
            {renderReferences()}
        </div>
    );
}
