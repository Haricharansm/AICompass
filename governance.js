function gatewayPage() {
  return pageHead("Agents & gateway", "Issue scoped agent keys and meter calls routed through this local workspace.") +
    `<div class="play-grid">
      <section class="card"><h2>Register an agent</h2>
        <p id="route-status" role="status">Loading configured routes…</p>
        <form id="agent-form" hidden>
          <label for="agent-name">Agent name</label><input id="agent-name" name="name" maxlength="80" required>
          <label for="agent-owner">Owner or team</label><input id="agent-owner" name="owner" maxlength="80" required>
          <label for="agent-route">Model route</label><select id="agent-route" name="route" required></select>
          <div class="spend-controls">
            <div><label for="agent-minute">Requests per UTC minute</label><input id="agent-minute" name="per_minute" type="number" min="1" max="600" value="10" required></div>
            <div><label for="agent-month">Requests per UTC month</label><input id="agent-month" name="per_month" type="number" min="1" max="1000000" value="1000" required></div>
          </div>
          <button class="button primary" type="submit">Register and issue key</button>
        </form>
      </section>
      <section class="card"><h2>Call the gateway</h2>
        <p>Send a JSON prompt with an agent bearer key. Calls use the agent's assigned model route and appear in the request log and FinOps.</p>
        <code>POST /api/gateway/run</code>
        <div id="agent-key-card" hidden>
          <label for="agent-issued-key">New key (shown once)</label><input id="agent-issued-key" readonly autocomplete="off" spellcheck="false">
        </div>
        <p id="agent-status" role="status"></p>
      </section>
    </div>
    <section class="card budgets-panel"><h2>Agent inventory</h2><div id="agent-table" class="request-table"></div></section>
    <section class="card budgets-panel"><h2>Gateway audit</h2><div id="gateway-audit" class="request-table"></div></section>`;
}

function setupGateway() {
  const form = document.querySelector("#agent-form");
  const status = document.querySelector("#agent-status");
  const routeStatus = document.querySelector("#route-status");
  const keyCard = document.querySelector("#agent-key-card");
  const agents = document.querySelector("#agent-table");
  const audit = document.querySelector("#gateway-audit");
  let busy = false;
  async function refresh() {
    const data = await api("gateway");
    form.hidden = !data.routes.length;
    routeStatus.textContent = data.routes.length ? "" : "Set RELAYPLANE_GATEWAY_ROUTES and restart the server to make model routes available.";
    const selected = form.elements.route.value;
    form.elements.route.replaceChildren(...data.routes.map(route =>
      new Option(`${route.alias} · ${providers[route.provider].name} / ${route.model}`, route.alias)));
    if (data.routes.some(route => route.alias === selected)) form.elements.route.value = selected;
    spendTable(agents, ["Agent", "Owner", "Route", "Requests/min", "Requests/month", "Key", "Actions"],
      data.agents.map(agent => {
        const actions = document.createElement("div");
        actions.className = "actions";
        for (const action of agent.active ? ["rotate", "revoke"] : ["rotate"]) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "button";
          button.textContent = action === "rotate" ? "Issue new key" : "Revoke";
          button.setAttribute("aria-label", `${button.textContent} for ${agent.name}`);
          button.onclick = () => mutate("agents/key", {id:agent.id, action}, action === "rotate" ?
            "New key issued. Any previous key is now invalid." : "Agent key revoked.");
          actions.append(button);
        }
        return [agent.name, agent.owner, agent.route, agent.per_minute, agent.per_month,
          agent.active ? "Active" : "Revoked", actions];
      }), "No registered agents.");
    spendTable(audit, ["Time", "Event ID", "Agent", "Event", "HTTP status"], data.audit.map(row =>
      [new Date(row.timestamp).toLocaleString(), row.id, row.name, row.event, row.status ?? "—"]), "No gateway events.");
  }
  async function mutate(path, body, message) {
    if (busy) return;
    busy = true;
    status.textContent = "Saving…";
    try {
      const result = await api(path, body);
      keyCard.hidden = !result.key;
      keyCard.querySelector("input").value = result.key ?? "";
      status.textContent = message;
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form));
    values.per_minute = Number(values.per_minute);
    values.per_month = Number(values.per_month);
    mutate("agents/register", values, "Agent registered. Copy the key before leaving this page.");
  };
  refresh().catch(error => {routeStatus.textContent = error.message;});
}
