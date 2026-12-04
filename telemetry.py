"""Store local Playground request metadata and calculate estimated costs."""

import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path


DIMENSIONS = ("team", "project", "workload")


def usage_counts(provider, payload):
    fields = {
        "azure": ("usage", "prompt_tokens", "completion_tokens"),
        "openai": ("usage", "input_tokens", "output_tokens"),
        "anthropic": ("usage", "input_tokens", "output_tokens"),
        "aws": ("usage", "inputTokens", "outputTokens"),
        "gcp": ("usageMetadata", "promptTokenCount", "candidatesTokenCount"),
    }
    group, input_key, output_key = fields[provider]
    usage = payload.get(group) or {}

    def count(key):
        value = usage.get(key)
        return value if type(value) is int and 0 <= value < 2**40 else None

    input_tokens, output_tokens = count(input_key), count(output_key)
    # Include tokens reported separately from the base input or output count.
    if provider == "anthropic" and input_tokens is not None:
        input_tokens += sum(count(key) or 0 for key in ("cache_creation_input_tokens", "cache_read_input_tokens"))
    if provider == "gcp" and output_tokens is not None:
        output_tokens += count("thoughtsTokenCount") or 0
    return input_tokens, output_tokens


class Telemetry:
    def __init__(self, path, rates_path=None):
        self.path = Path(path)
        self.rates = {}
        if rates_path:
            with Path(rates_path).open(encoding="utf-8") as stream:
                raw = json.load(stream, parse_float=Decimal)
            try:
                for provider, models in raw.items():
                    for model, prices in models.items():
                        pair = tuple(Decimal(prices[key]) for key in ("input", "output"))
                        if any(not price.is_finite() or not 0 <= price <= 100000 for price in pair):
                            raise ValueError
                        self.rates[provider, model] = pair
            except (AttributeError, InvalidOperation, KeyError, TypeError, ValueError):
                raise ValueError("Price file must map providers and model IDs to input and output USD rates.") from None

        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS model_requests (
                    id INTEGER PRIMARY KEY,
                    timestamp TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    outcome TEXT NOT NULL,
                    latency_ms INTEGER NOT NULL,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    estimated_micros INTEGER,
                    upstream_status INTEGER
                )
            """)
            conn.execute("CREATE INDEX IF NOT EXISTS request_timestamp ON model_requests(timestamp)")

            columns = {column[1] for column in conn.execute("PRAGMA table_info(model_requests)")}
            for field in DIMENSIONS:
                if field not in columns:
                    conn.execute(f"ALTER TABLE model_requests ADD COLUMN {field} TEXT NOT NULL DEFAULT ''")
            conn.execute("""
                CREATE TABLE IF NOT EXISTS monthly_budgets (
                    dimension TEXT NOT NULL,
                    label TEXT NOT NULL,
                    limit_cents INTEGER NOT NULL CHECK (limit_cents > 0),
                    PRIMARY KEY (dimension, label)
                )
            """)

    def record(self, provider, model, outcome, latency_ms, usage=(None, None), upstream_status=None, labels=None):
        labels = labels or {}
        rates = self.rates.get((provider, model))
        estimated_micros = None
        if rates is not None and None not in usage:
            estimated_micros = round(sum(rate * tokens for rate, tokens in zip(rates, usage)))
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("""
                INSERT INTO model_requests
                (timestamp, provider, model, outcome, latency_ms, input_tokens,
                 output_tokens, estimated_micros, upstream_status, team, project, workload)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (datetime.now(timezone.utc).isoformat(), provider, model, outcome,
                  latency_ms, *usage, estimated_micros, upstream_status,
                  *(labels.get(field, "") for field in DIMENSIONS)))

        return estimated_micros

    def report(self, days, provider="", outcome="", model="", before=None):
        today = datetime.now(timezone.utc).date()
        dates = [(today - timedelta(days=i)).isoformat() for i in range(days - 1, -1, -1)]
        where = "timestamp >= ? AND timestamp < ?"
        params = [dates[0], (today + timedelta(days=1)).isoformat()]
        for field, value in (("provider", provider), ("outcome", outcome)):
            if value:
                where += f" AND {field} = ?"
                params.append(value)
        if model:
            where += " AND instr(lower(model), lower(?)) > 0"
            params.append(model)
        with closing(sqlite3.connect(self.path)) as conn:
            conn.row_factory = sqlite3.Row
            totals = conn.execute(f"""
                SELECT COUNT(*) AS requests, SUM(outcome = 'success') AS successes,
                       SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
                       SUM(estimated_micros) AS estimated_micros, COUNT(estimated_micros) AS priced
                FROM model_requests WHERE {where}
            """, params).fetchone()
            daily = dict(conn.execute(f"""
                SELECT substr(timestamp, 1, 10), COUNT(*) FROM model_requests
                WHERE {where} GROUP BY 1
            """, params).fetchall())
            # Keyset pagination keeps entries stable as new runs arrive.
            if before is not None:
                where += " AND id < ?"
                params.append(before)
            rows = [dict(row) for row in conn.execute(
                f"SELECT * FROM model_requests WHERE {where} ORDER BY id DESC LIMIT 51", params
            )]
        return {"totals": dict(totals), "daily": [{"date": day, "requests": daily.get(day, 0)} for day in dates],
                "requests": rows[:50], "next_before": rows[49]["id"] if len(rows) > 50 else None}

    def set_budget(self, dimension, label, limit_cents):
        with closing(sqlite3.connect(self.path)) as conn, conn:
            if limit_cents is None:
                conn.execute("DELETE FROM monthly_budgets WHERE dimension = ? AND label = ?", (dimension, label))
            else:
                conn.execute("""
                    INSERT INTO monthly_budgets VALUES (?, ?, ?)
                    ON CONFLICT (dimension, label) DO UPDATE SET limit_cents = excluded.limit_cents
                """, (dimension, label, limit_cents))

    def spend_report(self, month, dimension):
        if dimension not in DIMENSIONS:
            raise ValueError("Choose a supported cost grouping.")
        start = datetime.strptime(month, "%Y-%m").replace(tzinfo=timezone.utc)
        end = (start.replace(day=28) + timedelta(days=4)).replace(day=1)
        period = (start.isoformat(), end.isoformat())
        totals_query = """
            COUNT(*) AS requests, COUNT(estimated_micros) AS priced,
            SUM(estimated_micros) AS estimated_micros
        """
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.row_factory = sqlite3.Row
            conn.execute("BEGIN")
            totals = dict(conn.execute(f"""
                SELECT {totals_query} FROM model_requests
                WHERE timestamp >= ? AND timestamp < ?
            """, period).fetchone())
            groups = [dict(row) for row in conn.execute(f"""
                SELECT {dimension} AS label, {totals_query} FROM model_requests
                WHERE timestamp >= ? AND timestamp < ? GROUP BY {dimension}
                ORDER BY estimated_micros DESC, label
            """, period)]
            budgets = []
            for budget in conn.execute("SELECT * FROM monthly_budgets ORDER BY dimension, label"):
                scope, label, limit = budget
                if scope == "workspace":
                    actual = totals
                else:
                    if scope not in DIMENSIONS:
                        continue
                    actual = conn.execute(f"""
                        SELECT {totals_query} FROM model_requests
                        WHERE timestamp >= ? AND timestamp < ? AND {scope} = ?
                    """, (*period, label)).fetchone()
                cost = actual["estimated_micros"]
                ratio = (cost or 0) / (limit * 10000)
                if ratio >= 1:
                    status = "over"
                elif ratio >= 0.8:
                    status = "near"
                elif actual["priced"] < actual["requests"]:
                    status = "incomplete"
                else:
                    status = "on_track"
                budgets.append(dict(budget) | dict(actual) | {"status": status})
        return {"month": month, "totals": totals, "groups": groups, "budgets": budgets}
