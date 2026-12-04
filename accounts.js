let workspaceAccess = null;

function analystMode() {
  return workspaceAccess?.member?.role === "analyst";
}

function showSignin(setup) {
  const view = document.querySelector("#account-entry");
  view.innerHTML = `<div class="account-card">
    <div class="brand account-brand"><span class="brand-icon">◈</span> Relayplane</div>
    <h1>${setup ? "Set up your workspace" : "Sign in to Relayplane"}</h1>
    <p>${setup ? "Create the owner account for this local workspace." : "Use your workspace email and password."}</p>
    <form id="signin-form">
      ${setup ? '<label for="account-name">Your name</label><input id="account-name" name="name" required maxlength="80" autocomplete="name">' : ""}
      <label for="account-email">Work email</label><input id="account-email" name="email" type="email" required maxlength="254" autocomplete="username">
      <label for="account-password">Password</label><input id="account-password" name="password" type="password" required maxlength="128"
        ${setup ? 'minlength="12" autocomplete="new-password"' : 'autocomplete="current-password"'}>
      ${setup ? '<p class="form-note">Use at least 12 characters.</p>' : ""}
      <button class="button primary" type="submit">${setup ? "Create owner account" : "Sign in"}</button>
      <p class="error" id="signin-error" role="alert"></p>
    </form>
  </div>`;
  const form = view.querySelector("form");
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector("button");
    const errorMessage = form.querySelector("#signin-error");
    button.disabled = true;
    errorMessage.textContent = "";
    try {
      await api(setup ? "account/setup" : "account/signin", Object.fromEntries(new FormData(form)));
      form.reset();
      await initializeAccess();
    } catch (error) {
      if (setup && error.status === 409 && error.message.includes("setup")) {
        await initializeAccess();
      } else {
        errorMessage.textContent = error.message;
      }
    } finally {
      button.disabled = false;
    }
  };
}

async function initializeAccess() {
  const view = document.querySelector("#account-entry");
  const shell = document.querySelector(".shell");
  try {
    workspaceAccess = await api("account");
  } catch (error) {
    workspaceAccess = null;
    shell.hidden = true;
    view.hidden = false;
    view.textContent = error.message;
    return;
  }

  const {enabled, member, setup_required:setup} = workspaceAccess;
  shell.hidden = enabled && !member;
  view.hidden = !shell.hidden;
  if (shell.hidden) {
    connections = {};
    main.replaceChildren();
    showSignin(setup);
    return;
  }
  view.replaceChildren();
  document.body.classList.toggle("analyst-mode", analystMode());
  document.querySelector("#account-signout").hidden = !member;
  document.querySelector("#member-link").hidden = member?.role !== "owner";
  document.querySelector("#profile-name").textContent = member?.name ?? "Local operator";
  document.querySelector("#profile-role").textContent = member?.role === "analyst" ? "Analyst" : "Workspace owner";
  if (!analystMode()) {
    try {
      connections = (await api("connections")).connections;
    } catch {
      connections = {};
    }
  }
  render();
}

function membersPage() {
  return pageHead("Workspace members", "Manage local analyst access to the request log and FinOps.") +
    `<section class="card">
      <h2>Add an analyst</h2>
      <p>Analysts can view telemetry and spend. The owner manages credentials, budgets, invoices, agents, and recommendations.</p>
      <form id="member-form" class="spend-controls">
        <div><label for="member-name">Name</label><input id="member-name" name="name" maxlength="80" required></div>
        <div><label for="member-email">Work email</label><input id="member-email" name="email" type="email" maxlength="254" required></div>
        <div><label for="member-password">Initial password</label><input id="member-password" name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" required></div>
        <button class="button primary" type="submit">Add analyst</button>
      </form>
      <p id="member-status" role="status"></p>
      <div id="member-list" class="request-table"></div>
    </section>`;
}

function setupMembers() {
  const form = document.querySelector("#member-form");
  const status = document.querySelector("#member-status");
  const list = document.querySelector("#member-list");
  async function refresh() {
    const data = await api("members");
    spendTable(list, ["Name", "Email", "Role", "Status", "Action"], data.members.map(member => {
      const action = document.createElement("span");
      if (member.role === "analyst" && member.active) {
        const disable = document.createElement("button");
        disable.className = "button";
        disable.textContent = "Disable access";
        disable.onclick = async () => {
          disable.disabled = true;
          try {
            await api("members/disable", {id:member.id});
            status.textContent = "Analyst access disabled.";
            await refresh();
          } catch (error) {
            status.textContent = error.message;
            disable.disabled = false;
          }
        };
        action.append(disable);
      }
      return [member.name, member.email, member.role === "owner" ? "Owner" : "Analyst",
        member.active ? "Active" : "Disabled", action];
    }), "No workspace members.");
  }
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      await api("members/add", Object.fromEntries(new FormData(form)));
      form.reset();
      status.textContent = "Analyst added.";
      await refresh();
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
  refresh().catch(error => {status.textContent = error.message;});
}

async function signout(event) {
  const button = event.currentTarget;
  button.disabled = true;
  const status = document.querySelector("#account-status");
  status.textContent = "";
  try {
    await api("account/signout", {});
    window.location.reload();
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
}
