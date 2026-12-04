# Relayplane

Use the Relayplane console to connect model providers and test inference from a local workspace. The overview displays request metrics recorded by this server. Use Activity to view connection events and prompt results for the current tab.

## Run locally

From the repository root, start the console with Python 3.10 or later.

On Windows PowerShell:

```powershell
py -3 .\server.py
```

On macOS or Linux:

```sh
python3 server.py
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Set the `PORT` environment variable to use another port.

## Connect a provider

Select **Providers**, select **Connect**, and enter the credential and model details.

| Provider | Credential | Model details |
| --- | --- | --- |
| Azure OpenAI | Azure OpenAI API key | Resource name and deployment name |
| Amazon Bedrock | Bedrock API key | AWS Region and Converse-compatible model or inference profile ID |
| Google Vertex AI | Google OAuth access token | Google Cloud project ID, Vertex AI location, and Gemini model ID |
| Anthropic | Anthropic API key | Claude model ID |
| OpenAI | OpenAI API key | OpenAI model ID |

Select **Test & connect**, then use **Playground** to run a prompt. The Bedrock and Vertex AI connection tests send a short prompt and may incur charges. The other connection tests verify API access. A Playground request verifies access to the configured model.

The console listens on loopback for local use. Credentials stay in server memory and become unusable after one hour of session inactivity or on server restart. Select **Disconnect** to remove a credential.

## Request telemetry

The overview and request log use local telemetry from Playground requests. The
log records provider, configured model, timestamp, outcome, latency, and tokens
when the provider reports them. Connection checks are excluded. Prompts, model
responses, and credentials are excluded from the SQLite database.

Telemetry persists in `data/telemetry.sqlite3` by default. Set `RELAYPLANE_DB`
to use another database path. The dashboard and request log use UTC days.

To show estimated USD spend, point `RELAYPLANE_PRICES` to a JSON file that maps
a provider ID and the exact configured model or deployment name to input and
output prices in USD per million tokens. Provider IDs are `azure`, `aws`,
`gcp`, `anthropic`, and `openai`. This example illustrates the file format
with placeholder rates.

```json
{
  "openai": {
    "my-model-id": { "input": 1.00, "output": 4.00 }
  }
}
```

Set the variable before starting the server. In Windows PowerShell, use
`$env:RELAYPLANE_PRICES = ".\prices.json"` and start with `py -3 .\server.py`.
In macOS or Linux, use `RELAYPLANE_PRICES=./prices.json python3 server.py`.

The estimate uses flat input and output rates and excludes charges such as tool
fees and separately priced token classes. Requests without a rate or complete
token counts show no estimate. Rate changes apply to future requests.

## FinOps

Expand **Cost attribution** in Playground to add a team, project, or workload
label before running a prompt. Labels are optional and are grouped by exact,
case-sensitive match. Older requests appear as **Unassigned**.

Open **FinOps** to view estimated spend in a UTC calendar month, grouped by
team, project, or workload. The priced-request count shows which share of the
request log contributed to the estimate.

Add a recurring monthly budget for the workspace or an exact team, project, or
workload label. The FinOps page flags spend at 80% and 100% of the limit. It
also flags incomplete pricing coverage. Budgets are advisory and use local
estimates. The current recurring budget applies to the month being viewed.

### Spend anomalies and invoice reconciliation

FinOps flags a completed UTC day when estimated spend is at least twice the
average of the fully priced days with requests in the preceding seven calendar
days, and at least $1 higher. It requires three eligible baseline days. Days
with incomplete pricing and the current UTC day are excluded.

To reconcile provider invoices, export or aggregate monthly AI charges in USD
and import this CSV format in FinOps:

```csv
month,provider,billed_usd
2026-12,openai,15.32
2026-12,aws,42.00
```

Use one row per month and provider. Reimport updates those rows without
changing other months or providers. The variance is billed total less local
estimated spend. Compare matching usage scopes and check the number of priced
requests before interpreting the variance. Invoice totals are imported
manually, and the comparison does not allocate unobserved invoice charges.

## Optimizer and workload recommendations

Connect at least two providers and open **Optimizer**. Name the workload,
allow the configured models you want to evaluate, and enter 1 to 10 JSON test
cases, each with a `prompt` and an `expected` string. A response passes if it
contains the expected string, ignoring case. Each evaluation sends every case
to every allowed model and can incur provider charges.

Set a minimum pass rate and optionally cap p95 latency. Candidates must complete
every case without a provider error and meet both thresholds. Ranking uses
lowest estimated cost when all eligible candidates are priced, with p95 latency
as the tiebreaker. Otherwise it uses the lowest p95 latency.

Save the recommendation to retain the workload, candidate results, constraints,
and ranking rationale in SQLite. Approval records a decision for the saved
recommendation. It does not apply a routing change. This local console has one
operator and stores the approval timestamp.

Model calls contribute metadata to the request log and FinOps under the
workload name. Prompts, expected strings, and model responses stay out of the
database.

## First-run checks

Open **Get started** or use **Send test request** in the Playground. The local
test needs no credentials and makes no external call. Its record appears in
**Request log → Test requests**. These records are excluded from live usage,
cost estimates, anomalies, invoice reconciliation, and budgets.

## Agents and the local gateway

Create a JSON route file and set `RELAYPLANE_GATEWAY_ROUTES` to its path before
starting the server. A route names its provider, model, and the environment
variable containing its provider credential. Configure provider-specific
fields as needed. Azure uses `resource`, AWS uses `region`, and Google Cloud
uses `region` and `project`.

```json
{
  "support": {
    "provider": "openai",
    "model": "replace-with-your-model-id",
    "credential_env": "OPENAI_API_KEY"
  }
}
```

Open **Agents & gateway**, register an agent, assign its route, and copy its
key. The key is shown only when issued. Rotating or revoking it invalidates the
prior key. Agent keys are stored as hashes, and provider credentials stay in
the server environment.

For example, on Windows PowerShell, put the issued key in
`RELAYPLANE_AGENT_KEY` and run:

```powershell
Invoke-RestMethod -Uri http://127.0.0.1:3000/api/gateway/run `
  -Method Post -Headers @{ Authorization = "Bearer $env:RELAYPLANE_AGENT_KEY" } `
  -ContentType "application/json" -Body '{"prompt":"Summarize this in one sentence."}'
```

Each admitted call reserves one request from both UTC quotas before inference.
Failed provider calls also count. Quota denials return HTTP 429 and appear in
the gateway audit. FinOps continues to show estimated spend and advisory USD
budgets. The gateway enforces request-count quotas. The app binds to loopback
and assumes a trusted local operator for key management.

## Local accounts and roles

To require sign-in on a new workspace, set `RELAYPLANE_REQUIRE_SIGNIN=1`
before starting the server. In PowerShell, run
`$env:RELAYPLANE_REQUIRE_SIGNIN = "1"` and then `py -3 .\server.py`.
Open the local URL and create the first owner account. Once an owner exists,
the database continues to require sign-in after restarts, even without the
environment variable.

The owner can use **Members** to create or disable analyst accounts. Analysts
can read request and FinOps data. Owner access is required for provider
connections, agent administration, budgets, invoice imports, and recommendation
changes. Disabling an analyst revokes their existing browser sessions.
Browser sessions expire after 12 hours and use HTTP-only cookies. Agent API keys
continue to authenticate gateway requests independently.

Accounts are local to the SQLite workspace. This release does not send email
invitations or support SSO, SCIM, or password recovery. Keep a backup of the
database and retain access to the owner password.
