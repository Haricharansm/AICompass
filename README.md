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
