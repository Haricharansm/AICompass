import contextlib
import json
import os
import re
import secrets
import sqlite3
import time
from threading import Lock
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from accounts import AccessError, Accounts, SESSION_SECONDS
from gateway import Gateway, GatewayDenied
from finops import MONTH_PATTERN, parse_invoices
from recommendations import rank_evidence
from telemetry import DIMENSIONS, Telemetry, usage_counts
from datetime import datetime, timezone

ROOT = Path(__file__).parent
SESSIONS = {}
SESSION_LOCK = Lock()
PROVIDERS = {"openai", "anthropic", "azure", "aws", "gcp"}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def checked(fields, name, pattern):
    value = fields.get(name, "")
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError(f"Enter a valid {name}.")
    return value


def provider_request(provider, fields, prompt=None):
    key = checked(fields, "credential", r"[!-~]{1,8192}")
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {key}"}
    body = None
    if provider == "openai":
        url = "https://api.openai.com/v1/models"
        if prompt is not None:
            url = "https://api.openai.com/v1/responses"
            body = {"model": fields["model"], "input": prompt, "max_output_tokens": 256}
    elif provider == "anthropic":
        headers = {"Content-Type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01"}
        url = "https://api.anthropic.com/v1/models?limit=1"
        if prompt is not None:
            url = "https://api.anthropic.com/v1/messages"
            body = {"model": fields["model"], "messages": [{"role": "user", "content": prompt}], "max_tokens": 256}
    elif provider == "azure":
        resource = checked(fields, "resource", r"[a-zA-Z0-9-]{1,63}")
        url = f"https://{resource}.openai.azure.com/openai/v1/models"
        headers = {"Content-Type": "application/json", "api-key": key}
        if prompt is not None:
            url = f"https://{resource}.openai.azure.com/openai/v1/chat/completions"
            body = {"model": fields["model"], "messages": [{"role": "user", "content": prompt}], "max_completion_tokens": 256}
    elif provider == "aws":
        region = checked(fields, "region", r"[a-z]{2}-(?:[a-z]+-)+[0-9]")
        model = quote(checked(fields, "model", r"[a-zA-Z0-9._:/-]{1,250}"), safe="")
        url = f"https://bedrock-runtime.{region}.amazonaws.com/model/{model}/converse"
        body = {"messages": [{"role": "user", "content": [{"text": prompt or "Reply with OK."}]}],
                "inferenceConfig": {"maxTokens": 256 if prompt is not None else 8}}
    else:
        region = checked(fields, "region", r"global|[a-z]+-[a-z]+[0-9]")
        project = checked(fields, "project", r"[a-z][a-z0-9-]{4,62}|[0-9]{5,25}")
        model = checked(fields, "model", r"[a-zA-Z0-9._-]{1,150}")
        host = "aiplatform.googleapis.com" if region == "global" else f"{region}-aiplatform.googleapis.com"
        url = f"https://{host}/v1/projects/{project}/locations/{region}/publishers/google/models/{model}:generateContent"
        body = {"contents": [{"role": "user", "parts": [{"text": prompt or "Reply with OK."}]}],
                "generationConfig": {"maxOutputTokens": 256 if prompt is not None else 16}}
    data = json.dumps(body).encode() if body is not None else None
    with build_opener(NoRedirect()).open(Request(url, data=data, headers=headers), timeout=25) as response:
        result = json.loads(response.read(2000000))
    if prompt is None:
        return {}
    if provider == "openai":
        parts = [part.get("text", "") for item in result.get("output", []) for part in item.get("content", [])]
    elif provider == "anthropic":
        parts = [item.get("text", "") for item in result.get("content", [])]
    elif provider == "azure":
        parts = [item.get("message", {}).get("content") or "" for item in result.get("choices", [])]
    elif provider == "aws":
        parts = [item.get("text", "") for item in result.get("output", {}).get("message", {}).get("content", [])]
    else:
        parts = [part.get("text", "") for item in result.get("candidates", [])
                 for part in item.get("content", {}).get("parts", []) if not part.get("thought")]
    return {"text": "\n".join(filter(None, parts)) or "The provider returned no text.",
            "usage": usage_counts(provider, result)}


def cost_label(value):
    if not isinstance(value, str) or len(value) > 80 or any(not char.isprintable() for char in value):
        raise ValueError("Use labels of up to 80 printable characters.")
    return value.strip()


class Handler(BaseHTTPRequestHandler):
    def send(self, status, data, kind="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        if getattr(self, "new_session", None):
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            self.send_header("Set-Cookie", f"relay={self.new_session}; Path=/; HttpOnly; SameSite=Strict{secure}")
        for cookie in getattr(self, "account_cookies", ()):
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(data)

    def json(self, status, data):
        self.send(status, json.dumps(data).encode())

    def cookie(self, name):
        cookie = SimpleCookie(self.headers.get("Cookie", ""))
        return cookie[name].value if name in cookie else None

    def access(self):
        accounts = getattr(self.server, "accounts", None)
        return accounts.state(self.cookie("relay_auth")) if accounts else {
            "enabled": False, "setup_required": False, "member": None
        }

    def require_access(self, owner=False):
        state = self.access()
        if state["enabled"]:
            member = state["member"]
            if not member:
                raise AccessError(401, "Sign in to the workspace.")
            if owner and member["role"] != "owner":
                raise AccessError(403, "Workspace owner access is required.")
        return state

    def set_account_cookie(self, token=None):
        # Discard any provider credentials held by this browser before login changes.
        with SESSION_LOCK:
            SESSIONS.pop((self.cookie("relay_auth"), self.cookie("relay")), None)
        self.account_cookies = [
            f"relay_auth={token or ''}; Max-Age={SESSION_SECONDS if token else 0}; Path=/; HttpOnly; SameSite=Strict",
            "relay=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict",
        ]

    def session(self):
        sid = self.cookie("relay")
        token = self.cookie("relay_auth") if self.access()["enabled"] else None
        key = (token, sid)
        now = time.monotonic()
        # Reuse the session only while its browser has been active within the past hour.
        with SESSION_LOCK:
            for expired, (last_seen, _) in list(SESSIONS.items()):
                if now - last_seen > 3600:
                    SESSIONS.pop(expired, None)
            if key not in SESSIONS:
                self.new_session = secrets.token_urlsafe(32)
                key = (token, self.new_session)
            _, stored = SESSIONS.get(key, (now, {}))
            SESSIONS[key] = (now, stored)
            return stored

    def local_host(self):
        port = self.server.server_port
        return self.headers.get("Host") in {f"127.0.0.1:{port}", f"localhost:{port}"}

    def do_GET(self):
        if not self.local_host():
            return self.json(403, {"error": "Open the console using localhost or 127.0.0.1."})
        url = urlsplit(self.path)
        if url.path.startswith("/api/"):
            try:
                if url.path == "/api/account":
                    return self.json(200, self.access())
                state = self.require_access(owner=url.path in {"/api/gateway", "/api/connections", "/api/members"})
                if url.path == "/api/members":
                    if not state["enabled"]:
                        raise AccessError(403, "Enable workspace accounts before managing members.")
                    return self.json(200, {"members":self.server.accounts.members()})
            except AccessError as error:
                return self.json(error.status, {"error":str(error)})
            except sqlite3.Error:
                return self.json(503, {"error":"Workspace accounts are unavailable."})
        if url.path == "/api/gateway":
            try:
                return self.json(200, self.server.gateway.inventory())
            except sqlite3.Error:
                return self.json(503, {"error": "Agent inventory is unavailable."})
        if url.path == "/api/spend":
            query = parse_qs(url.query)
            month = query.get("month", [datetime.now(timezone.utc).strftime("%Y-%m")])[0]
            dimension = query.get("group", ["team"])[0]
            if not re.fullmatch(MONTH_PATTERN, month) or dimension not in DIMENSIONS:
                return self.json(400, {"error": "Choose a valid month and cost grouping."})
            try:
                return self.json(200, self.server.telemetry.spend_report(month, dimension))
            except sqlite3.Error:
                return self.json(503, {"error": "Spend data is unavailable."})
        if url.path == "/api/recommendations":
            try:
                return self.json(200, {"recommendations": self.server.telemetry.recommendations()})
            except sqlite3.Error:
                return self.json(503, {"error": "Saved recommendations are unavailable."})
        if url.path == "/api/telemetry":
            query = parse_qs(url.query)
            days = query.get("days", ["7"])[0]
            provider = query.get("provider", [""])[0]
            outcome = query.get("outcome", [""])[0]
            model = query.get("model", [""])[0]
            before = query.get("before", [""])[0]
            if (days not in {"7", "30"} or provider not in PROVIDERS | {"", "demo"}
                    or outcome not in {"", "success", "error"} or len(model) > 250
                    or (before and not re.fullmatch(r"[0-9]{1,18}", before))):
                return self.json(400, {"error": "Invalid request log filters."})
            try:
                report = self.server.telemetry.report(int(days), provider, outcome, model, int(before) if before else None)
            except sqlite3.Error:
                return self.json(503, {"error": "Request telemetry is unavailable."})
            return self.json(200, report)
        if self.path == "/api/connections":
            return self.json(200, {"connections": {name: item["model"] for name, item in self.session().items()}})
        files = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
                 "/app.js": ("app.js", "text/javascript"),
                 "/optimizer.js": ("optimizer.js", "text/javascript"),
                 "/governance.js": ("governance.js", "text/javascript"),
                 "/accounts.js": ("accounts.js", "text/javascript")}
        if self.path not in files:
            return self.json(404, {"error": "Page not found."})
        name, kind = files[self.path]
        self.send(200, (ROOT / name).read_bytes(), kind + "; charset=utf-8")

    def do_POST(self):
        if not self.local_host():
            return self.json(403, {"error": "Request host rejected."})
        origin = self.headers.get("Origin")
        if origin and origin != f"http://{self.headers.get('Host')}":
            return self.json(403, {"error": "Request origin rejected."})
        if self.path not in {"/api/connect", "/api/disconnect", "/api/run", "/api/budgets", "/api/invoices",
                             "/api/recommendations/rank", "/api/recommendations/approve", "/api/demo",
                             "/api/agents/register", "/api/agents/key", "/api/gateway/run",
                             "/api/account/setup", "/api/account/signin", "/api/account/signout",
                             "/api/members/add", "/api/members/disable"}:
            return self.json(404, {"error": "Endpoint not found."})
        if self.headers.get_content_type() != "application/json" or self.headers.get("Sec-Fetch-Site") in {"cross-site", "same-site"}:
            return self.json(403, {"error": "Request origin rejected."})
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size < 20000:
                return self.json(400, {"error": "Invalid request size."})
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError("Invalid request.")
            if self.path.startswith("/api/account/"):
                return self.account_action(data)
            if self.path != "/api/gateway/run":
                state = self.require_access(owner=True)
                if self.path.startswith("/api/members/"):
                    if not state["enabled"]:
                        raise AccessError(403, "Enable workspace accounts before managing members.")
                    return self.member_action(data)
            if self.path == "/api/agents/register":
                name, owner = cost_label(data.get("name", "")), cost_label(data.get("owner", ""))
                route = data.get("route")
                if not name or not owner or not isinstance(route, str):
                    raise ValueError("Enter an agent name, owner, and route.")
                key = self.server.gateway.register(name, owner, route, data.get("per_minute"), data.get("per_month"))
                return self.json(201, {"key": key})
            if self.path == "/api/agents/key":
                identifier = data.get("id")
                if type(identifier) is not int or not 0 < identifier < 2**53:
                    raise ValueError("Invalid agent ID.")
                key = self.server.gateway.change_key(identifier, data.get("action"))
                return self.json(200, {"key": key})
            if self.path == "/api/gateway/run":
                return self.run_gateway(data)
            if self.path == "/api/demo":
                if data:
                    raise ValueError("The demo uses a built-in test prompt.")
                self.server.telemetry.record("demo", "relayplane-demo", "success", 0,
                                             labels={"workload": "Onboarding test"})
                return self.json(200, {"text": "Test request recorded. Open the request log to inspect it.",
                                       "model": "relayplane-demo"})
            if self.path == "/api/invoices":
                rows = parse_invoices(data.get("csv"), PROVIDERS)
                self.server.telemetry.import_invoices(rows)
                return self.json(200, {"imported": len(rows)})
            if self.path == "/api/recommendations/rank":
                evidence = rank_evidence(data, PROVIDERS)
                if data.get("save") is True:
                    workload = cost_label(data.get("workload", ""))
                    if not workload or not evidence["winner"]:
                        raise ValueError("Save a workload name and an eligible recommendation.")
                    evidence["id"] = self.server.telemetry.save_recommendation(workload, evidence)
                return self.json(200, evidence)
            if self.path == "/api/recommendations/approve":
                identifier = data.get("id")
                if type(identifier) is not int or not 0 < identifier < 2**53:
                    raise ValueError("Invalid recommendation ID.")
                if not self.server.telemetry.approve_recommendation(identifier):
                    return self.json(404, {"error": "Recommendation not found."})
                return self.json(200, {})
            if self.path == "/api/budgets":
                return self.change_budget(data)
            provider = data.get("provider")
            if not isinstance(provider, str) or provider not in PROVIDERS:
                raise ValueError("Choose a supported provider.")
            stored = self.session()
            if self.path == "/api/connect":
                checked(data, "model", r"[a-zA-Z0-9._:/-]{1,250}")
                provider_request(provider, data)
                stored[provider] = data
                result = {"model": data["model"]}
            elif self.path == "/api/disconnect":
                stored.pop(provider, None)
                result = {}
            else:
                config = stored.get(provider)
                if config is None:
                    raise ValueError("Connect this provider first.")
                if "expected_model" in data and data["expected_model"] != config["model"]:
                    raise ValueError("The configured model changed. Start the evaluation again.")
                prompt = data.get("prompt")
                if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 4000:
                    raise ValueError("Enter between 1 and 4,000 characters.")
                labels = {field: cost_label(data.get(field, "")) for field in DIMENSIONS}
                return self.run_model(provider, config, prompt, labels)
            return self.json(200, result)
        except (GatewayDenied, AccessError) as error:
            return self.json(error.status, {"error": str(error)})
        except sqlite3.Error:
            return self.json(503, {"error": "Could not save or load the local data."})
        except ValueError as error:
            message = str(error) if type(error) is ValueError else "Invalid JSON or provider response."
            return self.json(400, {"error": message})
        except HTTPError as error:
            code = error.code
            error.close()
            return self.json(502, {"error": f"Provider returned HTTP {code}. Check credential, model access, region, and quota."})
        except (URLError, TimeoutError, OSError):
            return self.json(502, {"error": "Could not reach the provider. Try again."})


    def account_action(self, data):
        accounts = getattr(self.server, "accounts", None)
        if not accounts or not self.access()["enabled"]:
            raise AccessError(403, "Workspace accounts are disabled.")
        previous = self.cookie("relay_auth")
        if self.path == "/api/account/signout":
            accounts.signout(previous)
            self.set_account_cookie()
            return self.json(200, {})
        if self.path == "/api/account/setup":
            name = cost_label(data.get("name", ""))
            if not name:
                raise ValueError("Enter your name.")
            token = accounts.create(name, data.get("email"), data.get("password"), "owner", first=True)
        else:
            token = accounts.signin(data.get("email"), data.get("password"))
        accounts.signout(previous)
        self.set_account_cookie(token)
        return self.json(200, {})

    def member_action(self, data):
        if self.path == "/api/members/add":
            name = cost_label(data.get("name", ""))
            if not name:
                raise ValueError("Enter the analyst name.")
            self.server.accounts.create(name, data.get("email"), data.get("password"), "analyst")
        else:
            member_id = data.get("id")
            if type(member_id) is not int or not 0 < member_id < 2**53:
                raise ValueError("Invalid member ID.")
            self.server.accounts.disable_analyst(member_id)
        return self.json(200, {})

    def change_budget(self, data):
        dimension = data.get("dimension")
        if dimension not in (*DIMENSIONS, "workspace"):
            raise ValueError("Choose a budget scope.")
        label = cost_label(data.get("label", ""))
        if (dimension == "workspace" and label) or (dimension != "workspace" and not label):
            raise ValueError("Enter a label for a team, project, or workload budget.")
        limit = data.get("limit_cents")
        if "limit_cents" not in data or (limit is not None and (type(limit) is not int or not 1 <= limit <= 100000000)):
            raise ValueError("Enter a monthly budget from $0.01 to $1,000,000.")
        try:
            self.server.telemetry.set_budget(dimension, label, limit)
        except sqlite3.Error:
            return self.json(503, {"error": "Could not save the monthly budget."})
        return self.json(200, {})

    def run_gateway(self, data):
        prompt = data.get("prompt")
        if set(data) != {"prompt"} or not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 4000:
            raise ValueError("Provide a prompt between 1 and 4,000 characters.")

        def prepare_route(route):
            key = os.environ.get(route["credential_env"], "")
            if not re.fullmatch(r"[!-~]{1,8192}", key):
                raise GatewayDenied(503, "The route credential is unavailable.")
            return {**route, "credential": key}

        agent, config, request_id = self.server.gateway.admit(self.headers.get("Authorization", ""), prepare_route)
        if agent is None:
            return self.json(429, {"error": config})
        labels = {"team": agent["owner"], "workload": f"Agent {agent['id']} · {agent['name']}"}
        return self.run_model(config["provider"], config, prompt, labels, gateway_id=request_id)

    def run_model(self, provider, config, prompt, labels=None, gateway_id=None):
        started = time.monotonic()
        outcome, upstream_status, usage = "success", None, (None, None)
        status = 200
        try:
            result = provider_request(provider, config, prompt)
            usage = result.pop("usage")
        except HTTPError as error:
            upstream_status = error.code
            error.close()
            status, outcome = 502, "error"
            result = {"error": f"Provider returned HTTP {upstream_status}. Check credential, model access, region, and quota."}
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            status, outcome = 502, "error"
            result = {"error": "The provider request failed or returned an invalid response."}

        elapsed = round((time.monotonic() - started) * 1000)
        estimated_micros = None
        try:
            estimated_micros = self.server.telemetry.record(
                provider, config["model"], outcome, elapsed, usage, upstream_status, labels, gateway_id
            )
        except sqlite3.Error:
            # Keep the completed model response available if the local disk fails.
            result["telemetry_warning"] = "The request ran, but its telemetry could not be saved."
        if gateway_id is not None:
            result["gateway_request_id"] = gateway_id
            try:
                self.server.gateway.finish(gateway_id, status)
            except sqlite3.Error:
                result["audit_warning"] = "The gateway could not save the final request status."
        result["measurement"] = {"model": config["model"], "latency_ms": elapsed,
                                 "estimated_micros": estimated_micros}
        return self.json(status, result)


if __name__ == "__main__":
    try:
        telemetry = Telemetry(os.environ.get("RELAYPLANE_DB", ROOT / "data" / "telemetry.sqlite3"),
                              os.environ.get("RELAYPLANE_PRICES"))
        gateway = Gateway(telemetry.path, os.environ.get("RELAYPLANE_GATEWAY_ROUTES"), PROVIDERS)
        accounts = Accounts(telemetry.path, os.environ.get("RELAYPLANE_REQUIRE_SIGNIN") == "1")
    except (OSError, ValueError, sqlite3.Error) as error:
        raise SystemExit(f"Unable to initialize telemetry: {error}") from None
    with ThreadingHTTPServer(("127.0.0.1", int(os.environ.get("PORT", "3000"))), Handler) as server:
        server.accounts = accounts
        server.telemetry = telemetry
        server.gateway = gateway
        print(f"Relayplane is running at http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nRelayplane stopped.")
