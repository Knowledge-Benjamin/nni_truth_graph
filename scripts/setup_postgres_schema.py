import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ai_engine.migrations import run_postgres_migrations


def setup_postgres_schema() -> None:
    run_postgres_migrations()


if __name__ == "__main__":
    setup_postgres_schema()
