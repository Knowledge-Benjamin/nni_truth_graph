export const apiBase = `${import.meta.env.VITE_API_URL ?? ''}/api`;

const getProjectHeaders = () => {
    const projectId = window.localStorage.getItem('selectedProjectId');
    return projectId ? { 'X-Project-Id': projectId } : {};
};

const getInvestigationHeaders = () => {
    const investigationId = window.localStorage.getItem('selectedInvestigationId');
    return investigationId ? { 'X-Investigation-Id': investigationId } : {};
};

export const getFetchOptions = (extraHeaders = {}) => {
    return {
        credentials: 'include',
        headers: {
            'Content-Type': 'application/json',
            ...getProjectHeaders(),
            ...getInvestigationHeaders(),
            ...extraHeaders
        }
    };
};

const readApiResponse = async (response, fallbackMessage) => {
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || fallbackMessage);
    return body;
};

export const api = {
    // Global stats
    getStats: async () => {
        const r = await fetch(`${apiBase}/stats`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch stats');
        return r.json();
    },

    // Human-adjudicated model quality evaluation
    getCalibrationCurve: async () => {
        const r = await fetch(`${apiBase}/calibration/curve`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch quality evaluation');
        return r.json();
    },
    getEvaluationReviewQueue: async ({ task = '', stage = 'ALL', page = 1, limit = 10 } = {}) => {
        const query = new URLSearchParams({ stage, page: String(page), limit: String(limit) });
        if (task) query.set('task', task);
        const response = await fetch(
            `${apiBase}/calibration/review-queue?${query.toString()}`,
            getFetchOptions(),
        );
        return readApiResponse(response, 'Failed to fetch evaluation review queue');
    },
    annotateEvaluationCase: async (id, annotation) => {
        const response = await fetch(`${apiBase}/calibration/cases/${encodeURIComponent(id)}/annotate`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify(annotation),
        });
        return readApiResponse(response, 'Failed to annotate evaluation case');
    },
    adjudicateEvaluationCase: async (id, adjudication) => {
        const response = await fetch(`${apiBase}/calibration/cases/${encodeURIComponent(id)}/adjudicate`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify(adjudication),
        });
        return readApiResponse(response, 'Failed to adjudicate evaluation case');
    },

    // Natural Language Graph Chat (Conversational)
    sendChat: async (messages, context) => {
        const r = await fetch(`${apiBase}/chat`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ messages, context })
        });
        if (!r.ok) throw new Error('Chat API failed');
        return r.json();
    },

    // Main search (entities or claims)
    search: async (q, type = 'all') => {
        const r = await fetch(`${apiBase}/search?q=${encodeURIComponent(q)}&type=${type}`, getFetchOptions());
        if (!r.ok) throw new Error('Search failed');
        return r.json();
    },

    // Get full timeline and clusters for an entity
    getEntity: async (name) => {
        const r = await fetch(`${apiBase}/entity/${encodeURIComponent(name)}`, getFetchOptions());
        if (!r.ok) throw new Error('Entity fetch failed');
        return r.json();
    },

    // Get deep details on a single atomic claim
    getClaim: async (id) => {
        const r = await fetch(`${apiBase}/claim/${encodeURIComponent(id)}`, getFetchOptions());
        if (!r.ok) throw new Error('Claim fetch failed');
        return r.json();
    },

    // Get subject/predicate truth evolution timeline
    getTimeline: async (subject, predicate) => {
        const r = await fetch(`${apiBase}/timeline/${encodeURIComponent(subject)}/${encodeURIComponent(predicate)}`, getFetchOptions());
        if (!r.ok) throw new Error('Timeline fetch failed');
        return r.json();
    },

    // Get open controversies list
    getControversies: async () => {
        const r = await fetch(`${apiBase}/contradictions`, getFetchOptions());
        if (!r.ok) throw new Error('Contradictions fetch failed');
        const data = await r.json();
        return data?.items ?? data;
    },

    // Get Human Review queue
    getHumanReview: async (page = 1, limit = 20, category = 'ALL') => {
        const r = await fetch(
            `${apiBase}/human-review?page=${page}&limit=${limit}&category=${encodeURIComponent(category)}`,
            getFetchOptions()
        );
        if (!r.ok) throw new Error('Human review fetch failed');
        return r.json();
    },

    // Resolve or retry a claim held for human review
    resolveHumanReview: async (id, decision, note = '') => {
        const r = await fetch(`${apiBase}/human-review/${id}/resolve`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ decision, note })
        });
        if (!r.ok) {
            const body = await r.json();
            throw new Error(body.error || `Resolution failed (${r.status})`);
        }
        return r.json();
    },

    // Get typed graph neighborhood (Entity+Claim+Evidence nodes + all edges)
    getNeighborhood: async (name, showAll = false, limit = 60, scope = 'internal', investigationId = '') => {
        const headers = investigationId ? { 'X-Investigation-Id': String(investigationId) } : {};
        const r = await fetch(
            `${apiBase}/graph/neighborhood/${encodeURIComponent(name)}?show_all=${showAll}&limit=${limit}&scope=${scope}`,
            getFetchOptions(headers)
        );
        if (!r.ok) throw new Error(`Neighborhood fetch failed: ${r.status}`);
        return r.json();
    },

    // Get Epistemic Source Trust Rankings
    getSources: async () => {
        const r = await fetch(`${apiBase}/sources`, getFetchOptions());
        if (!r.ok) throw new Error('Source rankings fetch failed');
        return r.json();
    },

    // ── Developer API Key Management ──
    getApiKeys: async () => {
        const r = await fetch(`${apiBase}/developer/keys`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch API keys');
        return r.json();
    },
    
    generateApiKey: async () => {
        const r = await fetch(`${apiBase}/developer/keys/generate`, {
            ...getFetchOptions(),
            method: 'POST'
        });
        if (!r.ok) throw new Error('Failed to generate API key');
        return r.json();
    },
    
    revokeApiKey: async (id) => {
        const r = await fetch(`${apiBase}/developer/keys/${id}/revoke`, {
            ...getFetchOptions(),
            method: 'POST'
        });
        if (!r.ok) throw new Error('Failed to revoke API key');
        return r.json();
    },

    applyLicense: async (token) => {
        const r = await fetch(`${apiBase}/developer/license/apply`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ token })
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to apply license');
        }
        return r.json();
    },

    getLicenseStatus: async () => {
        const r = await fetch(`${apiBase}/developer/license/status`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch license status');
        return r.json();
    },

    // ── System Settings Management ──
    getSettings: async () => {
        const r = await fetch(`${apiBase}/developer/settings`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch settings');
        return r.json();
    },

    updateSettings: async (settings) => {
        const r = await fetch(`${apiBase}/developer/settings`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify(settings)
        });
        if (!r.ok) throw new Error('Failed to update settings');
        return r.json();
    },

    // ── Internal Data Ingestion ──
    ingestUrl: async (investigationId, url, label = '', priority = 'normal') => {
        const r = await fetch(`${apiBase}/ingest/url`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ url, label, priority, investigation_id: investigationId }),
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to queue URL');
        }
        return r.json();
    },

    ingestText: async (investigationId, title, text, source_label = '', classification = 'INTERNAL') => {
        const r = await fetch(`${apiBase}/ingest/text`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ investigation_id: investigationId, title, text, source_label, classification }),
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to inject memo');
        }
        return r.json();
    },

    ingestDocuments: async (investigationId, files) => {
        const formData = new FormData();
        formData.append('investigation_id', investigationId);
        for (const file of files) {
            formData.append('files', file);
        }
        const r = await fetch(`${apiBase}/ingest/document`, {
            credentials: 'include', // No Content-Type header — let browser set multipart boundary
            headers: { ...getProjectHeaders(), ...getInvestigationHeaders() },
            method: 'POST',
            body: formData,
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to upload documents');
        }
        return r.json();
    },

    getIngestQueue: async (investigationId, status = '', page = 1, limit = 20) => {
        const params = new URLSearchParams({ page, limit });
        params.set('investigation_id', investigationId);
        if (status) params.set('status', status);
        const r = await fetch(`${apiBase}/ingest/queue?${params}`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch ingestion queue');
        return r.json();
    },

    deleteIngestItem: async (type, id, investigationId) => {
        const params = new URLSearchParams({ investigation_id: investigationId });
        const r = await fetch(`${apiBase}/ingest/${type}/${id}?${params}`, {
            ...getFetchOptions(),
            method: 'DELETE',
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to delete item');
        }
        return r.json();
    },

    // ── OSINT Investigations ──
    startInvestigation: async (target, options = {}) => {
        const r = await fetch(`${apiBase}/investigations`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify({ target, ...options }),
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to start investigation');
        }
        return r.json();
    },

    listInvestigations: async () => {
        const r = await fetch(`${apiBase}/investigations`, getFetchOptions());
        if (!r.ok) {
            const error = await r.json().catch(() => ({}));
            throw new Error(`${error.error || 'Failed to list investigations'} (HTTP ${r.status})`);
        }
        return r.json();
    },

    getInvestigation: async (id) => {
        const r = await fetch(`${apiBase}/investigations/${id}`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch investigation');
        return r.json();
    },

    getInvestigationLeads: async (id, page = 1, limit = 50, status = '') => {
        const params = new URLSearchParams({ page, limit });
        if (status) params.set('status', status);
        const r = await fetch(`${apiBase}/investigations/${id}/leads?${params}`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch leads');
        return r.json();
    },

    getInvestigationEvidenceLedger: async (id) => {
        const r = await fetch(`${apiBase}/investigations/${id}/evidence-ledger`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch investigation evidence ledger');
        return r.json();
    },

    getInvestigationSources: async (id) => {
        const params = new URLSearchParams({ investigation_id: id });
        const r = await fetch(`${apiBase}/investigations/sources?${params}`, getFetchOptions());
        if (!r.ok) throw new Error('Failed to fetch investigation sources');
        return r.json();
    },

    classifyInvestigationSource: async (id, classification) => {
        const r = await fetch(`${apiBase}/investigations/sources/${id}/classification`, {
            ...getFetchOptions(),
            method: 'PATCH',
            body: JSON.stringify(classification),
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to classify source');
        }
        return r.json();
    },

    verifyInvestigationPrediction: async (id, predictionId, verification) => {
        const r = await fetch(`${apiBase}/investigations/${id}/predictions/${predictionId}/verify`, {
            ...getFetchOptions(),
            method: 'POST',
            body: JSON.stringify(verification),
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.error || 'Failed to verify prediction');
        }
        return r.json();
    },

    pauseInvestigation: async (id) => {
        const r = await fetch(`${apiBase}/investigations/${id}/pause`, {
            ...getFetchOptions(),
            method: 'POST',
        });
        if (!r.ok) throw new Error('Failed to pause investigation');
        return r.json();
    },

    resumeInvestigation: async (id) => {
        const r = await fetch(`${apiBase}/investigations/${id}/resume`, {
            ...getFetchOptions(),
            method: 'POST',
        });
        if (!r.ok) throw new Error('Failed to resume investigation');
        return r.json();
    },

    deleteInvestigation: async (id) => {
        const r = await fetch(`${apiBase}/investigations/${id}`, {
            ...getFetchOptions(),
            method: 'DELETE',
        });
        if (!r.ok) throw new Error('Failed to delete investigation');
        return r.json();
    },

};
