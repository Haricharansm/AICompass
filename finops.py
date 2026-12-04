"""Normalize monthly provider invoice totals and detect estimated-spend spikes."""

import csv
import io
import re
from datetime import timedelta
from decimal import Decimal, InvalidOperation

MONTH_PATTERN = r"20[0-9]{2}-(?:0[1-9]|1[0-2])"


def parse_invoices(text, providers):
    if not isinstance(text, str) or not 0 < len(text) <= 12000:
        raise ValueError("Provide a CSV of up to 12,000 characters.")
    reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")), strict=True)
    if reader.fieldnames != ["month", "provider", "billed_usd"]:
        raise ValueError("Use the CSV header month,provider,billed_usd.")
    rows = {}
    try:
        for row in reader:
            month, provider, billed = (row[key] for key in reader.fieldnames)
            if None in row or not month or not re.fullmatch(MONTH_PATTERN, month) or provider not in providers:
                raise ValueError("Use a valid UTC billing month and provider ID in each row.")
            if not billed or not re.fullmatch(r"-?[0-9]{1,9}(?:\.[0-9]{1,6})?", billed):
                raise ValueError("Enter billed USD with up to six decimal places.")
            if (month, provider) in rows:
                raise ValueError("Include one invoice total per month and provider.")
            rows[month, provider] = int(Decimal(billed) * 1_000_000)
    except (csv.Error, InvalidOperation):
        raise ValueError("Invalid invoice CSV.") from None
    if not rows:
        raise ValueError("Include at least one invoice row.")
    return [(month, provider, micros) for (month, provider), micros in rows.items()]


def spend_anomalies(daily, month_start, month_end, today):
    findings = []
    day = month_start
    while day < min(month_end, today):
        current = daily.get(day.isoformat())
        history = [daily.get((day - timedelta(days=offset)).isoformat()) for offset in range(1, 8)]
        usable = [row for row in history if row and row["priced"] == row["requests"]]
        if current and current["priced"] == current["requests"] and len(usable) >= 3:
            cost = current["estimated_micros"]
            baseline = round(sum(row["estimated_micros"] for row in usable) / len(usable))
            if cost >= baseline * 2 and cost - baseline >= 1_000_000:
                findings.append({"date": day.isoformat(), "estimated_micros": cost,
                                 "baseline_micros": baseline, "baseline_days": len(usable)})
        day += timedelta(days=1)
    return list(reversed(findings))
