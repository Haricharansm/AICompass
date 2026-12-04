"""Store local Playground request metadata and calculate estimated costs."""

import json
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path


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

    def record(self, provider, model, outcome, latency_ms, usage=(None, None), upstream_status=None):
        rates = self.rates.get((provider, model))
        estimated_micros = None
        if rates is not None and None not in usage:
            estimated_micros = round(sum(rate * tokens for rate, tokens in zip(rates, usage)))
        with closing(sqlite3.connect(self.path)) as conn, conn:
            conn.execute("""
                INSERT INTO model_requests
                (timestamp, provider, model, outcome, latency_ms, input_tokens,
                 output_tokens, estimated_micros, upstream_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (datetime.now(timezone.utc).isoformat(), provider, model, outcome,
                  latency_ms, *usage, estimated_micros, upstream_status))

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
