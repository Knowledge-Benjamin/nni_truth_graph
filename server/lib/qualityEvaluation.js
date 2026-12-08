const TASKS = Object.freeze([
    'EXTRACTION_FIDELITY',
    'CITATION_ACCURACY',
    'DUPLICATE_MATCHING',
    'STANCE_CLASSIFICATION',
]);

const STANCE_LABELS = Object.freeze(['SUPPORTS', 'CONTRADICTS', 'UNRELATED']);
const DATASET_SPLITS = Object.freeze(['DEVELOPMENT', 'HOLDOUT']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const ACCEPTANCE_THRESHOLDS = Object.freeze({
    minimumAdjudicatedCases: 300,
    EXTRACTION_FIDELITY: { precision: 0.98, recall: 0.90 },
    CITATION_ACCURACY: { citationAccuracy: 0.99, exactPassageRate: 0.99 },
    DUPLICATE_MATCHING: { precision: 0.99, recall: 0.95 },
    STANCE_CLASSIFICATION: {
        macroF1: 0.90,
        supportPrecision: 0.98,
        contradictionPrecision: 0.98,
    },
});

function evaluationCountKey(datasetVersion, systemVersion, modelVersion, task) {
    return JSON.stringify([datasetVersion, systemVersion, modelVersion || null, task]);
}

function requireObject(value, label) {
    if (!isObject(value)) {
        throw new TypeError(`${label} must be an object`);
    }
}

function requireUniqueStringIds(items, label) {
    if (!Array.isArray(items) || items.some(item => !isObject(item) || typeof item.id !== 'string' || !item.id.trim())) {
        throw new TypeError(`${label} must be an array of objects with non-empty string ids`);
    }
    const ids = items.map(item => item.id);
    if (new Set(ids).size !== ids.length) {
        throw new TypeError(`${label} ids must be unique`);
    }
    return new Set(ids);
}

function validateClaimRecords(items, label) {
    const ids = requireUniqueStringIds(items, label);
    if (items.some(item => typeof item.statement !== 'string' || !item.statement.trim())) {
        throw new TypeError(`${label} entries require a non-empty statement`);
    }
    return ids;
}

function validateClaim(value, label) {
    requireObject(value, label);
    const hasStatement = typeof value.statement === 'string' && value.statement.trim();
    const hasTriple = ['subject', 'predicate', 'object'].every(
        key => typeof value[key] === 'string' && value[key].trim()
    );
    if (!hasStatement && !hasTriple) {
        throw new TypeError(`${label} must contain a statement or subject/predicate/object`);
    }
}

function validateCase(task, input, prediction) {
    if (!TASKS.includes(task)) {
        throw new TypeError(`task must be one of: ${TASKS.join(', ')}`);
    }
    requireObject(input, 'input');
    requireObject(prediction, 'prediction');

    switch (task) {
        case 'EXTRACTION_FIDELITY':
            if (typeof input.sourceText !== 'string' || !input.sourceText.trim()) {
                throw new TypeError('EXTRACTION_FIDELITY input.sourceText is required');
            }
            validateClaimRecords(prediction.claims, 'prediction.claims');
            break;
        case 'CITATION_ACCURACY':
            validateClaim(input.claim, 'input.claim');
            if (!Array.isArray(input.sourceDocuments) || input.sourceDocuments.length === 0
                || input.sourceDocuments.some(document => !isObject(document)
                    || typeof document.text !== 'string'
                    || !document.text.trim())) {
                throw new TypeError('CITATION_ACCURACY input.sourceDocuments is required');
            }
            requireObject(prediction.citation, 'prediction.citation');
            if (typeof prediction.citation.passage !== 'string'
                || !prediction.citation.passage.trim()
                || (typeof prediction.citation.sourceId !== 'string'
                    && typeof prediction.citation.sourceUrl !== 'string')) {
                throw new TypeError('prediction.citation requires passage and sourceId or sourceUrl');
            }
            break;
        case 'DUPLICATE_MATCHING':
            validateClaim(input.leftClaim, 'input.leftClaim');
            validateClaim(input.rightClaim, 'input.rightClaim');
            if (typeof prediction.isDuplicate !== 'boolean') {
                throw new TypeError('DUPLICATE_MATCHING prediction.isDuplicate must be boolean');
            }
            break;
        case 'STANCE_CLASSIFICATION':
            validateClaim(input.claim, 'input.claim');
            validateClaim(input.candidate, 'input.candidate');
            if (!STANCE_LABELS.includes(prediction.stance) && prediction.stance !== 'ABSTAIN') {
                throw new TypeError(`prediction.stance must be one of: ${STANCE_LABELS.join(', ')}, ABSTAIN`);
            }
            break;
        default:
            throw new TypeError(`Unsupported task: ${task}`);
    }
}

function validateGoldLabel(task, label, prediction = null) {
    requireObject(label, 'label');
    switch (task) {
        case 'EXTRACTION_FIDELITY': {
            const referenceIds = validateClaimRecords(label.referenceClaims, 'label.referenceClaims');
            let predictionIdsAvailable = null;
            if (prediction) {
                predictionIdsAvailable = validateClaimRecords(
                    prediction.claims,
                    'prediction.claims',
                );
            }
            if (!Array.isArray(label.matches)) {
                throw new TypeError('label.matches must be an array');
            }
            const predictionIds = new Set();
            const matchedReferenceIds = new Set();
            for (const match of label.matches) {
                requireObject(match, 'label.matches item');
                if (typeof match.predictionId !== 'string' || typeof match.referenceId !== 'string') {
                    throw new TypeError('each match requires predictionId and referenceId strings');
                }
                if (predictionIds.has(match.predictionId) || matchedReferenceIds.has(match.referenceId)) {
                    throw new TypeError('extraction matches must be one-to-one');
                }
                if (predictionIdsAvailable && !predictionIdsAvailable.has(match.predictionId)) {
                    throw new TypeError('label.matches references an unknown prediction claim');
                }
                if (!referenceIds.has(match.referenceId)) {
                    throw new TypeError('label.matches references an unknown reference claim');
                }
                predictionIds.add(match.predictionId);
                matchedReferenceIds.add(match.referenceId);
            }
            return;
        }
        case 'CITATION_ACCURACY':
            if (typeof label.citationCorrect !== 'boolean' || typeof label.passageExact !== 'boolean') {
                throw new TypeError('citation labels require citationCorrect and passageExact booleans');
            }
            return;
        case 'DUPLICATE_MATCHING':
            if (typeof label.isDuplicate !== 'boolean') {
                throw new TypeError('duplicate label requires an isDuplicate boolean');
            }
            return;
        case 'STANCE_CLASSIFICATION':
            if (!STANCE_LABELS.includes(label.stance)) {
                throw new TypeError(`stance label must be one of: ${STANCE_LABELS.join(', ')}`);
            }
            return;
        default:
            throw new TypeError(`Unsupported task: ${task}`);
    }
}

function ratio(numerator, denominator) {
    return denominator === 0 ? null : numerator / denominator;
}

function binaryMetrics(cases, predictionKey, labelKey) {
    let truePositive = 0;
    let falsePositive = 0;
    let falseNegative = 0;
    for (const item of cases) {
        const predicted = item.prediction[predictionKey] === true;
        const actual = item.gold_label[labelKey] === true;
        if (predicted && actual) truePositive += 1;
        else if (predicted) falsePositive += 1;
        else if (actual) falseNegative += 1;
    }
    const precision = ratio(truePositive, truePositive + falsePositive);
    const recall = ratio(truePositive, truePositive + falseNegative);
    return {
        truePositive,
        falsePositive,
        falseNegative,
        precision,
        recall,
        f1: precision === null || recall === null || precision + recall === 0
            ? null
            : 2 * precision * recall / (precision + recall),
    };
}

function passesThresholds(metrics, thresholds) {
    return Object.entries(thresholds).every(([key, threshold]) =>
        metrics[key] !== null && metrics[key] >= threshold
    );
}

function taskMetrics(task, cases, reviewableCount) {
    const sampleCount = cases.length;
    const enoughData = sampleCount >= ACCEPTANCE_THRESHOLDS.minimumAdjudicatedCases;
    let metrics;
    let releaseThresholds;

    if (task === 'EXTRACTION_FIDELITY') {
        let truePositive = 0;
        let falsePositive = 0;
        let falseNegative = 0;
        for (const item of cases) {
            const matches = item.gold_label.matches;
            const matchedPredictionIds = new Set(matches.map(match => match.predictionId));
            const matchedReferenceIds = new Set(matches.map(match => match.referenceId));
            truePositive += matches.length;
            falsePositive += item.prediction.claims.length - matchedPredictionIds.size;
            falseNegative += item.gold_label.referenceClaims.length - matchedReferenceIds.size;
        }
        const precision = ratio(truePositive, truePositive + falsePositive);
        const recall = ratio(truePositive, truePositive + falseNegative);
        metrics = {
            truePositive,
            falsePositive,
            falseNegative,
            precision,
            recall,
            f1: precision === null || recall === null || precision + recall === 0
                ? null
                : 2 * precision * recall / (precision + recall),
        };
        releaseThresholds = ACCEPTANCE_THRESHOLDS.EXTRACTION_FIDELITY;
    } else if (task === 'CITATION_ACCURACY') {
        const citationCorrect = cases.filter(item => item.gold_label.citationCorrect).length;
        const passageExact = cases.filter(item => item.gold_label.passageExact).length;
        metrics = {
            citationAccuracy: ratio(citationCorrect, sampleCount),
            exactPassageRate: ratio(passageExact, sampleCount),
        };
        releaseThresholds = ACCEPTANCE_THRESHOLDS.CITATION_ACCURACY;
    } else if (task === 'DUPLICATE_MATCHING') {
        metrics = binaryMetrics(cases, 'isDuplicate', 'isDuplicate');
        releaseThresholds = ACCEPTANCE_THRESHOLDS.DUPLICATE_MATCHING;
    } else {
        const confusion = Object.fromEntries(
            STANCE_LABELS.map(label => [label, { truePositive: 0, predicted: 0, actual: 0 }])
        );
        let abstained = 0;
        for (const item of cases) {
            const actual = item.gold_label.stance;
            const predicted = item.prediction.stance;
            confusion[actual].actual += 1;
            if (predicted === 'ABSTAIN') {
                abstained += 1;
                continue;
            }
            confusion[predicted].predicted += 1;
            if (predicted === actual) confusion[actual].truePositive += 1;
        }
        const perClass = Object.fromEntries(STANCE_LABELS.map(label => {
            const counts = confusion[label];
            const precision = ratio(counts.truePositive, counts.predicted);
            const recall = ratio(counts.truePositive, counts.actual);
            const f1 = precision === null || recall === null || precision + recall === 0
                ? null
                : 2 * precision * recall / (precision + recall);
            return [label, { ...counts, precision, recall, f1 }];
        }));
        const classF1 = STANCE_LABELS.map(label => perClass[label].f1);
        const macroF1 = classF1.some(value => value === null)
            ? null
            : classF1.reduce((sum, value) => sum + value, 0) / classF1.length;
        metrics = {
            perClass,
            macroF1,
            abstained,
            coverage: ratio(sampleCount - abstained, sampleCount),
        };
        releaseThresholds = {
            macroF1: ACCEPTANCE_THRESHOLDS.STANCE_CLASSIFICATION.macroF1,
            supportPrecision: ACCEPTANCE_THRESHOLDS.STANCE_CLASSIFICATION.supportPrecision,
            contradictionPrecision: ACCEPTANCE_THRESHOLDS.STANCE_CLASSIFICATION.contradictionPrecision,
        };
        metrics.supportPrecision = perClass.SUPPORTS.precision;
        metrics.contradictionPrecision = perClass.CONTRADICTS.precision;
    }

    const releaseGate = !enoughData
        ? 'INSUFFICIENT_DATA'
        : passesThresholds(metrics, releaseThresholds)
            ? 'MEETS_TARGET'
            : 'BELOW_TARGET';

    return {
        adjudicatedCases: sampleCount,
        minimumRequired: ACCEPTANCE_THRESHOLDS.minimumAdjudicatedCases,
        reviewableCases: reviewableCount,
        releaseGate,
        thresholds: releaseThresholds,
        metrics,
    };
}

function calculateEvaluation(cases, reviewableCounts = {}) {
    const groups = new Map();
    const getGroup = item => {
        const key = JSON.stringify([
            item.dataset_version,
            item.system_version,
            item.model_version || null,
        ]);
        if (!groups.has(key)) {
            groups.set(key, {
                datasetVersion: item.dataset_version,
                systemVersion: item.system_version,
                modelVersion: item.model_version || null,
                cases: [],
            });
        }
        return groups.get(key);
    };

    for (const item of cases) {
        getGroup(item).cases.push(item);
    }

    for (const key of Object.keys(reviewableCounts)) {
        const [datasetVersion, systemVersion, modelVersion] = JSON.parse(key).slice(0, 3);
        getGroup({
            dataset_version: datasetVersion,
            system_version: systemVersion,
            model_version: modelVersion,
        });
    }

    return {
        source: 'HUMAN_ADJUDICATED_EVALUATION_CASES',
        excludesPipelineAcceptanceAsTruth: true,
        thresholds: ACCEPTANCE_THRESHOLDS,
        groups: [...groups.values()].map(group => ({
            datasetVersion: group.datasetVersion,
            systemVersion: group.systemVersion,
            modelVersion: group.modelVersion,
            tasks: Object.fromEntries(TASKS.map(task => {
                const adjudicated = group.cases.filter(item =>
                    item.task === task && item.status === 'ADJUDICATED' && item.gold_label
                );
                const reviewableCount = reviewableCounts[evaluationCountKey(
                    group.datasetVersion,
                    group.systemVersion,
                    group.modelVersion,
                    task,
                )] || 0;
                return [task, taskMetrics(task, adjudicated, reviewableCount)];
            })),
        })),
    };
}

module.exports = {
    ACCEPTANCE_THRESHOLDS,
    DATASET_SPLITS,
    STANCE_LABELS,
    TASKS,
    calculateEvaluation,
    evaluationCountKey,
    isObject,
    validateCase,
    validateGoldLabel,
};
