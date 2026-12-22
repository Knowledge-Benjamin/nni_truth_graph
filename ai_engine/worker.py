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
import subprocess
import psycopg2  # type: ignore
from dotenv import load_dotenv  # type: ignore

# Force UTF-8 stdout so Unicode box-drawing characters don't crash on Windows
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')  # type: ignore

from tasks import (
    INVESTIGATION_STAGE_QUEUE_QUERIES,
    UNTRIAGED_INVESTIGATIONS_QUERY,
)  # type: ignore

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

# ─────────────────────────────────────────────────────────────────────────────
# QUEUE-DEPTH QUERIES — one per stage
# ─────────────────────────────────────────────────────────────────────────────
PRESSURE_QUERIES = {
    "active_investigations": """
        SELECT COUNT(*) FROM investigations WHERE status = 'ACTIVE'
    """,
    "graph_projection_pending": """
        SELECT COUNT(*), COUNT(*) FILTER (WHERE i.status = 'ACTIVE')
        FROM graph_projection_outbox gpo
        JOIN extracted_claims ec ON ec.id = gpo.claim_id
        JOIN raw_articles ra ON ra.id = ec.article_id
        JOIN raw_urls ru ON ru.id = ra.url_id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE gpo.processed_at IS NULL
    """,
    "untriaged_investigations": UNTRIAGED_INVESTIGATIONS_QUERY,
    **{
        stage: query.replace("SELECT COUNT(*)", "SELECT COUNT(*), COUNT(*)", 1)
        for stage, query in INVESTIGATION_STAGE_QUEUE_QUERIES.items()
    },
    "human_review_held": """
        SELECT COUNT(*), COUNT(*) FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id
        JOIN raw_urls ru ON ra.url_id = ru.id
        JOIN investigations i ON i.id = ru.investigation_id
        WHERE ec.pipeline_stage = 'STAGE_HELD_FOR_REVIEW'
          AND ec.status IN ('HUMAN_REVIEW', 'AUTO_REJECT')
          AND i.status = 'ACTIVE'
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
    conn = psycopg2.connect(DATABASE_URL)
    try:
        conn.autocommit = True
        cur = conn.cursor()
        for script, query in PRESSURE_QUERIES.items():
            try:
                cur.execute(query)
                row = cur.fetchone()
                if row is None:
                    raise RuntimeError("queue pressure query returned no row")
                if len(row) >= 2:
                    # total, inv
                    pressures[script] = (row[0] or 0, row[1] or 0)
                else:
                    pressures[script] = (row[0] or 0, 0)
            except psycopg2.OperationalError:
                raise
            except Exception as error:
                raise RuntimeError(
                    f"Unable to read pipeline queue pressure for {script}"
                ) from error
        cur.close()
    finally:
        conn.close()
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


def _launch_stage_process(script: str) -> subprocess.Popen:
    worker_dir = os.path.dirname(os.path.abspath(__file__))
    return subprocess.Popen(
        [sys.executable, os.path.join(worker_dir, "tasks.py"), script],
        cwd=worker_dir,
    )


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
        # (prevents starting redundant stage processes)
        self._REFIRE_MIN = {
            "2_scrape.py":         2,   # Scraping is fast per-item, OK to re-dispatch often
            "2a_video_scrape.py":  4,   # yt-dlp + whisper transcription takes a bit longer
            "3_classification.py": 2,
            "4_extraction.py":     4,   # LLM — give it time
            "5_resolution.py":     4,   # Serper + HF — slow
            "6_deduplication.py":  2,
            "7_cross_reference.py":3,
            "8_graph_mutation.py": 2,   # Fast DB writes
        }
        self._last_fired: dict[str, int] = {s: -999 for s in PIPELINE_ORDER}  # tick of last dispatch
        self._actions: dict[str, str] = {}
        # active_tasks: script -> list of (process, dispatched_wall_time)
        self._active_tasks: dict[str, list[tuple]] = {s: [] for s in PIPELINE_ORDER}
        # Max wall-clock seconds before a stage process is terminated as hung.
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
            for process, dispatched_at in entries:
                return_code = process.poll()
                if return_code is not None:
                    if return_code != 0:
                        print(
                            f"  [Scheduler] {script} process exited with status "
                            f"{return_code}."
                        )
                    continue
                age = now - dispatched_at
                if age > timeout:
                    print(
                        f"  [Scheduler] Terminating stale {script} process "
                        f"(age={int(age)}s > {timeout}s timeout)."
                    )
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
                    continue
                remaining.append((process, dispatched_at))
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
        strict_lock = active_inv > 0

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
        # time its queue depth decreased, indicating repeated stage failures.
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

        if not strict_lock:
            for script in PIPELINE_ORDER:
                self._actions[script] = f"  --  {'':16s}  [IDLE: no active investigation]"
            for script in ("9_truth_evolution.py", "10_revalidation.py"):
                self._actions[script] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"
            self._actions["orchestrator"] = f"  --  {'':16s}  [IDLE: no active investigation]"
            return []

        # Case-led work always advances from URL scraping through downstream stages.
        stage_range = range(1, 9)

        blocking_stage = None

        if strict_lock and any(has_active(script) for script in PIPELINE_ORDER):
            for script in PIPELINE_ORDER[1:9]:
                self._actions[script] = f"  --  {'':16s}  [LOCKED: stage running]"
            self._actions["1_ingest.py"] = f"  --  {'':16s}  [LOCKED]"
            self._actions["9_truth_evolution.py"] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"
            self._actions["10_revalidation.py"] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"
            self._actions["orchestrator"] = f"  --  {'':16s}  [LOCKED: stage running]"
            return []

        untriaged_count = pressures.get("untriaged_investigations", (0, 0))[0]
        if untriaged_count > 0:
            for script in PIPELINE_ORDER[1:9]:
                depth = pressures.get(script, (0, 0))[1]
                self._actions[script] = (
                    f"{depth:4d}  {pressure_bar(depth):16s}  [WAIT: investigation triage]"
                )
            self._actions["1_ingest.py"] = f"  --  {'':16s}  [DISABLED: investigation-only]"
            self._actions["9_truth_evolution.py"] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"
            self._actions["10_revalidation.py"] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"
            self._actions["orchestrator"] = f"  --  {'':16s}  [DISPATCH: triage required]"
            return ["orchestrator"]

        for i in stage_range:
            script = PIPELINE_ORDER[i]
            tot_depth, inv_depth = pressures.get(script, (0, 0))
            
            # Strict Lock: If an investigation is active, pretend background items do not exist
            depth = inv_depth
            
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
                # Investigation work advances one stage task at a time.
                burst_count = 1
                for _ in range(burst_count):
                    do_dispatch(script)
                action = (
                    f"[DISPATCH]{bp_tag}{stuck_tag}"
                    if strict_lock
                    else f"[BURST x{burst_count}]{bp_tag}{stuck_tag}"
                )
            else:
                do_dispatch(script)
                label  = "SLOW" if depth < LOW_THRESHOLD else "DISPATCH"
                action = f"[{label}]{bp_tag}{stuck_tag}"
            self._actions[script] = f"{depth:4d}  {pressure_bar(depth):16s}  {action}"
            update_stuck(script, depth, True)
            
            if strict_lock:
                blocking_stage = self.STAGE_LABELS.get(script, script).strip()
                break

        self._actions["1_ingest.py"] = f"  --  {'':16s}  [DISABLED: investigation-only]"
        self._actions["9_truth_evolution.py"] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"
        self._actions["10_revalidation.py"] = f"  --  {'':16s}  [GLOBAL: separate maintenance]"

        # ── Stage 11 — OSINT Orchestrator (run whenever active investigations exist and no run is in flight) ─────────
        pipeline_work = any(
            pressures.get(script, (0, 0))[1] > 0
            for script in PIPELINE_ORDER[1:9]
        ) or pressures.get("graph_projection_pending", (0, 0))[1] > 0
        pipeline_running = any(has_active(script) for script in PIPELINE_ORDER)
        if not pipeline_work and not pipeline_running and not self._orchestrator_running:
            to_dispatch.append("orchestrator")
            self._actions["orchestrator"] = f"  --  {'':16s}  [DISPATCH] "
        elif pipeline_work or pipeline_running:
            self._actions["orchestrator"] = f"  --  {'':16s}  [LOCKED: pipeline work]"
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


def _stop_stage_processes(scheduler: StageScheduler) -> None:
    for entries in scheduler._active_tasks.values():
        for process, _dispatched_at in entries:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def _ensure_schema() -> None:
    conn = psycopg2.connect(DATABASE_URL)
    try:
        conn.autocommit = True
        cur = conn.cursor()
        print("[Startup] Verifying scheduler schema...")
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
    finally:
        conn.close()

def main():
    print("=== AI Engine Pipeline Orchestrator (Smart Adaptive Dispatcher) ===")
    
    _ensure_schema()
    scheduler = StageScheduler()

    def signal_handler(sig, frame):
        print("\n[Orchestrator] Stopping.")
        _stop_stage_processes(scheduler)
        sys.exit(0)

    signal.signal(signal.SIGINT,  signal_handler)
    signal.signal(signal.SIGTERM, signal_handler)

    print(f"[+] Smart dispatcher online. Tick interval: {TICK_INTERVAL}s")
    print(f"[+] Thresholds: LOW={LOW_THRESHOLD} | HIGH={HIGH_THRESHOLD} | OVERFLOW={OVERFLOW_THRESHOLD}")
    print(f"[+] Press Ctrl+C to shut down.\n")

    try:
        while True:
            tick_start = time.time()

            # 1. Measure queue depths
            try:
                pressures = get_pressure_map()
            except psycopg2.OperationalError as error:
                print(
                    "[Monitor] Database unavailable; skipping dispatch and retrying "
                    f"next tick: {error}"
                )
                time.sleep(TICK_INTERVAL)
                continue

            # 2. Decide what to dispatch
            to_dispatch = scheduler.tick(pressures)

            # 3. Dispatch each eligible stage in its own supervised process.
            dispatched = []
            
            # The scheduler only releases orchestration when no investigation pipeline stage is queued or running.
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
                    stage_process = _launch_stage_process(script)
                    scheduler._active_tasks.setdefault(script, []).append(
                        (stage_process, time.time())
                    )
                    dispatched.append(script)
                except Exception as e:
                    print(f"  [Dispatch ERROR] {script}: {e}")

            # 4. Print dashboard
            dash = scheduler.dashboard(pressures)
            print(dash, flush=True)
            if dispatched:
                print(f"  → Dispatched {len(dispatched)} task(s): "
                      f"{', '.join(s.replace('.py','') for s in dispatched)}", flush=True)

            # 5. Sleep for remaining tick time
            elapsed = time.time() - tick_start
            sleep_for = max(0.0, float(TICK_INTERVAL) - elapsed)
            time.sleep(sleep_for)

    except Exception as e:
        print(f"[Orchestrator] Fatal error: {e}")
        _stop_stage_processes(scheduler)
        raise


if __name__ == "__main__":
    main()
