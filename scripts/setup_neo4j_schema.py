import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from ai_engine.migrations import run_neo4j_migrations


if __name__ == "__main__":
    run_neo4j_migrations()
