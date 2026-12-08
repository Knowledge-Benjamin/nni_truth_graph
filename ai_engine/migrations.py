import json
import os
from pathlib import Path
from typing import Any

import psycopg2
from dotenv import load_dotenv
from neo4j import GraphDatabase


REPOSITORY_ROOT = Path(__file__).resolve().parent.parent
POSTGRES_MIGRATIONS_DIR = REPOSITORY_ROOT / "database" / "migrations"
NEO4J_MIGRATION_FILE = POSTGRES_MIGRATIONS_DIR / "neo4j.json"
MIGRATION_LOCK_KEY = 1234567890


def _database_url() -> str:
    load_dotenv(REPOSITORY_ROOT / "ai_engine" / ".env")
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required to run database migrations")
    return database_url


def _migration_files() -> list[Path]:
    migrations = sorted(POSTGRES_MIGRATIONS_DIR.glob("[0-9][0-9][0-9][0-9]_*.sql"))
    if not migrations:
        raise RuntimeError(f"No PostgreSQL migrations found in {POSTGRES_MIGRATIONS_DIR}")
    return migrations


def _ensure_migration_table(cursor: Any) -> None:
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
    """)


def run_postgres_migrations(database_url: str | None = None) -> None:
    database_url = database_url or _database_url()
    connection = psycopg2.connect(database_url)
    lock_acquired = False
    try:
        connection.autocommit = True
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_KEY,))
            lock_acquired = True
            _ensure_migration_table(cursor)
            cursor.execute("SELECT version FROM schema_migrations")
            applied = {row[0] for row in cursor.fetchall()}

            for migration_path in _migration_files():
                version = migration_path.stem
                if version in applied:
                    continue
                sql = migration_path.read_text(encoding="utf-8")
                try:
                    cursor.execute("BEGIN")
                    cursor.execute(sql)
                    cursor.execute(
                        "INSERT INTO schema_migrations (version) VALUES (%s)",
                        (version,),
                    )
                    cursor.execute("COMMIT")
                    applied.add(version)
                    print(f"[Migrations] Applied PostgreSQL migration {version}")
                except Exception as error:
                    cursor.execute("ROLLBACK")
                    raise RuntimeError(
                        f"PostgreSQL migration {version} failed"
                    ) from error
    finally:
        try:
            if lock_acquired:
                with connection.cursor() as cursor:
                    cursor.execute("SELECT pg_advisory_unlock(%s)", (MIGRATION_LOCK_KEY,))
        finally:
            connection.close()


def run_neo4j_migrations(database_url: str | None = None) -> None:
    database_url = database_url or _database_url()
    load_dotenv(REPOSITORY_ROOT / "ai_engine" / ".env")
    uri = os.getenv("NEO4J_URI")
    username = os.getenv("NEO4J_USER")
    password = os.getenv("NEO4J_PASSWORD")
    if not all((uri, username, password)):
        raise RuntimeError("NEO4J_URI, NEO4J_USER, and NEO4J_PASSWORD are required")
    assert uri is not None and username is not None and password is not None

    migration = json.loads(NEO4J_MIGRATION_FILE.read_text(encoding="utf-8"))
    version = f"neo4j:{migration['version']}"
    connection = psycopg2.connect(database_url)
    driver = None
    lock_acquired = False
    registry_transaction = False
    try:
        connection.autocommit = True
        with connection.cursor() as cursor:
            cursor.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK_KEY,))
            lock_acquired = True
            _ensure_migration_table(cursor)
            cursor.execute(
                "SELECT 1 FROM schema_migrations WHERE version = %s",
                (version,),
            )
            if cursor.fetchone():
                return

            driver = GraphDatabase.driver(uri, auth=(username, password))
            with driver.session() as session:
                session.run("RETURN 1").consume()
                for statement in migration["statements"]:
                    session.run(statement).consume()

            cursor.execute("BEGIN")
            registry_transaction = True
            cursor.execute(
                "INSERT INTO schema_migrations (version) VALUES (%s)",
                (version,),
            )
            cursor.execute("COMMIT")
            registry_transaction = False
            print(f"[Migrations] Applied Neo4j migration {migration['version']}")
    except Exception as error:
        if registry_transaction:
            with connection.cursor() as cursor:
                cursor.execute("ROLLBACK")
        raise RuntimeError(f"Neo4j migration {migration['version']} failed") from error
    finally:
        try:
            if lock_acquired:
                with connection.cursor() as cursor:
                    cursor.execute("SELECT pg_advisory_unlock(%s)", (MIGRATION_LOCK_KEY,))
        finally:
            if driver is not None:
                driver.close()
            connection.close()


def run_migrations() -> None:
    database_url = _database_url()
    run_postgres_migrations(database_url)
    run_neo4j_migrations(database_url)
