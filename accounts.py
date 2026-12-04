"""Local workspace accounts and revocable browser sessions."""

import hashlib
import hmac
import re
import secrets
import sqlite3
import time
from collections import deque
from contextlib import closing
from threading import Lock


SESSION_SECONDS = 12 * 60 * 60
PASSWORD_ITERATIONS = 600_000


class AccessError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def password_digest(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PASSWORD_ITERATIONS)


def token_digest(token):
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def validate_email(email):
    if not isinstance(email, str) or len(email) > 254 or not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email.strip()):
        raise ValueError("Enter a valid email address.")
    return email.strip().casefold()


def validate_password(password):
    if not isinstance(password, str) or not 12 <= len(password) <= 128:
        raise ValueError("Use a password between 12 and 128 characters.")


class Accounts:
    def __init__(self, database, requested=False):
        self.database = database
        self.requested = requested
        self.login_lock = Lock()
        self.failures = deque()
        with closing(sqlite3.connect(database)) as conn, conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS workspace_members (
                    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
                    role TEXT NOT NULL CHECK(role IN ('owner', 'analyst')),
                    salt BLOB NOT NULL, password_hash BLOB NOT NULL,
                    active INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS workspace_sessions (
                    token_hash TEXT PRIMARY KEY, member_id INTEGER NOT NULL, expires INTEGER NOT NULL
                );
            """)

    def state(self, token):
        with closing(sqlite3.connect(self.database)) as conn:
            conn.row_factory = sqlite3.Row
            initialized = conn.execute("SELECT 1 FROM workspace_members LIMIT 1").fetchone() is not None
            member = None
            if token and re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
                member = conn.execute("""
                    SELECT m.id,m.name,m.email,m.role FROM workspace_sessions s
                    JOIN workspace_members m ON m.id=s.member_id
                    WHERE s.token_hash=? AND s.expires>? AND m.active=1
                """, (token_digest(token), int(time.time()))).fetchone()
        return {"enabled": self.requested or initialized, "setup_required": self.requested and not initialized,
                "member": dict(member) if member else None}

    @staticmethod
    def _session(conn, member_id):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        conn.execute("DELETE FROM workspace_sessions WHERE expires <= ?", (now,))
        conn.execute("INSERT INTO workspace_sessions VALUES(?,?,?)",
                     (token_digest(token), member_id, now + SESSION_SECONDS))
        return token

    def create(self, name, email, password, role, first=False):
        email = validate_email(email)
        validate_password(password)
        salt = secrets.token_bytes(16)
        hashed = password_digest(password, salt)
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if first and (not self.requested or conn.execute("SELECT 1 FROM workspace_members LIMIT 1").fetchone()):
                raise AccessError(409, "Initial owner setup is unavailable.")
            try:
                member_id = conn.execute("""
                    INSERT INTO workspace_members(name,email,role,salt,password_hash) VALUES(?,?,?,?,?)
                """, (name, email, role, salt, hashed)).lastrowid
            except sqlite3.IntegrityError:
                raise AccessError(409, "That email is already registered.") from None
            return self._session(conn, member_id) if first else None

    def signin(self, email, password):
        email = validate_email(email)
        if not isinstance(password, str) or not 1 <= len(password) <= 128:
            raise AccessError(401, "Email or password is incorrect.")
        with self.login_lock, closing(sqlite3.connect(self.database)) as conn, conn:
            now = time.monotonic()
            while self.failures and now - self.failures[0] >= 60:
                self.failures.popleft()
            if len(self.failures) >= 8:
                raise AccessError(429, "Too many sign-in attempts. Try again in one minute.")
            row = conn.execute("SELECT id,salt,password_hash,active FROM workspace_members WHERE email=?",
                               (email,)).fetchone()
            salt, expected = (row[1], row[2]) if row else (bytes(16), bytes(32))
            matches = hmac.compare_digest(password_digest(password, salt), expected)
            if not matches or not row or not row[3]:
                self.failures.append(now)
                raise AccessError(401, "Email or password is incorrect.")
            return self._session(conn, row[0])

    def signout(self, token):
        if token and re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            with closing(sqlite3.connect(self.database)) as conn, conn:
                conn.execute("DELETE FROM workspace_sessions WHERE token_hash=?", (token_digest(token),))

    def members(self):
        with closing(sqlite3.connect(self.database)) as conn:
            conn.row_factory = sqlite3.Row
            return [dict(row) for row in conn.execute(
                "SELECT id,name,email,role,active FROM workspace_members ORDER BY id"
            )]

    def disable_analyst(self, member_id):
        with closing(sqlite3.connect(self.database)) as conn, conn:
            changed = conn.execute("UPDATE workspace_members SET active=0 WHERE role='analyst' AND id=?", (member_id,))
            if not changed.rowcount:
                raise AccessError(404, "Analyst account not found.")
            conn.execute("DELETE FROM workspace_sessions WHERE member_id=?", (member_id,))
