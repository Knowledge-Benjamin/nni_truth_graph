import os
import sys
import importlib
from dotenv import load_dotenv
import psycopg2

INVESTIGATION_PIPELINE_LOCK_KEY = 824502601

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), ".env"))

project_root = os.path.abspath(os.path.join(os.path.dirname(__file__), '../'))
if project_root not in sys.path:
    sys.path.insert(0, project_root)

# Explicit map of each pipeline script to its main entrypoint function name.
# This is authoritative — avoids fragile runtime discovery that silently skips stages.
PIPELINE_ENTRYPOINTS = {
    "1_ingest.py":         "ingest_urls",
    "2_scrape.py":         "process_scraping_queue",
    "2a_video_scrape.py":  "process_video",
    "3_classification.py": "process_classification_queue",
    "4_extraction.py":     "process_extraction_queue",
    "5_resolution.py":     "process_resolution_queue",
    "6_deduplication.py":  "process_dedup_queue",
    "7_cross_reference.py":"process_cross_ref_queue",
    "8_graph_mutation.py": "process_mutation_queue",
    "9_truth_evolution.py":"run_evolution_engine",
    "10_revalidation.py":  "run_revalidation_daemon",
}
INVESTIGATION_PIPELINE_STAGES = {
    "2_scrape.py",
    "2a_video_scrape.py",
    "3_classification.py",
    "4_extraction.py",
    "5_resolution.py",
    "6_deduplication.py",
    "7_cross_reference.py",
    "8_graph_mutation.py",
}
INVESTIGATION_STAGE_ORDER = [
    "2_scrape.py",
    "2a_video_scrape.py",
    "3_classification.py",
    "4_extraction.py",
    "5_resolution.py",
    "6_deduplication.py",
    "7_cross_reference.py",
    "8_graph_mutation.py",
]
UNTRIAGED_INVESTIGATIONS_QUERY = """
    SELECT COUNT(*)
    FROM investigations
    WHERE status = 'ACTIVE'
      AND organization_id IS NOT NULL
      AND project_id IS NOT NULL
      AND COALESCE(findings->>'initial_queries', '[]') IN ('', '[]', '{}', 'false', '0')
      AND COALESCE(findings->>'canonical_target', '') IN ('', '[]', '{}', 'false', '0')
"""
INVESTIGATION_STAGE_QUEUE_QUERIES = {
    "2_scrape.py": """
        SELECT COUNT(*) FROM raw_urls ru
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ru.status = 'PENDING_SCRAPE' AND i.status = 'ACTIVE'
    """,
    "2a_video_scrape.py": """
        SELECT COUNT(*) FROM raw_urls ru
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ru.status = 'PENDING_VIDEO' AND i.status = 'ACTIVE'
    """,
    "3_classification.py": """
        SELECT COUNT(*) FROM raw_articles ra
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ra.status IN ('PENDING_CLASSIFICATION', 'PROCESSING_CLASSIFICATION')
          AND i.status = 'ACTIVE'
    """,
    "4_extraction.py": """
        SELECT COUNT(*) FROM raw_articles ra
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ra.status IN ('PENDING_EXTRACTION', 'PROCESSING_EXTRACTION')
          AND i.status = 'ACTIVE'
    """,
    "5_resolution.py": """
        SELECT COUNT(*) FROM extracted_claims ec
        JOIN raw_articles ra ON ra.id = ec.article_id
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ec.status = 'PROCESSING'
          AND ec.pipeline_stage IN ('STAGE_4_RESOLUTION', 'STAGE_4_RESOLUTION_IN_PROGRESS')
          AND i.status = 'ACTIVE'
    """,
    "6_deduplication.py": """
        SELECT COUNT(*) FROM extracted_claims ec
        JOIN raw_articles ra ON ra.id = ec.article_id
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ec.status = 'PROCESSING'
          AND ec.pipeline_stage IN ('STAGE_6_DEDUP', 'STAGE_6_DEDUP_IN_PROGRESS')
          AND i.status = 'ACTIVE'
    """,
    "7_cross_reference.py": """
        SELECT COUNT(*) FROM extracted_claims ec
        JOIN raw_articles ra ON ra.id = ec.article_id
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ec.status = 'PROCESSING'
          AND ec.pipeline_stage IN ('STAGE_7_CROSS_REF', 'STAGE_7_CROSS_REF_IN_PROGRESS')
          AND i.status = 'ACTIVE'
    """,
    "8_graph_mutation.py": """
        SELECT COUNT(*) FROM extracted_claims ec
        JOIN raw_articles ra ON ra.id = ec.article_id
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ec.pipeline_stage IN ('STAGE_8_MUTATION_QUEUE', 'STAGE_8_MUTATION_IN_PROGRESS')
          AND (
            ec.status IN ('AUTO_APPROVE', 'PROCESSING')
            OR (
              ec.status = 'FAILED_MUTATION'
              AND COALESCE((ec.ai_metadata->>'mutation_retries')::int, 0) < 3
            )
          )
          AND i.status = 'ACTIVE'
    """,
}


def _connect_database(database_url):
    return psycopg2.connect(
        database_url,
        connect_timeout=10,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )


def _try_investigation_pipeline_lock():
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required before running investigation workers")

    connection = _connect_database(database_url)
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT pg_try_advisory_xact_lock(%s)",
                (INVESTIGATION_PIPELINE_LOCK_KEY,),
            )
            row = cursor.fetchone()
        if row is None:
            raise RuntimeError("Investigation pipeline lock query returned no result")
        if not row[0]:
            connection.close()
            return None
        return connection
    except Exception:
        connection.close()
        raise


def _has_active_investigations() -> bool:
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required before running investigation workers")
    connection = _connect_database(database_url)
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT EXISTS (SELECT 1 FROM investigations WHERE status = 'ACTIVE')")
            row = cursor.fetchone()
    finally:
        connection.close()
    if row is None:
        raise RuntimeError("Active investigation check returned no result")
    return bool(row[0])


def _has_untriaged_investigations() -> bool:
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required before checking investigation triage state")
    connection = _connect_database(database_url)
    try:
        with connection.cursor() as cursor:
            cursor.execute(UNTRIAGED_INVESTIGATIONS_QUERY)
            row = cursor.fetchone()
    finally:
        connection.close()
    if row is None:
        raise RuntimeError("Untriaged investigation check returned no result")
    return bool(row[0])


def _next_investigation_stage() -> str | None:
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required before checking investigation queues")
    connection = _connect_database(database_url)
    try:
        with connection.cursor() as cursor:
            for stage in INVESTIGATION_STAGE_ORDER:
                cursor.execute(INVESTIGATION_STAGE_QUEUE_QUERIES[stage])
                row = cursor.fetchone()
                if row is None:
                    raise RuntimeError(f"Queue check returned no result for {stage}")
                if row[0] > 0:
                    return stage
    finally:
        connection.close()
    return None

def launch_pipeline_stage(script_name: str):
    func_name = PIPELINE_ENTRYPOINTS.get(script_name)
    if not func_name:
        raise ValueError(f"[Pipeline Worker] Unknown pipeline stage: {script_name}")
    if script_name not in INVESTIGATION_PIPELINE_STAGES:
        if script_name in {"9_truth_evolution.py", "10_revalidation.py"}:
            print(
                f"[Pipeline Worker] Skipping {script_name} from the investigation queue; "
                "the global maintenance worker owns it."
            )
            return f"Skipped {script_name}: handled by global maintenance worker"
        print(f"[Pipeline Worker] Skipping disabled non-investigation stage: {script_name}")
        return f"Skipped disabled non-investigation stage {script_name}"
    if not _has_active_investigations():
        print(f"[Pipeline Worker] Skipping {script_name}: no active investigations")
        return f"Skipped {script_name}: no active investigations"
    if _has_untriaged_investigations():
        print(f"[Pipeline Worker] Skipping {script_name}: waiting for investigation triage")
        return f"Skipped {script_name}: waiting for investigation triage"
    next_stage = _next_investigation_stage()
    if next_stage != script_name:
        reason = "no queued investigation stage" if next_stage is None else f"waiting for {next_stage}"
        print(f"[Pipeline Worker] Skipping {script_name}: {reason}")
        return f"Skipped {script_name}: {reason}"

    lock_connection = _try_investigation_pipeline_lock()
    if lock_connection is None:
        print(
            f"[Pipeline Worker] Skipping {script_name}: another investigation "
            "pipeline stage owns the global lock"
        )
        return f"Skipped {script_name}: another investigation pipeline stage is running"

    print(f"[Pipeline Worker] Executing investigation stage: {script_name}")

    module_name = script_name.replace('.py', '')
    module_path = f"ai_engine.pipeline.{module_name}"

    try:
        module = importlib.import_module(module_path)
        process_func = getattr(module, func_name, None)
        if not process_func:
            raise AttributeError(
                f"Pipeline entrypoint '{func_name}' not found in module '{module_path}'"
            )
        process_func()
        return f"Successfully executed {script_name} via {func_name}"
    except Exception as e:
        print(f"[Pipeline Worker] Error executing {script_name}: {e}")
        raise
    finally:
        lock_connection.close()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python tasks.py <pipeline-stage.py>")
    launch_pipeline_stage(sys.argv[1])
