from pathlib import Path

import pytest

from ai_engine import migrations


class FakeCursor:
    def __init__(self, state):
        self.state = state
        self.rows = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def execute(self, query, params=None):
        normalized = query.strip().lower()
        if normalized.startswith("select version from schema_migrations"):
            self.rows = [(version,) for version in sorted(self.state["versions"])]
        elif normalized.startswith("select 1 from schema_migrations"):
            self.rows = [(1,)] if params[0] in self.state["versions"] else []
        elif normalized.startswith("insert into schema_migrations"):
            self.state["versions"].add(params[0])
        elif query.strip().startswith("-- Canonical PostgreSQL schema migration"):
            self.state["applied_sql"].append(query)
        elif query.strip() in {"SELECT 1;", "SELECT 2;"}:
            self.state["applied_sql"].append(query.strip())
        elif normalized == "rollback":
            self.state["rollbacks"] += 1
        elif "FAIL_MIGRATION" in query:
            raise RuntimeError("migration SQL failed")

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.rows[0] if self.rows else None


class FakeConnection:
    def __init__(self, state):
        self.state = state
        self.autocommit = False

    def cursor(self):
        return FakeCursor(self.state)

    def close(self):
        self.state["closed"] += 1


def test_postgres_migrations_are_ordered_and_applied_once(tmp_path, monkeypatch):
    (tmp_path / "0002_second.sql").write_text("SELECT 2;", encoding="utf-8")
    (tmp_path / "0001_first.sql").write_text(
        "-- Canonical PostgreSQL schema migration\nSELECT 1;",
        encoding="utf-8",
    )
    state = {"versions": set(), "applied_sql": [], "closed": 0, "rollbacks": 0}
    monkeypatch.setattr(migrations, "POSTGRES_MIGRATIONS_DIR", tmp_path)
    monkeypatch.setattr(
        migrations.psycopg2,
        "connect",
        lambda database_url: FakeConnection(state),
    )

    migrations.run_postgres_migrations("postgresql://test")
    migrations.run_postgres_migrations("postgresql://test")

    assert state["versions"] == {"0001_first", "0002_second"}
    assert [sql.splitlines()[0] for sql in state["applied_sql"][:1]] == [
        "-- Canonical PostgreSQL schema migration"
    ]
    assert state["applied_sql"][1:] == ["SELECT 2;"]
    assert state["closed"] == 2


def test_failed_postgres_migration_rolls_back_without_recording_version(tmp_path, monkeypatch):
    (tmp_path / "0001_broken.sql").write_text("FAIL_MIGRATION", encoding="utf-8")
    state = {"versions": set(), "applied_sql": [], "closed": 0, "rollbacks": 0}
    monkeypatch.setattr(migrations, "POSTGRES_MIGRATIONS_DIR", tmp_path)
    monkeypatch.setattr(
        migrations.psycopg2,
        "connect",
        lambda database_url: FakeConnection(state),
    )

    with pytest.raises(RuntimeError, match="PostgreSQL migration 0001_broken failed"):
        migrations.run_postgres_migrations("postgresql://test")

    assert state["versions"] == set()
    assert state["rollbacks"] == 1
    assert state["closed"] == 1
