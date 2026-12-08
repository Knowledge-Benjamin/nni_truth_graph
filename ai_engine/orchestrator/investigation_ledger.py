import hashlib
from collections.abc import Mapping


def register_search(pg_conn, investigation_id: int, lead_id, query: str, provider: str) -> int:
    if not isinstance(query, str) or not query.strip():
        raise ValueError("A non-empty query is required to log an investigation search")
    if not isinstance(provider, str) or not provider.strip():
        raise ValueError("A provider is required to log an investigation search")

    fingerprint = hashlib.sha256(query.strip().encode("utf-8")).hexdigest()
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO investigation_searches
                (investigation_id, lead_id, query, query_fingerprint, provider)
            VALUES (%s, %s, %s, %s, %s)
            RETURNING id
            """,
            (investigation_id, lead_id, query, fingerprint, provider.strip()),
        )
        row = cur.fetchone()
        if not row:
            raise RuntimeError("The investigation search ledger did not return an ID")
        search_id = row.get("id") if isinstance(row, Mapping) else row[0]
        if search_id is None:
            raise RuntimeError("The investigation search ledger did not return an ID")
        search_id = int(search_id)
    pg_conn.commit()
    return search_id


def finish_search(
    pg_conn,
    search_id: int,
    *,
    status: str,
    result_count=None,
    url_count=None,
    attached_url_count=None,
    error=None,
) -> None:
    if status not in {"COMPLETED", "FAILED"}:
        raise ValueError("Search status must be COMPLETED or FAILED")
    for name, value in (
        ("result_count", result_count),
        ("url_count", url_count),
        ("attached_url_count", attached_url_count),
    ):
        if value is not None and (
            isinstance(value, bool) or not isinstance(value, int) or value < 0
        ):
            raise ValueError(f"{name} must be a non-negative integer")
    if status == "FAILED" and not error:
        raise ValueError("Failed searches must include an error")

    with pg_conn.cursor() as cur:
        cur.execute(
            """
            UPDATE investigation_searches
            SET status = %s,
                completed_at = CURRENT_TIMESTAMP,
                result_count = %s,
                url_count = %s,
                attached_url_count = %s,
                error = %s
            WHERE id = %s AND status = 'RUNNING'
            RETURNING id
            """,
            (status, result_count, url_count, attached_url_count, error, search_id),
        )
        if cur.fetchone() is None:
            raise RuntimeError(f"Investigation search {search_id} was not RUNNING")
    pg_conn.commit()
