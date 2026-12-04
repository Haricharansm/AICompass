"""Local agent registry, bearer keys, and transactional gateway quotas."""

import hashlib
import json
import re
import secrets
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


class GatewayDenied(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def key_digest(token):
    return hashlib.sha256(token.encode("ascii")).hexdigest()


class Gateway:
    def __init__(self, database, routes_path, providers):
        self.database = database
        self.routes = {}
        if routes_path:
            raw = json.loads(Path(routes_path).read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                raise ValueError("Gateway routes must be a JSON object keyed by route name.")
            for alias, route in raw.items():
                if (not re.fullmatch(r"[a-zA-Z0-9_-]{1,60}", alias) or not isinstance(route, dict)
                        or route.get("provider") not in sorted(providers)):
                    raise ValueError("Invalid gateway route name or provider.")
                model = route.get("model")
                credential_env = route.get("credential_env")
                if (not isinstance(model, str) or not re.fullmatch(r"[a-zA-Z0-9._:/-]{1,250}", model)
                        or not isinstance(credential_env, str) or not re.fullmatch(r"[A-Z_][A-Z0-9_]*", credential_env)):
                    raise ValueError("Each gateway route needs a model and credential environment variable name.")
                self.routes[alias] = route
        with closing(sqlite3.connect(database)) as conn, conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS gateway_agents (
                    id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL,
                    route TEXT NOT NULL, per_minute INTEGER NOT NULL, per_month INTEGER NOT NULL,
                    key_hash TEXT UNIQUE
                );
                CREATE TABLE IF NOT EXISTS gateway_audit (
                    id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL, agent_id INTEGER NOT NULL,
                    event TEXT NOT NULL, status INTEGER
                );
                CREATE INDEX IF NOT EXISTS gateway_audit_quota
                    ON gateway_audit(agent_id, event, timestamp);
            """)

    @staticmethod
    def _audit(conn, agent_id, event, status=None, timestamp=None):
        return conn.execute(
            "INSERT INTO gateway_audit(timestamp,agent_id,event,status) VALUES(?,?,?,?)",
            (timestamp or datetime.now(timezone.utc).isoformat(), agent_id, event, status)
        ).lastrowid

    def inventory(self):
        with closing(sqlite3.connect(self.database)) as conn:
            conn.row_factory = sqlite3.Row
            agents = [dict(row) for row in conn.execute("""
                SELECT id,name,owner,route,per_minute,per_month,key_hash IS NOT NULL AS active
                FROM gateway_agents ORDER BY id DESC
            """)]
            audit = [dict(row) for row in conn.execute("""
                SELECT gateway_audit.*, gateway_agents.name
                FROM gateway_audit JOIN gateway_agents ON gateway_agents.id = gateway_audit.agent_id
                ORDER BY gateway_audit.id DESC LIMIT 50
            """)]
        routes = [{"alias": alias, "provider": route["provider"], "model": route["model"]}
                  for alias, route in self.routes.items()]
        return {"agents": agents, "routes": routes, "audit": audit}

    def register(self, name, owner, route, per_minute, per_month):
        if route not in self.routes:
            raise ValueError("Choose a configured route.")
        if type(per_minute) is not int or not 1 <= per_minute <= 600:
            raise ValueError("Requests per minute must be between 1 and 600.")
        if type(per_month) is not int or not 1 <= per_month <= 1000000:
            raise ValueError("Monthly requests must be between 1 and 1,000,000.")
        token = "rp_" + secrets.token_urlsafe(32)
        with closing(sqlite3.connect(self.database)) as conn, conn:
            agent_id = conn.execute("""
                INSERT INTO gateway_agents(name,owner,route,per_minute,per_month,key_hash)
                VALUES(?,?,?,?,?,?)
            """, (name, owner, route, per_minute, per_month, key_digest(token))).lastrowid
            self._audit(conn, agent_id, "Registered")
        return token

    def change_key(self, agent_id, action):
        if action not in ("rotate", "revoke"):
            raise ValueError("Choose rotate or revoke.")
        token = "rp_" + secrets.token_urlsafe(32) if action == "rotate" else None
        with closing(sqlite3.connect(self.database)) as conn, conn:
            changed = conn.execute("UPDATE gateway_agents SET key_hash = ? WHERE id = ?",
                                   (key_digest(token) if token else None, agent_id))
            if not changed.rowcount:
                raise GatewayDenied(404, "Agent not found.")
            self._audit(conn, agent_id, "Key rotated" if token else "Key revoked")
        return token

    def admit(self, authorization, prepare_route):
        if not re.fullmatch(r"Bearer rp_[A-Za-z0-9_-]{43}", authorization):
            raise GatewayDenied(401, "Provide a valid agent bearer key.")
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.row_factory = sqlite3.Row
            # Serialize the quota check and reservation across server threads.
            conn.execute("BEGIN IMMEDIATE")
            agent = conn.execute("SELECT * FROM gateway_agents WHERE key_hash = ?",
                                 (key_digest(authorization[7:]),)).fetchone()
            if agent is None:
                raise GatewayDenied(401, "Agent key is invalid or revoked.")
            route = self.routes.get(agent["route"])
            if route is None:
                raise GatewayDenied(503, "The agent's route is unavailable.")
            config = prepare_route(route)
            now = datetime.now(timezone.utc)
            minute = now.replace(second=0, microsecond=0).isoformat()
            month = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).isoformat()
            counts = conn.execute("""
                SELECT COUNT(*) AS monthly, SUM(timestamp >= ?) AS minute FROM gateway_audit
                WHERE agent_id = ? AND event = 'Admitted' AND timestamp >= ?
            """, (minute, agent["id"], month)).fetchone()
            if counts["monthly"] >= agent["per_month"]:
                return self._blocked(conn, agent["id"], "Monthly request limit reached.")
            if (counts["minute"] or 0) >= agent["per_minute"]:
                return self._blocked(conn, agent["id"], "Per-minute request limit reached.")
            request_id = self._audit(conn, agent["id"], "Admitted", timestamp=now.isoformat())
            return agent, config, request_id

    def _blocked(self, conn, agent_id, message):
        self._audit(conn, agent_id, message, 429)
        return None, message, None

    def finish(self, request_id, status):
        with closing(sqlite3.connect(self.database)) as conn, conn:
            conn.execute("UPDATE gateway_audit SET status = ? WHERE id = ?", (status, request_id))
