# pyre-ignore-all-errors
"""
AI Engine Pipeline Orchestrator — Smart Adaptive Dispatcher
Replaces the flat 60-second equal-dispatch loop with a pressure-aware
scheduler that queries Postgres every tick and decides per-stage
whether to BURST, DISPATCH, SLOW, or IDLE each pipeline stage.
"""

import os
import sys
import time
import signal
import psycopg2  # type: ignore
from celery.result import AsyncResult
from dotenv import load_dotenv  # type: ignore

# Force UTF-8 stdout so Unicode box-drawing characters don't crash on Windows
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')  # type: ignore

from celery_app import app  # type: ignore
from tasks import launch_pipeline_stage, run_tier3_ingestion  # type: ignore

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '.env'))
DATABASE_URL = os.getenv("DATABASE_URL")

# ─────────────────────────────────────────────────────────────────────────────
# TUNING CONSTANTS  (all times in ticks; 1 tick = TICK_INTERVAL seconds)
# ─────────────────────────────────────────────────────────────────────────────
TICK_INTERVAL      = 15  # seconds between scheduler cycles
IDLE_COOLDOWN      = 8     # ticks to wait after queue goes empty
LOW_THRESHOLD      = 10    # queue depth below which we go SLOW
HIGH_THRESHOLD     = 100   # queue depth above which we BURST
OVERFLOW_THRESHOLD = 300   # downstream pressure that triggers back-pressure on upstream
SLOW_COOLDOWN      = 3     # ticks between dispatches when pressure is LOW
BURST_EXTRA        = 2     # extra Celery tasks dispatched per tick when BURSTing

# Backlog-driven stages: dispatch when the underlying queue has pending work.
# The old .env interval settings are no longer used for the investigation loop.
S1_INTERVAL  = 1
S9_INTERVAL  = 1
S10_INTERVAL = 1
S11_INTERVAL = 1
ENABLE_AUTOMATED_PUBLIC_INGESTION = os.getenv(
    "ENABLE_AUTOMATED_PUBLIC_INGESTION", "false"
).strip().lower() in {"1", "true", "yes"}

# ─────────────────────────────────────────────────────────────────────────────
# QUEUE-DEPTH QUERIES — one per stage
# ─────────────────────────────────────────────────────────────────────────────
PRESSURE_QUERIES = {
    "active_investigations": """
        SELECT COUNT(*) FROM investigations WHERE status = 'ACTIVE'
    """,
    "2_scrape.py": """
        SELECT COUNT(*), SUM(CASE WHEN (metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM raw_urls WHERE status = 'PENDING_SCRAPE'
    """,
    "2a_video_scrape.py": """
        SELECT COUNT(*), SUM(CASE WHEN (metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM raw_urls WHERE status = 'PENDING_VIDEO' AND domain IN ('youtube.com', 'youtu.be', 'tiktok.com', 'x.com', 'twitter.com', 'vimeo.com', 'instagram.com')
    """,
    "3_classification.py": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM raw_articles ra JOIN raw_urls ru ON ra.url_id = ru.id WHERE ra.status = 'PENDING_CLASSIFICATION'
    """,
    "4_extraction.py": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM raw_articles ra JOIN raw_urls ru ON ra.url_id = ru.id WHERE ra.status IN ('PENDING_EXTRACTION', 'PROCESSING_EXTRACTION')
    """,
    "5_resolution.py": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id JOIN raw_urls ru ON ra.url_id = ru.id
        WHERE ec.pipeline_stage = 'STAGE_4_RESOLUTION' AND ec.status = 'PROCESSING'
    """,
    "6_deduplication.py": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id JOIN raw_urls ru ON ra.url_id = ru.id
        WHERE ec.pipeline_stage = 'STAGE_6_DEDUP' AND ec.status = 'PROCESSING'
    """,
    "7_cross_reference.py": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id JOIN raw_urls ru ON ra.url_id = ru.id
        WHERE ec.pipeline_stage = 'STAGE_7_CROSS_REF' AND ec.status = 'PROCESSING'
    """,
    "8_graph_mutation.py": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id JOIN raw_urls ru ON ra.url_id = ru.id
        WHERE ec.pipeline_stage = 'STAGE_8_MUTATION_QUEUE'
          AND ec.status IN ('AUTO_APPROVE', 'PROCESSING')
    """,
    "human_review_held": """
        SELECT COUNT(*), SUM(CASE WHEN (ru.metadata->>'investigation_id') IS NOT NULL THEN 1 ELSE 0 END) FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id JOIN raw_urls ru ON ra.url_id = ru.id
        WHERE ec.pipeline_stage = 'STAGE_HELD_FOR_REVIEW'
          AND ec.status IN ('HUMAN_REVIEW', 'AUTO_REJECT')
    """,
}

# Ordered pipeline stages for back-pressure traversal
PIPELINE_ORDER = [
    "1_ingest.py",
    "2_scrape.py",
    "2a_video_scrape.py",
    "3_classification.py",
    "4_extraction.py",
    "5_resolution.py",
    "6_deduplication.py",
    "7_cross_reference.py",
    "8_graph_mutation.py",
    "9_truth_evolution.py",
    "10_revalidation.py",
]

# ─────────────────────────────────────────────────────────────────────────────
# HELPERS
# ─────────────────────────────────────────────────────────────────────────────

def get_pressure_map() -> dict:
    """Return each stage's (total queue depth, investigation queue depth)."""
    pressures = {}
    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()
        for script, query in PRESSURE_QUERIES.items():
            try:
                cur.execute(query)
                row = cur.fetchone()
                if len(row) >= 2:
                    # total, inv
                    pressures[script] = (row[0] or 0, row[1] or 0)
                else:
                    pressures[script] = (row[0] or 0, 0)
            except Exception:
                pressures[script] = (0, 0)
        cur.close()
        conn.close()
    except Exception as e:
        print(f"[Monitor] DB connection error: {e}")
    return pressures


def pressure_bar(depth: int, width: int = 16) -> str:
    """ASCII pressure bar scaled to HIGH_THRESHOLD."""
    filled = min(width, int(depth / HIGH_THRESHOLD * width))
    return ("█" * filled).ljust(width)


def fmt_timer(ticks_remaining: int) -> str:
    total_secs = ticks_remaining * TICK_INTERVAL
    h, rem = divmod(total_secs, 3600)
    m, s   = divmod(rem, 60)
    if h:
        return f"{h}h {m:02d}m"
    elif m:
        return f"{m}m {s:02d}s"
    return f"{s}s"


def _normalise_pressure(value) -> tuple[int, int]:
    if isinstance(value, (tuple, list)):
        total = value[0] if value else 0
        investigation = value[1] if len(value) > 1 else 0
        return total or 0, investigation or 0
    return value or 0, 0


# ─────────────────────────────────────────────────────────────────────────────
# SCHEDULER
# ─────────────────────────────────────────────────────────────────────────────

class StageScheduler:
    """
    Tracks per-stage cooldown counters and decides dispatch behaviour
    based on live queue-depth pressure and downstream back-pressure.
    """

    STAGE_LABELS = {
        "1_ingest.py":         "S1  Ingest        ",
        "2_scrape.py":         "S2  Scrape        ",
        "2a_video_scrape.py":  "S2A VideoScrape   ",
        "3_classification.py": "S3  Classify      ",
        "4_extraction.py":     "S4  Extract       ",
        "5_resolution.py":     "S5  Resolution    ",
        "6_deduplication.py":  "S6  Dedup         ",
        "7_cross_reference.py":"S7  CrossRef      ",
        "8_graph_mutation.py": "S8  Mutation      ",
        "9_truth_evolution.py":"S9  Evolution     ",
        "10_revalidation.py":  "S10 Revalidation  ",
        "orchestrator":        "S11 Investigator  ",
    }

    def __init__(self):
        # Cooldown remaining (in ticks) per stage
        self._cooldown: dict[str, int] = {s: 0 for s in PIPELINE_ORDER}
        self._tick: int      = 0
        self._orchestrator_running = False
        # Stuck-stage detection: track last seen depth and dispatch count per stage
        self._last_depth: dict[str, int] = {s: -1 for s in PIPELINE_ORDER}  # depth at last dispatch (-1 as None)
        self._dispatch_since: dict[str, int] = {s: 0 for s in PIPELINE_ORDER}  # dispatches since last progress
        self._stuck_stages: set[str] = set()   # stages flagged as stuck
        # Refire guard: min ticks before re-dispatching the same stage
        # (prevents flooding the SQLite queue with redundant tasks)
        self._REFIRE_MIN = {
            "1_ingest.py":         S1_INTERVAL,
            "2_scrape.py":         2,   # Scraping is fast per-item, OK to re-dispatch often
            "2a_video_scrape.py":  4,   # yt-dlp + whisper transcription takes a bit longer
            "3_classification.py": 2,
            "4_extraction.py":     4,   # LLM — give it time
            "5_resolution.py":     4,   # Serper + HF — slow
            "6_deduplication.py":  2,
            "7_cross_reference.py":3,
            "8_graph_mutation.py": 2,   # Fast DB writes
            "9_truth_evolution.py":S9_INTERVAL,
            "10_revalidation.py":  S10_INTERVAL,
        }
        self._last_fired: dict[str, int] = {s: -999 for s in PIPELINE_ORDER}  # tick of last dispatch
        self._actions: dict[str, str] = {}
        # active_tasks: script -> list of (task_id, dispatched_wall_time)
        self._active_tasks: dict[str, list[tuple]] = {s: [] for s in PIPELINE_ORDER}
        # Max wall-clock seconds a task is allowed to be in STARTED/PENDING before
        # we consider it stale and allow re-dispatch (prevents permanent lock on hung workers)
        self._TASK_TIMEOUT = {
            "1_ingest.py":          300,
            "2_scrape.py":          120,
            "2a_video_scrape.py":   600,
            "3_classification.py":  180,
            "4_extraction.py":      900,   # LLM heavy — 15 min max
            "5_resolution.py":      600,
            "6_deduplication.py":   180,
            "7_cross_reference.py": 300,
            "8_graph_mutation.py":  120,
            "9_truth_evolution.py": 600,
            "10_revalidation.py":   600,
        }

    def _prune_completed_tasks(self) -> None:
        now = time.time()
        for script, entries in list(self._active_tasks.items()):
            if not entries:
                continue
            timeout = self._TASK_TIMEOUT.get(script, 300)
            remaining = []
            for task_id, dispatched_at in entries:
                try:
                    result = AsyncResult(task_id, app=app)
                    if result.state in {"SUCCESS", "FAILURE", "REVOKED", "RETRY"}:
                        continue  # terminal — drop
                    if result.state in {"PENDING", "STARTED"} and (now - dispatched_at) > timeout:
                        # Task has been running too long — consider it stale/hung
                        print(f"  [Scheduler] Evicting stale {script} task {task_id[:8]}… "
                              f"(state={result.state}, age={int(now-dispatched_at)}s > {timeout}s timeout)")
                        continue  # drop so re-dispatch can happen
                except Exception:
                    pass  # if Celery backend is unreachable, keep the entry
                remaining.append((task_id, dispatched_at))
            self._active_tasks[script] = remaining

    def tick(self, pressures: dict) -> list[str]:
        """
        Evaluate stage eligibility for this tick.
        Returns list of script names to dispatch.
        """
        pressures = {
            script: _normalise_pressure(value)
            for script, value in pressures.items()
        }
        self._prune_completed_tasks()
        self._tick += 1
        to_dispatch = []
        self._actions = {}   # label → action string for dashboard

        # ── Global Investigation Check ───────────────────────────────────────
        active_inv = pressures.get("active_investigations", (0, 0))[0]
        strict_lock = active_inv > 0 or not ENABLE_AUTOMATED_PUBLIC_INGESTION

        # ── Downstream pressure lookup ───────────────────────────────────────
        def downstream_pressure(script):
            found_idx = PIPELINE_ORDER.index(script)
            for i in range(found_idx + 1, len(PIPELINE_ORDER)):
                nxt = PIPELINE_ORDER[i]
                if nxt in pressures:
                    if strict_lock:
                        return pressures[nxt][1] # Only care about downstream inv_pressure
                    return pressures[nxt][0]
            return 0

        # ── Stuck-stage detector ─────────────────────────────────────────────
        # A stage is STUCK when it has been dispatched ≥3 times since the last
        # time its queue depth decreased. This means Celery is consuming the
        # task but the script itself is failing silently or hung.
        STUCK_THRESHOLD = 3  # dispatches without progress before alerting

        def update_stuck(script, depth, did_dispatch):
            if did_dispatch:
                prev = self._last_depth[script]
                if prev != -1 and depth >= prev and depth > 0:
                    # Queue didn't shrink despite a dispatch — increment counter
                    self._dispatch_since[script] += 1
                else:
                    # Progress made — reset
                    self._dispatch_since[script] = 0
                    self._stuck_stages.discard(script)
                self._last_depth[script] = depth

                if self._dispatch_since[script] >= STUCK_THRESHOLD:
                    self._stuck_stages.add(script)
                else:
                    self._stuck_stages.discard(script)

        # ── Refire guard ─────────────────────────────────────────────────────
        def refire_ok(script):
            min_gap = self._REFIRE_MIN.get(script, 1)
            return (self._tick - self._last_fired[script]) >= min_gap

        def has_active(script):
            return bool(self._active_tasks.get(script, []))

        def do_dispatch(script):
            to_dispatch.append(script)
            self._last_fired[script] = self._tick


        # During an active investigation, iterate exit-closest stages first (S8→S2).
        # This ensures near-finished items drain out the back of the pipeline before
        # new upstream work is dispatched, letting the Terminator close sooner.
        stage_range = range(8, 0, -1) if strict_lock else range(1, 9)

        blocking_stage = None

        for i in stage_range:
            script = PIPELINE_ORDER[i]
            tot_depth, inv_depth = pressures.get(script, (0, 0))
            
            # Strict Lock: If an investigation is active, pretend background items do not exist
            depth = inv_depth if strict_lock else tot_depth
            
            down_pres = downstream_pressure(script)
            stuck_tag = " ⚠STUCK" if script in self._stuck_stages else ""

            if blocking_stage:
                # A deeper stage is currently holding the investigation lock
                self._actions[script] = f"{depth:4d}  {pressure_bar(depth):16s}  [LOCKED by {blocking_stage}]"
                continue

            # Determine base schedule
            if depth == 0:
                self._cooldown[script] = IDLE_COOLDOWN
                if tot_depth > 0 and strict_lock:
                    self._actions[script] = f"   0  {'':16s}  [LOCKED (bg:{tot_depth})] "
                else:
                    self._actions[script] = f"   0  {'':16s}  [IDLE]     "
                update_stuck(script, depth, False)
                continue

            if depth < LOW_THRESHOLD:
                base_cd = SLOW_COOLDOWN
            elif depth < HIGH_THRESHOLD:
                base_cd = 1
            else:
                base_cd = 0

            # Back-pressure: throttle upstream if downstream is overflowing
            if down_pres > OVERFLOW_THRESHOLD:
                base_cd = max(base_cd * 2, 2)
                bp_tag = " ⚠ BP"
            else:
                bp_tag = ""

            if self._cooldown[script] > 0:
                self._cooldown[script] -= 1
                self._actions[script] = (
                    f"{depth:4d}  {pressure_bar(depth):16s}  "
                    f"[WAIT {self._cooldown[script]:2d}t]{bp_tag}{stuck_tag}"
                )
                update_stuck(script, depth, False) # No dispatch, so no progress expected
                if strict_lock:
                    blocking_stage = self.STAGE_LABELS.get(script, script).strip()
                continue

            if has_active(script):
                self._actions[script] = (
                    f"{depth:4d}  {pressure_bar(depth):16s}  [RUNNING]{bp_tag}{stuck_tag}"
                )
                if strict_lock:
                    blocking_stage = self.STAGE_LABELS.get(script, script).strip()
                continue

            # Refire guard: don't re-dispatch if we just fired recently
            if not refire_ok(script):
                ticks_left = self._REFIRE_MIN[script] - (self._tick - self._last_fired[script])
                self._actions[script] = (
                    f"{depth:4d}  {pressure_bar(depth):16s}  "
                    f"[REFIRE {fmt_timer(ticks_left)}]{stuck_tag}"
                )
                update_stuck(script, depth, False) # No dispatch, so no progress expected
                if strict_lock:
                    blocking_stage = self.STAGE_LABELS.get(script, script).strip()
                continue

            # Ready to fire
            self._cooldown[script] = base_cd
            if depth >= HIGH_THRESHOLD:
                # BURST: dispatch with extra tasks, but capped to avoid queue flooding
                burst_count = min(1 + BURST_EXTRA, 3)
                for _ in range(burst_count):
                    do_dispatch(script)
                action = f"[BURST x{burst_count}]{bp_tag}{stuck_tag}"
            else:
                do_dispatch(script)
                label  = "SLOW" if depth < LOW_THRESHOLD else "DISPATCH"
                action = f"[{label}]{bp_tag}{stuck_tag}"
            self._actions[script] = f"{depth:4d}  {pressure_bar(depth):16s}  {action}"
            update_stuck(script, depth, True)
            
            if strict_lock:
                blocking_stage = self.STAGE_LABELS.get(script, script).strip()

        # ── Stage 1 — Ingest ─
        if not ENABLE_AUTOMATED_PUBLIC_INGESTION:
            self._actions["1_ingest.py"] = f"  --  {'':16s}  [DISABLED: CASE-LED ONLY]"
        elif strict_lock:
            self._actions["1_ingest.py"] = f"  --  {'':16s}  [LOCKED]"
        else:
            s2_pres = pressures.get("2_scrape.py", (0, 0))[0]
            if s2_pres <= OVERFLOW_THRESHOLD and refire_ok("1_ingest.py"):
                do_dispatch("1_ingest.py")
                self._actions["1_ingest.py"] = f"  --  {'':16s}  [DISPATCH]"
            else:
                self._actions["1_ingest.py"] = f"  --  {'':16s}  [IDLE]"

        # ── Stage 9 — Evolution (dispatch only when there is pending evolution work) ─
        if pressures.get("9_truth_evolution.py", (0, 0))[0] > 0 and not strict_lock:
            to_dispatch.append("9_truth_evolution.py")
            self._actions["9_truth_evolution.py"] = f"  --  {'':16s}  [DISPATCH] "
        else:
            self._actions["9_truth_evolution.py"] = f"  --  {'':16s}  [IDLE]"

        # ── Stage 10 — Revalidation (dispatch only when there is pending revalidation work) ─
        if pressures.get("10_revalidation.py", (0, 0))[0] > 0 and not strict_lock:
            to_dispatch.append("10_revalidation.py")
            self._actions["10_revalidation.py"] = f"  --  {'':16s}  [DISPATCH] "
        else:
            self._actions["10_revalidation.py"] = f"  --  {'':16s}  [IDLE]"

        # ── Stage 11 — OSINT Orchestrator (run whenever active investigations exist and no run is in flight) ─────────
        if strict_lock and not self._orchestrator_running:
            to_dispatch.append("orchestrator")
            self._actions["orchestrator"] = f"  --  {'':16s}  [DISPATCH] "
        else:
            self._actions["orchestrator"] = (
                f"  --  {'':16s}  [IDLE]"
            )

        return to_dispatch

    def dashboard(self, pressures: dict) -> str:
        """Render a full-width ASCII pipeline dashboard."""
        W   = 64
        now = time.strftime('%Y-%m-%d %H:%M:%S')
        lines = []
        lines.append("╔" + "═" * W + "╗")
        lines.append(f"║  TRUTH PIPELINE MONITOR  [{now}]  ║")
        lines.append("╠══ QUEUE DEPTHS " + "═" * (W - 15) + "╣")

        for script in PIPELINE_ORDER:
            label  = self.STAGE_LABELS.get(script, script)
            action = self._actions.get(script, "  --")
            lines.append(f"║  {label} → {action}  ║")

        # Back-pressure summary row
        lines.append("╠══ BACK-PRESSURE " + "═" * (W - 16) + "╣")
        bp_parts = []
        pairs = [
            ("1_ingest.py",        "2_scrape.py",        "S1→S2"),
            ("3_classification.py","4_extraction.py",    "S3→S4"),
            ("5_resolution.py",    "6_deduplication.py", "S5→S6"),
            ("7_cross_reference.py","8_graph_mutation.py","S7→S8"),
        ]
        for up, down, lbl in pairs:
            down_tot, down_inv = pressures.get(down, (0, 0))
            down_p = down_inv if (pressures.get("active_investigations", (0, 0))[0] > 0) else down_tot
            state  = "OVERFLOW" if down_p > OVERFLOW_THRESHOLD else ("HIGH" if down_p > HIGH_THRESHOLD else "OK")
            bp_parts.append(f"{lbl}:{state}")
        bp_line = "  ".join(bp_parts)
        lines.append(f"║  {bp_line:<{W-2}}║")

        # Graph committed total
        try:
            conn = psycopg2.connect(DATABASE_URL)
            conn.autocommit = True
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) FROM extracted_claims WHERE status='GRAPH_COMMITTED'")
            committed = cur.fetchone()[0]
            cur.close()
            conn.close()
        except Exception:
            committed = "?"
        lines.append("╠══ TOTALS " + "═" * (W - 9) + "╣")
        lines.append(f"║  Neo4j claims committed: {committed:<{W-25}}║")

        lines.append("╚" + "═" * W + "╝")
        return "\n".join(lines)


# ─────────────────────────────────────────────────────────────────────────────
# MAIN
# ─────────────────────────────────────────────────────────────────────────────

# ── Lazy-import OSINT orchestrator (avoids import overhead when not needed) ──
def _run_osint_orchestrator(neo4j_driver=None):
    try:
        from orchestrator import run_orchestrator_tick  # type: ignore
        run_orchestrator_tick(neo4j_driver=neo4j_driver)
    except Exception as e:
        print(f"[Orchestrator] Error during tick: {e}")


def _has_active_investigations() -> bool:
    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()
        cur.execute("SELECT COUNT(*) FROM investigations WHERE status = 'ACTIVE'")
        active_count = cur.fetchone()[0]
        cur.close()
        conn.close()
        return bool(active_count)
    except Exception as e:
        print(f"[Startup] Failed to check active investigations: {e}")
        return False


def _ensure_schema() -> None:
    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()
        print("[Startup] Running auto-migrations...")
        
        # Ensure investigation_leads has context column
        cur.execute("""
            DO $$
            BEGIN
                IF NOT EXISTS (
                    SELECT 1 
                    FROM information_schema.columns 
                    WHERE table_name='investigation_leads' AND column_name='context'
                ) THEN
                    ALTER TABLE investigation_leads ADD COLUMN context TEXT;
                    RAISE NOTICE 'Added context column to investigation_leads';
                END IF;
            END
            $$;
        """)
        cur.execute("""
            ALTER TABLE investigation_leads
                ADD COLUMN IF NOT EXISTS search_attempts INTEGER NOT NULL DEFAULT 0,
                ADD COLUMN IF NOT EXISTS next_search_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS last_search_error TEXT;
        """)
        cur.execute("""
            ALTER TABLE extracted_claims
                ADD COLUMN IF NOT EXISTS resolution_started_at TIMESTAMP WITH TIME ZONE;
        """)
        
        cur.close()
        conn.close()
    except Exception as e:
        print(f"[Startup] Failed to run schema auto-migrations: {e}")

def main():
    print("=== AI Engine Pipeline Orchestrator (Smart Adaptive Dispatcher) ===")
    
    _ensure_schema()

    def signal_handler(sig, frame):
        print("\n[Orchestrator] Stopping. Note: kill Celery workers separately if needed.")
        sys.exit(0)

    signal.signal(signal.SIGINT,  signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    scheduler = StageScheduler()

    print(f"[+] Smart dispatcher online. Tick interval: {TICK_INTERVAL}s")
    print(f"[+] Thresholds: LOW={LOW_THRESHOLD} | HIGH={HIGH_THRESHOLD} | OVERFLOW={OVERFLOW_THRESHOLD}")
    print(f"[+] Press Ctrl+C to shut down.\n")

    # --- Run OSINT orchestrator once immediately to kick off investigations ---
    try:
        if _has_active_investigations():
            print("[Orchestrator] Active investigations detected on startup. Running immediate sweep...")
            _run_osint_orchestrator()
        else:
            print("[Orchestrator] No active investigations found at startup.")
    except Exception as e:
        print(f"[Orchestrator] Initial run failed: {e}")

    # Tier-3 timer (separate cadence — every 15 min)
    last_tier3: float = 0.0

    try:
        while True:
            tick_start = time.time()

            # 1. Measure queue depths
            pressures = get_pressure_map()

            # 2. Decide what to dispatch
            to_dispatch = scheduler.tick(pressures)

            # 3. Dispatch to Celery (skip orchestrator — runs in-process)
            dispatched = []
            
            # ALWAYS run the orchestrator FIRST if it needs to run, so it can inject investigation leads
            # before we spin up pipeline workers. This prevents workers from picking up background
            # tasks if an investigation just started.
            if "orchestrator" in to_dispatch:
                scheduler._orchestrator_running = True
                try:
                    _run_osint_orchestrator()
                finally:
                    scheduler._orchestrator_running = False
                dispatched.append("orchestrator")
                to_dispatch.remove("orchestrator")
                
            for script in to_dispatch:
                try:
                    task = launch_pipeline_stage.delay(script)
                    scheduler._active_tasks.setdefault(script, []).append((task.id, time.time()))
                    dispatched.append(script)
                    time.sleep(0.3)
                except Exception as e:
                    print(f"  [Dispatch ERROR] {script}: {e}")

            # 4. Tier-3 ingestion on its own 15-min timer
            now = time.time()
            if ENABLE_AUTOMATED_PUBLIC_INGESTION and now - last_tier3 > 900:
                try:
                    run_tier3_ingestion.delay()
                    last_tier3 = now
                except Exception as e:
                    print(f"  [Tier3 Dispatch ERROR] {e}")

            # 5. Print dashboard
            dash = scheduler.dashboard(pressures)
            print(dash, flush=True)
            if dispatched:
                print(f"  → Dispatched {len(dispatched)} task(s): "
                      f"{', '.join(s.replace('.py','') for s in dispatched)}", flush=True)

            # 6. Sleep for remaining tick time
            elapsed = time.time() - tick_start
            sleep_for = max(0.0, float(TICK_INTERVAL) - elapsed)
            time.sleep(sleep_for)

    except Exception as e:
        print(f"[Orchestrator] Fatal error: {e}")
        signal_handler(None, None)


if __name__ == "__main__":
    main()
