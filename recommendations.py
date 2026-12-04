"""Validate evaluation summaries and rank eligible model candidates."""

import re


def bounded_integer(value, minimum, maximum, label):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"Invalid {label}.")
    return value


def rank_evidence(data, providers):
    count = bounded_integer(data.get("cases"), 1, 10, "case count")
    floor = bounded_integer(data.get("floor"), 1, 100, "pass-rate floor")
    max_latency = data.get("max_latency_ms")
    if max_latency is not None:
        bounded_integer(max_latency, 1, 120000, "p95 latency limit")
    raw = data.get("candidates")
    if not isinstance(raw, list) or not 2 <= len(raw) <= len(providers):
        raise ValueError("Provide at least two evaluated providers.")
    candidates = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("Invalid candidate.")
        provider, model = item.get("provider"), item.get("model")
        if not isinstance(provider, str) or provider not in providers or provider in seen:
            raise ValueError("Each candidate must use a distinct supported provider.")
        if not isinstance(model, str) or not re.fullmatch(r"[a-zA-Z0-9._:/-]{1,250}", model):
            raise ValueError("Invalid model ID.")
        seen.add(provider)
        passed = bounded_integer(item.get("passed"), 0, count, "pass count")
        errors = bounded_integer(item.get("errors"), 0, count - passed, "error count")
        p95 = item.get("p95_ms")
        if p95 is not None:
            bounded_integer(p95, 0, 2**31 - 1, "p95 latency")
        if errors == 0 and p95 is None:
            raise ValueError("Successful evaluations must include latency.")
        cost = item.get("estimated_micros")
        if cost is not None:
            bounded_integer(cost, 0, 2**53 - 1, "estimated cost")
        candidates.append({"provider":provider,"model":model,"passed":passed,"errors":errors,
                           "p95_ms":p95,"estimated_micros":cost})
    eligible = [row for row in candidates if row["errors"] == 0 and row["passed"] * 100 >= count * floor
                and (max_latency is None or row["p95_ms"] <= max_latency)]
    fully_priced = bool(eligible) and all(row["estimated_micros"] is not None for row in eligible)
    if fully_priced:
        winner = min(eligible, key=lambda row: (row["estimated_micros"],row["p95_ms"]))
    else:
        winner = min(eligible, key=lambda row: row["p95_ms"], default=None)
    return {"cases":count,"floor":floor,"max_latency_ms":max_latency,"candidates":candidates,
            "winner":winner,"basis":"cost" if fully_priced else "latency"}
