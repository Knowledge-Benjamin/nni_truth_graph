import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from ai_engine.migrations import run_postgres_migrations


def run_migration() -> None:
    run_postgres_migrations()


if __name__ == "__main__":
    run_migration()
