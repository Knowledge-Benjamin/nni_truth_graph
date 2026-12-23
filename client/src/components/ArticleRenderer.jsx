import React from 'react';

/**
 * ArticleRenderer — renders plain text or rudimentary markdown
 * as structured HTML. No external dependency required.
 */
export default function ArticleRenderer({ content }) {
    if (!content || typeof content !== 'string') {
        return (
            <div className="empty-panel compact" style={{ marginTop: 0 }}>
                <p>No report content yet.</p>
            </div>
        );
    }

    const lines = content.split(/\r?\n/);
    const elements = [];
    let listBuffer = [];
    let listType = null;
    let key = 0;

    const flushList = () => {
        if (!listBuffer.length) return;
        const Tag = listType === 'ol' ? 'ol' : 'ul';
        elements.push(
            <Tag key={key++}>
                {listBuffer.map((item, i) => (
                    <li key={i} dangerouslySetInnerHTML={{ __html: inlineFormat(item) }} />
                ))}
            </Tag>
        );
        listBuffer = [];
        listType = null;
    };

    const inlineFormat = (text) => {
        return text
            .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
            .replace(/\*(.+?)\*/g, '<em>$1</em>')
            .replace(/_(.+?)_/g, '<em>$1</em>')
            .replace(/`(.+?)`/g, '<code>$1</code>');
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Headings
        const h1 = line.match(/^#\s+(.+)/);
        const h2 = line.match(/^##\s+(.+)/);
        const h3 = line.match(/^###\s+(.+)/);

        if (h3) {
            flushList();
            elements.push(<h3 key={key++}>{h3[1]}</h3>);
            continue;
        }
        if (h2) {
            flushList();
            elements.push(<h2 key={key++}>{h2[1]}</h2>);
            continue;
        }
        if (h1) {
            flushList();
            elements.push(<h1 key={key++}>{h1[1]}</h1>);
            continue;
        }

        // Horizontal rule
        if (/^---+$/.test(line.trim())) {
            flushList();
            elements.push(<hr key={key++} />);
            continue;
        }

        // Blockquote
        const bq = line.match(/^>\s*(.*)/);
        if (bq) {
            flushList();
            elements.push(
                <blockquote key={key++} dangerouslySetInnerHTML={{ __html: inlineFormat(bq[1]) }} />
            );
            continue;
        }

        // Ordered list item
        const ol = line.match(/^\d+\.\s+(.*)/);
        if (ol) {
            if (listType !== 'ol') { flushList(); listType = 'ol'; }
            listBuffer.push(ol[1]);
            continue;
        }

        // Unordered list item
        const ul = line.match(/^[-*]\s+(.*)/);
        if (ul) {
            if (listType !== 'ul') { flushList(); listType = 'ul'; }
            listBuffer.push(ul[1]);
            continue;
        }

        // Blank line
        if (!line.trim()) {
            flushList();
            continue;
        }

        // Paragraph
        flushList();
        elements.push(
            <p key={key++} dangerouslySetInnerHTML={{ __html: inlineFormat(line) }} />
        );
    }

    flushList();

    return <div className="article-renderer">{elements}</div>;
}
