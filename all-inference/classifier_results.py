def find_class_index(id2label, candidates):
    normalized_candidates = tuple(
        candidate.replace("-", " ").replace("_", " ").lower()
        for candidate in candidates
    )
    for index, label in id2label.items():
        normalized = str(label).strip().replace("-", " ").replace("_", " ").lower()
        if any(candidate in normalized for candidate in normalized_candidates):
            return int(index)
    return None


def status_for_scores(scores):
    values = list(scores)
    if not values or all(score is None for score in values):
        return "unavailable"
    if any(score is None for score in values):
        return "partial"
    return "available"
