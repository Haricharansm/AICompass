const optimizer = {suite:"", floor:100, selected:null, rows:[], active:false, stopped:false,
  completed:0, total:0, cases:0};

function parseEvaluation(text) {
  const entries = JSON.parse(text);
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 10) {
    throw new Error("Provide a JSON array with 1 to 10 test cases.");
  }
  for (const entry of entries) {
    if (!entry || typeof entry.prompt !== "string" || !entry.prompt.trim() ||
        entry.prompt.length > 4000 || typeof entry.expected !== "string" ||
        !entry.expected.trim() || entry.expected.length > 256) {
      throw new Error("Each case needs a prompt of up to 4,000 characters and expected text of up to 256 characters.");
    }
  }
  return entries;
}

function compareEvaluation(rows, count, floor) {
  const eligible = rows.filter(row => row.results.length === count &&
    row.results.every(result => result.outcome !== "Error") &&
    row.results.filter(result => result.outcome === "Pass").length * 100 >= count * floor);
  if (!eligible.length) return null;
  const fullyPriced = eligible.every(row => row.results.every(result => result.cost !== null));
  const total = (row, field) => row.results.reduce((sum, result) => sum + result[field], 0);
  eligible.sort((a, b) => {
    const latency = total(a, "latency") - total(b, "latency");
    return fullyPriced ? total(a, "cost") - total(b, "cost") || latency : latency;
  });
  return {candidate:eligible[0], basis:fullyPriced ? "lowest estimated cost" : "lowest average latency because pricing is incomplete"};
}

function optimizerPage() {
  return pageHead("Optimizer", "Compare connected models on the same prompts using a pass-rate floor.") +
    `<div class="play-grid">
    <form id="optimizer-form" class="card">
      <h2>Evaluation setup</h2>
      <fieldset id="optimizer-candidates" class="optimizer-candidates"><legend>Connected models</legend></fieldset>
      <label for="optimizer-cases">Test cases (JSON)</label>
      <textarea id="optimizer-cases" name="cases" required maxlength="90000" spellcheck="false" placeholder='[{"prompt":"What is 2 + 2? Reply with only the number.","expected":"4"}]'></textarea>
      <button class="button" id="optimizer-example" type="button">Load example</button>
      <label for="optimizer-floor">Minimum pass rate (%)</label>
      <input id="optimizer-floor" name="floor" required type="number" min="1" max="100" step="1">
      <p class="form-note">A response passes when it contains the expected text, ignoring case. Running an evaluation sends each prompt to each selected provider and may incur charges.</p>
      <div class="actions"><button class="button primary" type="submit">Run evaluation</button><button class="button" id="optimizer-stop" type="button" hidden>Stop after this request</button></div>
    </form>
    <section class="card"><h2>Evaluation results</h2>
      <p id="optimizer-status" role="status"></p>
      <p id="optimizer-recommendation"></p>
      <div id="optimizer-summary" class="request-table"></div>
      <div id="optimizer-details" class="optimizer-details"></div>
    </section></div>`;
}

function showEvaluation() {
  const form = document.querySelector("#optimizer-form");
  if (!form) return;
  const status = document.querySelector("#optimizer-status");
  const recommendation = document.querySelector("#optimizer-recommendation");
  const summary = document.querySelector("#optimizer-summary");
  const details = document.querySelector("#optimizer-details");
  const cancel = document.querySelector("#optimizer-stop");
  const enoughProviders = Object.keys(connections).length >= 2;
  for (const control of form.elements) control.disabled = optimizer.active;
  form.querySelector('[type="submit"]').disabled = optimizer.active || !enoughProviders;
  cancel.hidden = !optimizer.active;
  cancel.disabled = optimizer.stopped;
  status.textContent = optimizer.error || (
    optimizer.active ? `${optimizer.stopped ? "Stopping after the current request." : "Evaluation running."} ${optimizer.completed} / ${optimizer.total} requests complete.` :
      optimizer.total ? `${optimizer.stopped ? "Evaluation stopped." : "Evaluation complete."} ${optimizer.completed} / ${optimizer.total} requests complete.` :
      enoughProviders ? "Run an evaluation to compare candidates." : "Connect at least two providers to compare models.");
  recommendation.textContent = "";
  if (!optimizer.active && !optimizer.stopped && optimizer.total) {
    const result = compareEvaluation(optimizer.rows, optimizer.cases, optimizer.floor);
    recommendation.textContent = result
      ? `Recommended: ${result.candidate.model} (${providers[result.candidate.provider].name}), with the ${result.basis} among models that met the pass-rate floor.`
      : "No candidate completed all cases without provider errors and met the pass-rate floor.";
  }
  const completed = optimizer.rows.filter(row => row.results.length);
  if (!completed.length) {
    summary.replaceChildren();
    details.replaceChildren();
    return;
  }
  spendTable(summary, ["Model","Passed","Avg latency","Est. cost"], completed.map(row => {
    const latencies = row.results.map(r => r.latency).filter(value => value !== null);
    const average = latencies.length ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : null;
    const cost = row.results.every(r => r.cost !== null) ? row.results.reduce((sum, r) => sum + r.cost, 0) : null;
    return [`${providers[row.provider].name} / ${row.model}`,
      `${row.results.filter(r => r.outcome === "Pass").length} / ${row.results.length} run`,
      average === null ? "—" : `${number.format(average)} ms`, estimate(cost)];
  }), "");
  details.replaceChildren();
  for (const row of completed) {
    const detail = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = `${row.model} · case results`;
    const list = document.createElement("ol");
    row.results.forEach(result => {
      const item = document.createElement("li");
      item.textContent = result.message ? `${result.outcome} · ${result.message}` : result.outcome;
      list.append(item);
    });
    detail.append(title, list);
    details.append(detail);
  }
}

async function runEvaluation(event) {
  event.preventDefault();
  if (optimizer.active) return;
  const form = event.currentTarget;
  const data = new FormData(form);
  const selected = data.getAll("candidate");
  const floor = Number(data.get("floor"));
  let cases;
  try {
    cases = parseEvaluation(data.get("cases"));
    if (selected.length < 2) throw new Error("Choose at least two connected models.");
    if (!Number.isInteger(floor) || floor < 1 || floor > 100) throw new Error("Choose a pass rate from 1 to 100.");
  } catch (error) {
    document.querySelector("#optimizer-status").textContent = error.message;
    return;
  }
  Object.assign(optimizer, {suite:data.get("cases"), floor, selected, cases:cases.length, active:true,
    stopped:false, error:null, completed:0,total:cases.length * selected.length,
    rows:selected.map(provider => ({provider,model:connections[provider],results:[]}))});
  showEvaluation();
  try {
    // Interleave candidates so each case is tested under similar conditions.
    for (const test of cases) {
      for (const row of optimizer.rows) {
        if (optimizer.stopped) return;
        let measurement, outcome, message;
        try {
          const response = await api("run", {provider:row.provider, expected_model:row.model,
            prompt:test.prompt, workload:"Optimizer evaluation"});
          measurement = response.measurement;
          outcome = response.text.toLowerCase().includes(test.expected.trim().toLowerCase()) ? "Pass" : "Fail";
          message = response.telemetry_warning;
        } catch (error) {
          measurement = error.measurement;
          outcome = "Error";
          message = error.message;
        }
        row.results.push({outcome,message,latency:measurement?.latency_ms ?? null,
          cost:measurement?.estimated_micros ?? null});
        optimizer.completed++;
        showEvaluation();
      }
    }
  } finally {
    if (optimizer.completed === optimizer.total) optimizer.stopped = false;
    optimizer.active = false;
    showEvaluation();
  }
}

function setupOptimizer() {
  const form = document.querySelector("#optimizer-form");
  const candidates = document.querySelector("#optimizer-candidates");
  for (const [provider, model] of Object.entries(connections)) {
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.name = "candidate";
    checkbox.value = provider;
    checkbox.checked = optimizer.selected?.includes(provider) ?? true;
    label.append(checkbox, ` ${providers[provider].name} / ${model}`);
    candidates.append(label);
  }
  form.elements.cases.value = optimizer.suite;
  form.elements.floor.value = optimizer.floor;
  document.querySelector("#optimizer-example").onclick = () => {
    form.elements.cases.value = JSON.stringify([
      {prompt:"What is 2 + 2? Reply with only the number.",expected:"4"},
      {prompt:"Name the capital of France. Reply with only the city name.",expected:"Paris"}
    ], null, 2);
  };
  document.querySelector("#optimizer-stop").onclick = () => { optimizer.stopped = true; showEvaluation(); };
  form.onsubmit = runEvaluation;
  showEvaluation();
}
