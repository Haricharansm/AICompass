const optimizer = {suite:"", floor:100, selected:null, rows:[], active:false, stopped:false,
  completed:0, total:0, cases:0, workload:"", maxLatency:null, evidence:null, ranked:null};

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

function summarizeEvaluation() {
  return {
    cases:optimizer.cases,
    floor:optimizer.floor,
    max_latency_ms:optimizer.maxLatency,
    candidates:optimizer.rows.map(row => {
      const samples = row.results.map(r => r.latency).filter(value => value !== null).sort((a,b) => a-b);
      return {provider:row.provider, model:row.model,
        passed:row.results.filter(r => r.outcome === "Pass").length,
        errors:row.results.filter(r => r.outcome === "Error").length,
        p95_ms:samples.length ? samples[Math.ceil(samples.length * 0.95) - 1] : null,
        estimated_micros:row.results.every(r => r.cost !== null) ? row.results.reduce((sum,r) => sum + r.cost,0) : null};
    })
  };
}
function optimizerPage() {
  return pageHead("Optimizer", "Evaluate connected models and save recommendations by workload.") +
    `<div class="play-grid">
    <form id="optimizer-form" class="card">
      <h2>Evaluation setup</h2>
      <label for="optimizer-workload">Workload</label>
      <input id="optimizer-workload" name="workload" maxlength="80" required placeholder="Support summaries">
      <fieldset id="optimizer-candidates" class="optimizer-candidates"><legend>Allowed models for this evaluation</legend></fieldset>
      <label for="optimizer-cases">Test cases (JSON)</label>
      <textarea id="optimizer-cases" name="cases" required maxlength="90000" spellcheck="false" placeholder='[{"prompt":"What is 2 + 2? Reply with only the number.","expected":"4"}]'></textarea>
      <button class="button" id="optimizer-example" type="button">Load example</button>
      <label for="optimizer-floor">Minimum pass rate (%)</label>
      <input id="optimizer-floor" name="floor" required type="number" min="1" max="100" step="1">
      <label for="optimizer-latency">Maximum p95 latency in ms (optional)</label>
      <input id="optimizer-latency" name="latency" type="number" min="1" max="120000" step="1">
      <p class="form-note">A response passes when it contains the expected text, ignoring case. Running an evaluation sends each prompt to each selected provider and may incur charges.</p>
      <div class="actions"><button class="button primary" type="submit">Run evaluation</button><button class="button" id="optimizer-stop" type="button" hidden>Stop after this request</button></div>
    </form>
    <section class="card"><h2>Evaluation results</h2>
      <p id="optimizer-status" role="status"></p>
      <p id="optimizer-recommendation"></p>
      <button class="button" id="optimizer-save" type="button" hidden>Save recommendation</button>
      <p id="optimizer-save-status" role="status"></p>
      <div id="optimizer-summary" class="request-table"></div>
      <div id="optimizer-details" class="optimizer-details"></div>
    </section></div>
    <section class="card budgets-panel"><h2>Saved workload recommendations</h2>
      <p>Approve a recommendation to record your decision. Approval does not change routing.</p>
      <p id="saved-recommendation-status" role="status"></p>
      <div id="saved-recommendations"></div>
    </section>`;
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
  const save = document.querySelector("#optimizer-save");
  save.hidden = !optimizer.ranked?.winner || optimizer.active;
  save.disabled = Boolean(optimizer.saved);
  if (optimizer.ranked && !optimizer.active) {
    const winner = optimizer.ranked.winner;
    const basis = optimizer.ranked.basis === "cost" ? "lowest estimated cost" : "lowest p95 latency (incomplete pricing)";
    recommendation.textContent = winner
      ? `Recommended for ${optimizer.workload}: ${winner.model} (${providers[winner.provider].name}). It had the ${basis} among eligible candidates.`
      : "No candidate met the quality, latency, and provider success requirements.";
  }
  const completed = optimizer.rows.filter(row => row.results.length);
  if (!completed.length) {
    summary.replaceChildren();
    details.replaceChildren();
    return;
  }
  spendTable(summary, ["Model","Passed","p95 latency","Est. cost"], completed.map(row => {
    const latencies = row.results.map(r => r.latency).filter(value => value !== null).sort((a,b) => a-b);
    const p95 = latencies.length ? latencies[Math.ceil(latencies.length * 0.95) - 1] : null;
    const cost = row.results.every(r => r.cost !== null) ? row.results.reduce((sum, r) => sum + r.cost, 0) : null;
    return [`${providers[row.provider].name} / ${row.model}`,
      `${row.results.filter(r => r.outcome === "Pass").length} / ${row.results.length} run`,
      p95 === null ? "—" : `${number.format(p95)} ms`, estimate(cost)];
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
  const workload = data.get("workload").trim();
  const maxLatency = data.get("latency") ? Number(data.get("latency")) : null;
  let cases;
  try {
    if (!workload) throw new Error("Enter a workload name.");
    cases = parseEvaluation(data.get("cases"));
    if (selected.length < 2) throw new Error("Choose at least two connected models.");
    if (!Number.isInteger(floor) || floor < 1 || floor > 100) throw new Error("Choose a pass rate from 1 to 100.");
  } catch (error) {
    document.querySelector("#optimizer-status").textContent = error.message;
    return;
  }
  Object.assign(optimizer, {suite:data.get("cases"), floor, selected, cases:cases.length, active:true,
    stopped:false, error:null, ranked:null, evidence:null, saved:false, workload, maxLatency, completed:0,total:cases.length * selected.length,
    rows:selected.map(provider => ({provider,model:connections[provider],results:[]}))});
  document.querySelector("#optimizer-save-status").textContent = "";
  showEvaluation();
  try {
    // Interleave candidates so each case is tested under similar conditions.
    for (const test of cases) {
      for (const row of optimizer.rows) {
        if (optimizer.stopped) return;
        let measurement, outcome, message;
        try {
          const response = await api("run", {provider:row.provider, expected_model:row.model,
            prompt:test.prompt, workload});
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
    optimizer.evidence = summarizeEvaluation();
    optimizer.ranked = await api("recommendations/rank", optimizer.evidence);
  } catch (error) {
    optimizer.error = error.message;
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
  form.elements.workload.value = optimizer.workload;
  form.elements.latency.value = optimizer.maxLatency ?? "";
  form.elements.cases.value = optimizer.suite;
  form.elements.floor.value = optimizer.floor;
  document.querySelector("#optimizer-example").onclick = () => {
    form.elements.cases.value = JSON.stringify([
      {prompt:"What is 2 + 2? Reply with only the number.",expected:"4"},
      {prompt:"Name the capital of France. Reply with only the city name.",expected:"Paris"}
    ], null, 2);
  };
  document.querySelector("#optimizer-stop").onclick = () => { optimizer.stopped = true; showEvaluation(); };
  document.querySelector("#optimizer-save").onclick = async event => {
    const button = event.currentTarget;
    const status = document.querySelector("#optimizer-save-status");
    button.disabled = true;
    try {
      await api("recommendations/rank", {...optimizer.evidence, workload:optimizer.workload, save:true});
      optimizer.saved = true;
      status.textContent = "Recommendation saved.";
      await loadSavedRecommendations();
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  };
  form.onsubmit = runEvaluation;
  loadSavedRecommendations();
  showEvaluation();
}

async function loadSavedRecommendations() {
  const list = document.querySelector("#saved-recommendations");
  const status = document.querySelector("#saved-recommendation-status");
  if (!list) return;
  try {
    const {recommendations} = await api("recommendations");
    list.replaceChildren();
    if (!recommendations.length) {
      status.textContent = "No saved recommendations.";
      return;
    }
    status.textContent = "";
    for (const row of recommendations) {
      const {evidence} = row;
      const entry = document.createElement("details");
      const label = document.createElement("summary");
      label.textContent = `${row.workload} · ${evidence.winner.model} · ${row.approved_at ? "Approved" : "Pending review"}`;
      const policy = document.createElement("p");
      policy.textContent = `${new Date(row.created_at).toLocaleString()} · ${evidence.floor}% pass-rate floor · ${evidence.max_latency_ms === null ? "No p95 cap" : `${evidence.max_latency_ms} ms p95 cap`} · Ranked by ${evidence.basis}.`;
      const table = document.createElement("div");
      table.className = "request-table";
      spendTable(table, ["Candidate","Passed","Errors","p95","Est. cost"], evidence.candidates.map(candidate =>
        [`${providers[candidate.provider].name} / ${candidate.model}`, `${candidate.passed} / ${evidence.cases}`,
          candidate.errors, candidate.p95_ms === null ? "—" : `${candidate.p95_ms} ms`, estimate(candidate.estimated_micros)]), "");
      entry.append(label, policy, table);
      if (!row.approved_at) {
        const approve = document.createElement("button");
        approve.type = "button";
        approve.className = "button";
        approve.textContent = "Approve recommendation";
        approve.onclick = async () => {
          approve.disabled = true;
          try {
            await api("recommendations/approve", {id:row.id});
            await loadSavedRecommendations();
          } catch (error) {
            status.textContent = error.message;
            approve.disabled = false;
          }
        };
        entry.append(approve);
      }
      list.append(entry);
    }
  } catch (error) {
    status.textContent = error.message;
  }
}
