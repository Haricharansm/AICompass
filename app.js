const providers = {
  azure: {name:"Microsoft Azure", service:"Azure OpenAI", logo:"◢", color:"#0866c8", bg:"#e5f2ff", description:"Connect a model deployment in your Azure OpenAI resource.", fields:[["resource","Resource name","my-azure-resource"],["model","Deployment name","my-model-deployment"]], credential:"Azure OpenAI API key"},
  aws: {name:"Amazon Web Services", service:"Amazon Bedrock", logo:"aws", color:"#965004", bg:"#fff0da", description:"Run foundation models through Amazon Bedrock Converse.", fields:[["region","AWS region","us-east-1"],["model","Model or inference profile ID","Enter your Bedrock model ID"]], credential:"Bedrock API key", metered:true},
  gcp: {name:"Google Cloud", service:"Vertex AI", logo:"G", color:"#245fc8", bg:"#e9f1ff", description:"Connect a Gemini model in a Google Cloud project.", fields:[["project","Google Cloud project ID","my-project"],["region","Vertex AI location","global"],["model","Gemini model ID","Enter your Gemini model ID"]], credential:"Google OAuth access token", metered:true},
  anthropic: {name:"Anthropic", service:"Claude API", logo:"A", color:"#923e29", bg:"#fbe9e0", description:"Run Claude models using your Anthropic API account.", fields:[["model","Claude model ID","Enter your Claude model ID"]], credential:"Anthropic API key"},
  openai: {name:"OpenAI", service:"OpenAI API", logo:"◎", color:"#11644e", bg:"#e0f4ee", description:"Run models directly through the OpenAI Responses API.", fields:[["model","OpenAI model ID","Enter your OpenAI model ID"]], credential:"OpenAI API key"}
};
const sections = {overview:"Overview","get-started":"Get started",providers:"Providers",playground:"Playground",activity:"Activity",requests:"Request log",finops:"FinOps",optimizer:"Optimizer",gateway:"Agents & gateway",members:"Members",guide:"Connection guide"};
let connections = {};
let activity = [];
let currentProvider;
let days = 7;
let overviewReport;
let overviewError;
let overviewRequest = 0;
const attribution = {team:"Team",project:"Project",workload:"Workload"};
const runLabels = {team:"",project:"",workload:""};
const spendFilters = {month:new Date().toISOString().slice(0,7), group:"team"};
const filters = {days:"7", provider:"", outcome:"", model:""};
const number = new Intl.NumberFormat();
const usd = new Intl.NumberFormat("en-US", {style:"currency", currency:"USD", maximumFractionDigits:6});
const main = document.querySelector("#main");
const dialog = document.querySelector("#connection");
const form = document.querySelector("#connect-form");

function logo(id) {
  const p = providers[id];
  return `<span aria-hidden="true" class="provider-logo ${id}" style="--logo-bg:${p.bg};--logo-ink:${p.color}">${p.logo}</span>`;
}
function badge(id) {
  return connections[id] ? '<span class="badge live"><i></i> Connected</span>' : '<span class="badge">Available</span>';
}
function pageHead(title, description, action="") {
  return `<div class="page-head"><div><h1>${title}</h1><p>${description}</p></div>${action}</div>`;
}
function stat(label, value, note, icon) {
  return `<article class="stat"><div class="stat-top">${label}<span class="metric-icon" aria-hidden="true">${icon}</span></div><div class="metric">${value}</div><div class="metric-note">${note}</div></article>`;
}
function overview() {
  const totals = overviewReport?.totals;
  const loaded = Boolean(totals);
  const requests = totals?.requests ?? 0;
  const priced = totals?.priced ?? 0;
  const spend = priced ? usd.format(totals.estimated_micros / 1e6) : "—";
  const rate = requests ? (totals.successes * 100 / requests).toFixed(1) + "%" : "—";
  return `<section class="hero"><div class="hero-copy"><h1>AI control plane</h1><p>Connect your model providers and observe inference from one workspace.</p>
  <div class="actions"><a href="#providers" class="button primary">Connect a provider</a><a href="#get-started" class="button subtle">Get started</a></div></div><div class="hero-art" aria-hidden="true"><span>◈</span></div></section>
  <div class="section-head"><h2>Workspace overview</h2><select id="range" aria-label="Overview date range"><option value="7" ${days===7?"selected":""}>7 days</option><option value="30" ${days===30?"selected":""}>30 days</option></select></div>
  <section class="stats" aria-label="Workspace metrics">
  ${stat("Model requests",loaded?number.format(requests):"—","Playground runs","≋")}
  ${stat("Connected providers",`${Object.keys(connections).length} / 5`,"Live session connections","◇")}
  ${stat("Estimated spend",spend,priced?`${priced} of ${requests} requests priced`:"No priced requests","$")}
  ${stat("Success rate",rate,"Provider responses","✓")}
  </section><div class="bottom-grid">
  <section class="card"><div class="card-head"><div><h2>Request volume</h2><div class="chart-label">Playground runs by day (UTC)</div></div><a class="button" href="#requests">Request log</a></div>${volumeChart()}</section>
  <section class="card"><div class="card-head"><h2>Providers</h2><a class="button" href="#providers">Manage</a></div><div class="provider-list">${Object.keys(providers).map(id=>`<div class="provider-row">${logo(id)}<div class="provider-name"><strong>${providers[id].name}</strong><small>${providers[id].service}</small></div>${badge(id)}</div>`).join("")}</div></section></div>`;
}
function volumeChart() {
  if (overviewError) return '<p role="status">Could not load request telemetry.</p>';
  if (!overviewReport) return '<p role="status">Loading request telemetry…</p>';
  if (!overviewReport.totals.requests) return '<p class="chart-empty">Run a prompt in the Playground to see request volume here.</p>';
  const days = overviewReport.daily;
  const peak = Math.max(1, ...days.map(day => day.requests));
  const bars = days.map(day => `<span title="${day.date} UTC · ${day.requests} requests" style="--height:${day.requests * 100 / peak}%"></span>`).join("");
  const summary = days.map(day => `${day.date}: ${day.requests}`).join(", ");
  return `<div class="volume-bars" role="img" aria-label="Daily request counts in UTC. ${summary}">${bars}</div>
    <div class="volume-dates"><span>${days[0].date}</span><span>${days.at(-1).date}</span></div>`;
}
async function loadOverview() {
  const request = ++overviewRequest;
  try {
    const report = await api(`telemetry?days=${days}`);
    if (request !== overviewRequest) return;
    overviewReport = report;
    overviewError = false;
  } catch {
    if (request !== overviewRequest) return;
    overviewError = true;
  }
  if (currentPage() === "overview") render(false);
}
function providerPage() {
  return pageHead("Providers","Connect the cloud and model accounts your workspace uses.",'<a class="button" href="#guide">Connection guide</a>') +
    `<section class="provider-grid">${Object.entries(providers).map(([id,p])=>`<article class="card provider-card"><div class="card-head">${logo(id)}${badge(id)}</div><div><h2>${p.name}</h2><small>${p.service}</small></div><p>${p.description}</p><button class="button ${connections[id]?"":"primary"}" type="button" data-connect="${id}">${connections[id]?"Manage connection":"Connect"}</button></article>`).join("")}</section>`;
}
function getStarted() {
  const count = Object.keys(connections).length;
  return pageHead("Get started", "Verify your local setup, connect a model, and track what it costs.") +
    `<div class="onboarding-grid">
      <section class="card onboarding-card">
        <h2>Verify the request log</h2>
        <p>Run a built-in test. It uses no provider credentials and stays out of live spend metrics.</p>
        <div class="actions"><button class="button primary" type="button" data-demo-run>Send test request</button>
        <a class="button" href="#demo-requests">View test requests</a></div>
        <p data-demo-status role="status"></p>
      </section>
      <section class="card onboarding-card">
        <h2>Connect your first model</h2>
        <p>Configure a provider credential and choose the model or deployment you want to call.</p>
        <p><strong>${count} of 5 providers connected</strong></p>
        <div class="actions"><a class="button" href="#providers">Manage providers</a><a class="button" href="#playground">Open Playground</a></div>
      </section>
      <section class="card onboarding-card">
        <h2>Track spend</h2>
        <p>Label Playground requests by team, project, or workload. Add a monthly budget and review pricing coverage in FinOps.</p>
        <div class="actions"><a class="button" href="#finops">Open FinOps</a></div>
      </section>
      <section class="card onboarding-card">
        <h2>Compare models</h2>
        <p>Connect at least two providers to evaluate the same prompts against your quality and latency requirements.</p>
        <div class="actions"><a class="button" href="#optimizer">Open Optimizer</a></div>
      </section>
    </div>`;
}
function playground() {
  const options = Object.keys(connections).map(id=>`<option value="${id}">${providers[id].name}</option>`).join("");
  return pageHead("Playground","Send a prompt to a connected model or verify the request log with a local test.",
    '<div class="actions"><button class="button" type="button" data-demo-run>Send test request</button><a class="button" href="#optimizer">Compare models</a></div>') +
    '<p data-demo-status role="status"></p>' + (!options
    ? '<section class="card"><h2>Connect a provider first</h2><p>Once a provider is connected, you can run prompts using the configured model.</p><a class="button primary" href="#providers">View providers</a></section>'
    : `<div class="play-grid"><form class="card" id="run-form"><h2>New request</h2><label for="run-provider">Provider</label><select id="run-provider" name="provider">${options}</select><p><small id="run-model"></small></p><details class="attribution-fields"><summary>Cost attribution</summary>
      ${Object.entries(attribution).map(([key, label]) => `<label for="run-${key}">${label} (optional)</label><input id="run-${key}" name="${key}" maxlength="80">`).join("")}
      </details><label for="prompt">Prompt</label><textarea id="prompt" name="prompt" required maxlength="4000" placeholder="Enter a prompt"></textarea><p class="form-note">Requests are sent to your provider and may incur charges.</p><button class="button primary">Run prompt</button></form><section class="card"><h2>Model response</h2><div class="result" id="run-result" role="status">Run a prompt to see its response.</div></section></div>`);
}
function activityPage() {
  return pageHead("Activity","Connection events and prompt runs in this browser tab.") +
    '<section class="card"><h2>Recent events</h2>' + (activity.length
      ? activity.map(event=>`<div class="activity-row"><span>${event.title}</span><small>${event.time}</small></div>`).join("")
      : '<p>Connect a provider or run a prompt to see activity here.</p>') + '</section>';
}
function guide() {
  return pageHead("Connection guide","Use a credential scoped to the model and account you want to test.") +
    `<div class="guide">${Object.values(providers).map(p=>`<section class="card"><h2>${p.name}</h2><p>Use a ${p.credential} and provide the ${p.fields.map(f=>f[1].toLowerCase()).join(", ")}.</p><small>${p.metered?"Connection testing sends a short prompt and may incur charges.":"Connection testing checks API access. Run a prompt to verify access to the selected model."}</small></section>`).join("")}
    <section class="card"><h2>Session credentials</h2><p>Credentials stay in server memory and expire after an hour of inactivity or a server restart. Disconnect a provider to remove its credential immediately.</p></section></div>`;
}
function requestPage(demo = false) {
  const options = Object.entries(providers).map(([id, provider]) =>
    `<option value="${id}" ${filters.provider === id ? "selected" : ""}>${provider.name}</option>`).join("");
  return pageHead(demo ? "Test requests" : "Request log",
    demo ? "Inspect local onboarding tests. Live usage and billing exclude these requests."
      : "Inspect model requests, provider errors, and reported token usage.",
    demo ? '<a class="button" href="#requests">Live request log</a>' : '<a class="button" href="#demo-requests">Test requests</a>') +
    `<section class="card">
      <form id="request-filters" class="request-filters">
        <div><label for="request-days">Date range</label><select name="days" id="request-days"><option value="7">7 days</option><option value="30">30 days</option></select></div>
        ${demo ? '<input type="hidden" name="provider" value="demo">' :
          `<div><label for="request-provider">Provider</label><select name="provider" id="request-provider"><option value="">All providers</option>${options}</select></div>`}
        <div><label for="request-outcome">Outcome</label><select name="outcome" id="request-outcome"><option value="">All outcomes</option><option value="success">Success</option><option value="error">Error</option></select></div>
        <div><label for="request-model">Model</label><input name="model" id="request-model" maxlength="250" placeholder="Search model IDs"></div>
        <button class="button primary">Apply filters</button>
      </form>
      <p id="request-status" role="status"></p>
      <div class="request-table" id="request-results"></div>
      <button type="button" class="button" id="more-requests" hidden>Load older requests</button>
    </section>`;
}
async function loadRequests(form, before) {
  const status = main.querySelector("#request-status");
  const results = main.querySelector("#request-results");
  const more = main.querySelector("#more-requests");
  if (!before) {
    results.replaceChildren();
    const values = Object.fromEntries(new FormData(form));
    if (values.provider !== "demo") Object.assign(filters, values);
    form.requestFilters = values;
  }
  const query = new URLSearchParams(form.requestFilters);
  if (before) query.set("before", before);
  for (const control of form.elements) control.disabled = true;
  more.hidden = true;
  status.textContent = "Loading requests…";
  try {
    const report = await api(`telemetry?${query}`);
    if (!report.requests.length && !before) {
      status.textContent = "No requests match these filters.";
      return;
    }
    if (!before) results.innerHTML = '<table><thead><tr><th>Time</th><th>Gateway ID</th><th>Provider / model</th><th>Attribution</th><th>Outcome</th><th>Latency</th><th>Input tokens</th><th>Output tokens</th><th>Est. cost</th></tr></thead><tbody></tbody></table>';
    const body = results.querySelector("tbody");
    for (const row of report.requests) {
      const cells = [
        new Date(row.timestamp).toLocaleString(),
        row.gateway_request_id ?? "—",
        `${providers[row.provider]?.name ?? "Local test"} / ${row.model}`,
        Object.keys(attribution).filter(key => row[key]).map(key => `${attribution[key]}: ${row[key]}`).join(" · ") || "Unassigned",
        row.outcome === "success" ? "Success" : row.upstream_status ? `Error · HTTP ${row.upstream_status}` : "Error",
        `${number.format(row.latency_ms)} ms`,
        row.input_tokens === null ? "—" : number.format(row.input_tokens),
        row.output_tokens === null ? "—" : number.format(row.output_tokens),
        row.estimated_micros === null ? "—" : usd.format(row.estimated_micros / 1e6),
      ];
      const tr = body.insertRow();
      for (const value of cells) tr.insertCell().textContent = value;
    }
    status.textContent = `Showing ${body.rows.length} of ${report.totals.requests} requests`;
    more.hidden = report.next_before === null;
    more.onclick = () => loadRequests(form, report.next_before);
  } catch (error) {
    status.textContent = error.message;
    more.hidden = !before;
  } finally {
    for (const control of form.elements) control.disabled = false;
  }
}
function finopsPage() {
  const options = Object.entries(attribution).map(([key, label]) => `<option value="${key}">${label}</option>`).join("");
  return pageHead("FinOps", "Track estimated Playground spend and recurring monthly budgets in USD.") +
    `<section class="card">
      <form id="spend-filters" class="spend-controls">
        <div><label for="spend-month">Month (UTC)</label><input id="spend-month" name="month" type="month" min="2000-01" max="2099-12" required></div>
        <div><label for="spend-group">Group by</label><select id="spend-group" name="group">${options}</select></div>
        <button class="button primary">View spend</button>
      </form>
      <p id="spend-status" role="status"></p><div id="spend-summary"></div><div id="spend-table" class="request-table"></div>
    </section>
    <section class="card budgets-panel">
      <h2>Monthly budgets</h2><p>Budget thresholds are shown here at 80% and 100% of the limit. Requests continue to run.</p>
      <form id="budget-form" class="spend-controls">
        <div><label for="budget-scope">Scope</label><select id="budget-scope" name="dimension"><option value="workspace">Workspace</option>${options}</select></div>
        <div id="budget-label-field" hidden><label for="budget-label">Exact label</label><input id="budget-label" name="label" maxlength="80" disabled></div>
        <div><label for="budget-limit">Limit (USD)</label><input id="budget-limit" name="limit" type="number" min=".01" max="1000000" step=".01" required></div>
        <button class="button primary">Save budget</button>
      </form>
      <p id="budget-status" role="status"></p><div id="budget-table" class="request-table"></div>
    </section>
    <section class="card budgets-panel">
      <h2>Spend anomalies</h2>
      <p>Flags complete UTC days at least twice the prior seven-day average and at least $1 above it. The baseline requires three fully priced days with requests.</p>
      <div id="anomaly-table" class="request-table"></div>
    </section>
    <section class="card budgets-panel">
      <h2>Invoice reconciliation</h2>
      <p>Compare imported provider totals with local estimates for the selected UTC month. Include invoice charges that match the scope you want to compare.</p>
      <details class="attribution-fields"><summary>Import invoice totals</summary>
        <form id="invoice-form">
          <label for="invoice-csv">CSV totals in USD</label>
          <textarea id="invoice-csv" maxlength="12000" required placeholder="month,provider,billed_usd"></textarea>
          <p class="form-note">Provider IDs: azure, aws, gcp, anthropic, openai. Reimporting a month and provider replaces its prior total.</p>
          <button class="button primary" type="submit">Import totals</button>
        </form>
      </details>
      <p id="invoice-status" role="status"></p><div id="invoice-table" class="request-table"></div>
    </section>`;
}
function estimate(value) {
  return value === null ? "—" : usd.format(value / 1e6);
}
function spendTable(container, columns, rows, empty) {
  container.replaceChildren();
  if (!rows.length) {
    container.append(document.createElement("p"));
    container.firstChild.textContent = empty;
    return;
  }
  const table = document.createElement("table");
  const head = table.createTHead().insertRow();
  for (const column of columns) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = column;
    head.append(th);
  }
  const body = table.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) {
      const cell = row.insertCell();
      if (value instanceof Node) cell.append(value);
      else cell.textContent = value;
    }
  }
  container.append(table);
}
function setupFinops() {
  const filtersForm = main.querySelector("#spend-filters");
  const budgetForm = main.querySelector("#budget-form");
  const spendStatus = main.querySelector("#spend-status");
  const budgetStatus = main.querySelector("#budget-status");
  const summary = main.querySelector("#spend-summary");
  const spendResults = main.querySelector("#spend-table");
  const budgetResults = main.querySelector("#budget-table");
  const anomalyResults = main.querySelector("#anomaly-table");
  const invoiceResults = main.querySelector("#invoice-table");
  const invoiceForm = main.querySelector("#invoice-form");
  const invoiceStatus = main.querySelector("#invoice-status");
  let revision = 0;
  let saving = false;
  for (const [key, value] of Object.entries(spendFilters)) filtersForm.elements[key].value = value;
  const refresh = async () => {
    const request = ++revision;
    Object.assign(spendFilters, Object.fromEntries(new FormData(filtersForm)));
    const group = spendFilters.group;
    spendStatus.textContent = "Loading spend…";
    summary.replaceChildren();
    spendResults.replaceChildren();
    budgetResults.replaceChildren();
    anomalyResults.replaceChildren();
    invoiceResults.replaceChildren();
    try {
      const report = await api(`spend?${new URLSearchParams(spendFilters)}`);
      if (revision !== request) return;
      spendStatus.textContent = "";
      const {totals} = report;
      const detail = document.createElement("p");
      detail.textContent = `${estimate(totals.estimated_micros)} estimated spend · ${totals.priced} of ${totals.requests} requests priced`;
      summary.append(detail);
      spendTable(spendResults, [attribution[group], "Requests", "Priced", "Est. spend"], report.groups.map(row =>
        [row.label || "Unassigned", number.format(row.requests), number.format(row.priced), estimate(row.estimated_micros)]),
        "No requests recorded for this month.");
      const names = {on_track:"On track",near:"Near limit",over:"Limit reached",incomplete:"Pricing incomplete"};
      const budgetColumns = ["Scope", "Limit", "Est. spend", "Priced", "Status"];
      if (!analystMode()) budgetColumns.push("Actions");
      spendTable(budgetResults, budgetColumns, report.budgets.map(row => {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "button";
        const scope = row.dimension === "workspace" ? "Workspace" : `${attribution[row.dimension]}: ${row.label}`;
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", `Remove budget for ${scope}`);
        remove.onclick = () => saveBudget({dimension:row.dimension,label:row.label,limit_cents:null}, "Budget removed.");
        const values = [scope, usd.format(row.limit_cents / 100), estimate(row.estimated_micros),
          `${row.priced} / ${row.requests}`, names[row.status]];
        if (!analystMode()) values.push(remove);
        return values;
      }), "No monthly budgets configured.");
      spendTable(anomalyResults, ["UTC date", "Est. spend", "Baseline average", "Baseline days"],
        report.anomalies.map(row => [row.date, estimate(row.estimated_micros), estimate(row.baseline_micros), row.baseline_days]),
        "No spend spikes detected in eligible days.");
      spendTable(invoiceResults, ["Provider", "Billed", "Est. spend", "Billed less estimate", "Priced requests"],
        report.reconciliation.map(row => [providers[row.provider]?.name ?? row.provider, estimate(row.billed_micros),
          estimate(row.estimated_micros), estimate(row.difference_micros), `${row.priced} / ${row.requests}`]),
        "No provider totals or requests for this month.");
    } catch (error) {
      if (revision === request) spendStatus.textContent = error.message;
    }
  };
  async function saveBudget(body, message) {
    if (saving) return;
    saving = true;
    budgetForm.querySelector("button").disabled = true;
    budgetStatus.textContent = "Saving budget…";
    try {
      await api("budgets", body);
      budgetStatus.textContent = message;
      await refresh();
    } catch (error) {
      budgetStatus.textContent = error.message;
    } finally {
      saving = false;
      budgetForm.querySelector("button").disabled = false;
    }
  }
  invoiceForm.onsubmit = async event => {
    event.preventDefault();
    const submit = invoiceForm.querySelector("button");
    submit.disabled = true;
    invoiceStatus.textContent = "Importing totals…";
    try {
      const result = await api("invoices", {csv:invoiceForm.querySelector("textarea").value});
      invoiceStatus.textContent = `Imported ${result.imported} provider totals.`;
      invoiceForm.reset();
      await refresh();
    } catch (error) {
      invoiceStatus.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  };
  filtersForm.onsubmit = event => { event.preventDefault(); refresh(); };
  budgetForm.elements.dimension.onchange = () => {
    const workspace = budgetForm.elements.dimension.value === "workspace";
    const label = budgetForm.elements.label;
    label.disabled = workspace;
    label.required = !workspace;
    label.parentElement.parentElement.hidden = workspace;
  };
  budgetForm.onsubmit = event => {
    event.preventDefault();
    const {dimension,label = "",limit} = Object.fromEntries(new FormData(budgetForm));
    saveBudget({dimension,label,limit_cents:Math.round(Number(limit) * 100)}, "Monthly budget saved.");
  };
  refresh();
}
const views = {overview,"get-started":getStarted,"demo-requests":()=>requestPage(true),providers:providerPage,playground,activity:activityPage,requests:requestPage,finops:finopsPage,optimizer:optimizerPage,gateway:gatewayPage,members:membersPage,guide};
function currentPage() {
  const route = location.hash.slice(1);
  if (analystMode()) return ["requests", "demo-requests", "finops"].includes(route) ? route : "requests";
  if (route === "members" && workspaceAccess?.member?.role !== "owner") return "overview";
  return Object.hasOwn(views, route) ? route : "overview";
}
function render(refresh = true) {
  if (!workspaceAccess || (workspaceAccess.enabled && !workspaceAccess.member)) return;
  const page = currentPage();
  document.querySelector("#breadcrumb").textContent = page === "demo-requests" ? "Test requests" : sections[page];
  document.querySelectorAll("[data-nav]").forEach(a=>{
    a.classList.toggle("active",a.dataset.nav===page);
    if(a.dataset.nav===page) a.setAttribute("aria-current","page");
    else a.removeAttribute("aria-current");
  });
  main.innerHTML = views[page]();
  const range = main.querySelector("#range");
  if (range) {
    range.onchange = () => {
      days = Number(range.value);
      overviewReport = undefined;
      overviewError = false;
      render();
      main.querySelector("#range").focus();
    };
    if (refresh) loadOverview();
  }
  const requestForm = main.querySelector("#request-filters");
  if (requestForm) {
    if (page === "requests") {
      for (const [key, value] of Object.entries(filters)) requestForm.elements[key].value = value;
    }
    requestForm.onsubmit = event => {
      event.preventDefault();
      loadRequests(requestForm);
    };
    loadRequests(requestForm);
  }
  if (page === "finops") setupFinops();
  if (page === "optimizer") setupOptimizer();
  if (page === "gateway") setupGateway();
  if (page === "members") setupMembers();
  const runForm=main.querySelector("#run-form");
  if(runForm) {
    for (const [key, value] of Object.entries(runLabels)) runForm.elements[key].value = value;
    const label=()=>{main.querySelector("#run-model").textContent=connections[runForm.elements.provider.value];};
    label();
    runForm.elements.provider.onchange=label;
    runForm.onsubmit=run;
  }
}
async function api(action,body) {
  const response=await fetch(`/api/${action}`,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{});
  const data=await response.json();
  if(!response.ok) {
    const error = new Error([data.error || "Request failed.", data.telemetry_warning].filter(Boolean).join(" "));
    error.status = response.status;
    if (response.status === 401 && workspaceAccess?.member && !action.startsWith("account/")) {
      void initializeAccess();
    }
    error.measurement = data.measurement;
    throw error;
  }
  return data;
}
function record(title) {
  activity.unshift({title,time:new Date().toLocaleTimeString([], {hour:"numeric",minute:"2-digit"})});
}
function configure(id) {
  currentProvider=id;
  const p=providers[id];
  document.querySelector("#dialog-logo").innerHTML=logo(id);
  document.querySelector("#dialog-title").textContent=p.name;
  document.querySelector("#dialog-copy").textContent=p.description;
  document.querySelector("#fields").innerHTML=p.fields.map(([key,label,placeholder])=>`<label for="field-${key}">${label}</label><input id="field-${key}" name="${key}" placeholder="${placeholder}" maxlength="250" required autocapitalize="none" spellcheck="false">`).join("") +
    `<label for="credential">${p.credential}</label><input id="credential" name="credential" type="password" autocomplete="off" maxlength="8192" required>`;
  form.elements.model.value=connections[id] || "";
  document.querySelector("#connect-note").textContent=p.metered?"Testing sends a short prompt and may incur charges. Credentials expire with the server session.":"Testing checks API access. Credentials expire with the server session.";
  document.querySelector("#connect-error").textContent="";
  document.querySelector("#disconnect").hidden=!connections[id];
  dialog.showModal();
}
function connectionBusy(busy) {
  for (const button of form.querySelectorAll("button")) button.disabled=busy;
  form.querySelector('[type="submit"]').textContent=busy?"Working…":"Test & connect";
}
async function changeConnection(action,values) {
  const id=currentProvider;
  connectionBusy(true);
  document.querySelector("#connect-error").textContent="";
  try {
    const result=await api(action,{...values,provider:id});
    if(action==="connect") connections[id]=result.model;
    else delete connections[id];
    record(`${providers[id].name} ${action==="connect"?"connected":"disconnected"}`);
    dialog.close();
    render();
  } catch(error) {
    document.querySelector("#connect-error").textContent=error.message;
  } finally {
    connectionBusy(false);
  }
}
async function run(event) {
  event.preventDefault();
  const runForm=event.currentTarget;
  const result=main.querySelector("#run-result");
  const submit=runForm.querySelector("button");
  const values=Object.fromEntries(new FormData(runForm));
  for (const key of Object.keys(runLabels)) runLabels[key] = values[key];
  result.textContent="Waiting for provider…";
  submit.disabled=true;
  try {
    const output=await api("run",values);
    result.textContent=[output.text, output.telemetry_warning].filter(Boolean).join("\n\n");
    record(`Prompt completed · ${providers[values.provider].name}`);
  } catch(error) {
    result.textContent=error.message;
    record(`Prompt failed · ${providers[values.provider].name}`);
  } finally {
    if (currentPage() === "overview") loadOverview();
    submit.disabled=false;
  }
}
main.addEventListener("click",async event=>{
  const demo = event.target.closest("[data-demo-run]");
  if (demo) {
    const status = main.querySelector("[data-demo-status]");
    demo.disabled = true;
    status.textContent = "Recording the test request…";
    try {
      const result = await api("demo", {});
      const link = document.createElement("a");
      link.href = "#demo-requests";
      link.className = "button";
      link.textContent = "Open test request log";
      status.replaceChildren(result.text + " ", link);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      demo.disabled = false;
    }
  }

  const button=event.target.closest("[data-connect]");
  if(button) configure(button.dataset.connect);
});
form.onsubmit=event=>{event.preventDefault(); changeConnection("connect",Object.fromEntries(new FormData(form)));};
dialog.querySelector(".close").onclick=()=>dialog.close();
dialog.addEventListener("cancel",event=>{if(form.querySelector('[type="submit"]').disabled) event.preventDefault();});
dialog.addEventListener("close",()=>form.reset());
document.querySelector("#disconnect").onclick=()=>changeConnection("disconnect",{});
window.addEventListener("hashchange",()=>render());
document.querySelector("#account-signout").onclick = signout;
initializeAccess();
