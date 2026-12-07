#!/usr/bin/env python3
"""Create or promote the initial application administrator."""
import getpass
import os
from pathlib import Path

import bcrypt
import psycopg2
from dotenv import load_dotenv

ADMIN_EMAIL = "cbrainic@gmail.com"


def seed_admin():
    env_path = Path(__file__).resolve().parents[1] / ".env"
    load_dotenv(dotenv_path=env_path)
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is not set in ai_engine/.env")

    print(
        "This will create the admin account or promote the existing account "
        "and replace its password."
    )
    if input("Continue? [y/N] ").strip().lower() not in ("y", "yes"):
        print("Admin bootstrap cancelled.")
        return

    password = getpass.getpass("Enter a new admin password (minimum 12 characters): ")
    if len(password) < 12:
        raise ValueError("Password must be at least 12 characters.")
    confirmation = getpass.getpass("Confirm the new admin password: ")
    if password != confirmation:
        raise ValueError("Passwords do not match.")

    password_hash = bcrypt.hashpw(
        password.encode("utf-8"),
        bcrypt.gensalt(rounds=12),
    ).decode("ascii")

    conn = psycopg2.connect(database_url)
    try:
        with conn:
            with conn.cursor() as cursor:
                cursor.execute(
                    "SELECT id FROM auth_users WHERE LOWER(email) = LOWER(%s) FOR UPDATE",
                    (ADMIN_EMAIL,),
                )
                existing_user = cursor.fetchone()
                if existing_user:
                    cursor.execute(
                        "UPDATE auth_users SET password_hash = %s, role = 'admin' WHERE id = %s",
                        (password_hash, existing_user[0]),
                    )
                    action = "updated"
                else:
                    cursor.execute(
                        "INSERT INTO auth_users (email, password_hash, role) "
                        "VALUES (%s, %s, 'admin')",
                        (ADMIN_EMAIL, password_hash),
                    )
                    action = "created"
    finally:
        conn.close()

    print(f"Admin account {action} for {ADMIN_EMAIL}. The password was not displayed.")


if __name__ == "__main__":
    seed_admin()
