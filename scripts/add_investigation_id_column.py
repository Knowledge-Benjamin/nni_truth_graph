import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ai_engine.migrations import run_postgres_migrations


def add_investigation_id_column() -> None:
    run_postgres_migrations()


if __name__ == "__main__":
    add_investigation_id_column()
