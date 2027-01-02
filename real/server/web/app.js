const $ = s => document.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let token = sessionStorage.getItem("mypsn2-token");
let authMode = "login";
let mineOnly = false;
let me = null;

async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && token) headers.Authorization = "Bearer " + token;
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

let toastTimer;
function toast(message, isError = false) {
  const el = $("#toast");
  el.textContent = message;
  el.style.borderColor = isError ? "var(--bad)" : "var(--accent)";
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 4200);
}

function requireAuth() {
  if (token) return true;
  openAuth();
  toast("Сначала войдите или создайте аккаунт", true);
  return false;
}

function setToken(value) {
  token = value;
  if (value) sessionStorage.setItem("mypsn2-token", value);
  else sessionStorage.removeItem("mypsn2-token");
  renderAccount();
  renderPlayers();
  renderOrgs();
}

function openAuth() {
  $("#auth-dialog").showModal();
  $("#auth-error").classList.add("hidden");
}
function closeAuth() { $("#auth-dialog").close(); }

async function renderAccount() {
  const box = $("#account");
  if (!token) {
    box.innerHTML = `<button class="btn small primary" id="login-btn">Войти</button>`;
    $("#login-btn").onclick = openAuth;
    me = null;
    return;
  }
  try {
    me = (await api("/freedom/api/me")).user;
    box.innerHTML = `<span class="avatar">${esc(me.onlineId[0].toUpperCase())}</span><strong>${esc(me.onlineId)}</strong><button class="btn small ghost" id="logout-btn">Выйти</button>`;
    $("#logout-btn").onclick = async () => {
      await api("/freedom/api/logout", { method: "POST" }).catch(() => {});
      setToken(null);
      toast("Вы вышли из сети");
    };
  } catch {
    setToken(null);
  }
}

async function renderStats() {
  try {
    const data = await api("/mypsn/api/network", { auth: false });
    $("#status-dot").classList.add("on");
    $("#status-text").textContent = "Сеть активна";
    $("#region-label").textContent = "Регион: " + (data.network.region || "local");
    const s = data.stats;
    $("#stats").innerHTML = [
      ["Аккаунты", s.accounts], ["Онлайн", s.online], ["Дружбы", s.friendships],
      ["Организации", s.organizations], ["Узлы", s.serviceNodes], ["Активные узлы", s.onlineNodes],
    ].map(([label, value]) => `<div class="stat"><b>${value}</b><span>${label}</span></div>`).join("");
    $("#invite-field").classList.toggle("hidden", !data.inviteRequired);
  } catch (err) {
    $("#status-text").textContent = "Нет связи с сервером";
    toast(err.message, true);
  }
}

async function renderPlayers() {
  const box = $("#players-body");
  if (!token) {
    box.innerHTML = `<div class="empty"><h3>Войдите, чтобы увидеть профиль и друзей</h3><p>Единый аккаунт работает в веб-панели, компаньоне и на консоли.</p><button class="btn primary" id="players-auth">Войти / регистрация</button></div>`;
    $("#players-auth").onclick = openAuth;
    return;
  }
  try {
    const [{ user }, friends] = await Promise.all([
      api("/freedom/api/me"),
      api("/freedom/api/friends"),
    ]);
    const statusOptions = ["online", "away", "offline"].map(s =>
      `<option value="${s}" ${user.onlineStatus === s ? "selected" : ""}>${s}</option>`).join("");
    const friendRows = friends.friends.length
      ? friends.friends.map(f => `<div class="list-item"><span><span class="chip ${f.onlineStatus === "online" ? "on" : ""}">${esc(f.onlineStatus)}</span> &nbsp;<strong>${esc(f.onlineId)}</strong> ${f.playingTitleName ? "· " + esc(f.playingTitleName) : ""}</span><button class="btn small danger" data-del-friend="${f.accountId}">Удалить</button></div>`).join("")
      : `<p style="color:var(--muted)">Список друзей пока пуст.</p>`;
    const incoming = friends.incoming.map(f => `<div class="list-item"><span>Заявка от <strong>${esc(f.onlineId)}</strong></span><div class="row"><button class="btn small primary" data-accept="${f.accountId}">Принять</button><button class="btn small danger" data-del-friend="${f.accountId}">Отклонить</button></div></div>`).join("");
    const outgoing = friends.outgoing.length ? `<p style="color:var(--muted)">Исходящие заявки: ${friends.outgoing.map(f => esc(f.onlineId)).join(", ")}</p>` : "";
    box.innerHTML = `
      <div class="card">
        <h3 style="margin-top:0">${esc(user.onlineId)}</h3>
        <p style="color:var(--muted);margin-top:0">Статус: ${esc(user.onlineStatus)} · Платформа: ${esc(user.platform)} · About me: ${esc(user.aboutMe || "—")}</p>
        <form id="presence-form" class="row">
          <select name="onlineStatus">${statusOptions}</select>
          <input name="playingTitleName" maxlength="100" placeholder="Игра (необязательно)" value="${esc(user.playingTitleName || "")}">
          <button class="btn small primary" type="submit">Обновить статус</button>
        </form>
      </div>
      <div class="card" style="margin-top:14px">
        <h4 style="margin-top:0">Добавить друга</h4>
        <form id="add-friend" class="row"><input name="onlineId" required placeholder="Online ID игрока" minlength="3" maxlength="24"><button class="btn small primary" type="submit">Отправить заявку</button></form>
      </div>
      <div class="card" style="margin-top:14px">
        <h4 style="margin-top:0">Друзья (${friends.friends.length})</h4>
        <div class="list">${friendRows}${incoming}${outgoing}</div>
      </div>`;
    $("#presence-form").onsubmit = async e => {
      e.preventDefault();
      const f = new FormData(e.target);
      await api("/freedom/api/presence", { method: "PUT", body: {
        onlineStatus: f.get("onlineStatus"), platform: "PS5", playingTitleId: "", playingTitleName: f.get("playingTitleName") || "",
      }});
      toast("Статус обновлён"); renderPlayers(); renderStats();
    };
    $("#add-friend").onsubmit = async e => {
      e.preventDefault();
      await api("/freedom/api/friends", { method: "POST", body: { onlineId: new FormData(e.target).get("onlineId") } });
      toast("Заявка отправлена"); renderPlayers();
    };
    box.querySelectorAll("[data-accept]").forEach(b => b.onclick = async () => {
      await api(`/freedom/api/friends/${b.dataset.accept}/accept`, { method: "POST" });
      toast("Заявка принята"); renderPlayers(); renderStats();
    });
    box.querySelectorAll("[data-del-friend]").forEach(b => b.onclick = async () => {
      await api(`/freedom/api/friends/${b.dataset.delFriend}`, { method: "DELETE" });
      toast("Связь удалена"); renderPlayers(); renderStats();
    });
  } catch (err) { box.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

async function renderOrgs() {
  const box = $("#org-list");
  try {
    const path = mineOnly ? "/mypsn/api/organizations?mine=1" : "/mypsn/api/organizations";
    const { organizations } = await api(path, { auth: mineOnly });
    if (!organizations.length) {
      box.innerHTML = `<div class="empty"><h3>Организаций пока нет</h3><p>Создайте первую — и подключите к ней выделенный сервер.</p></div>`;
      return;
    }
    box.innerHTML = organizations.map(o => `
      <div class="card org-card">
        <div class="row"><h3>${esc(o.name)}</h3><span class="chip slug">${esc(o.slug)}</span></div>
        <p>${esc(o.description || "Описание не указано")}</p>
        <div class="chips">
          <span class="chip">${esc(o.region || "без региона")}</span>
          <span class="chip">${o.memberCount} участн.</span>
          <span class="chip ${o.onlineNodes ? "on" : ""}">${o.onlineNodes}/${o.nodeCount} узлов online</span>
          <span class="chip">${o.visibility === "private" ? "приватная" : "открытая"}</span>
        </div>
        <div class="row"><button class="btn small" data-org-open="${esc(o.id)}">Открыть</button>
          ${token && o.visibility === "public" ? `<button class="btn small" data-org-join="${esc(o.id)}">Вступить</button>` : ""}
        </div>
      </div>`).join("");
    box.querySelectorAll("[data-org-open]").forEach(b => b.onclick = () => openOrg(b.dataset.orgOpen));
    box.querySelectorAll("[data-org-join]").forEach(b => b.onclick = async () => {
      if (!requireAuth()) return;
      await api(`/mypsn/api/organizations/${b.dataset.orgJoin}/join`, { method: "POST" });
      toast("Вы вступили в организацию"); renderOrgs(); renderStats();
    });
  } catch (err) { box.innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

async function openOrg(id) {
  try {
    const { organization: o } = await api(`/mypsn/api/organizations/${id}`);
    const canManage = me && o.members.some(m => m.accountId === me.accountId && ["owner", "admin"].includes(m.role));
    const nodeRows = o.nodes.length ? o.nodes.map(n => `
      <div class="list-item"><span><strong>${esc(n.name)}</strong> <span class="chip">${esc(n.kind)}</span> <span class="chip ${n.status === "online" ? "on" : "off"}">${esc(n.status)}</span><br><code>${esc(n.endpoint)}</code></span>
      ${canManage ? `<div class="row"><button class="btn small" data-status-node="${esc(n.id)}" data-status="${n.status === "online" ? "offline" : "online"}">${n.status === "online" ? "Выключить" : "Включить"}</button><button class="btn small danger" data-del-node="${esc(n.id)}">✕</button></div>` : ""}</div>`).join("")
      : `<p style="color:var(--muted)">Узлы ещё не подключены.</p>`;
    const memberRows = o.members.map(m => `<span class="chip">${esc(m.onlineId || m.accountId)} · ${esc(m.role)}</span>`).join(" ");
    $("#org-detail").innerHTML = `
      <h2 style="margin:0 0 4px">${esc(o.name)}</h2>
      <p style="color:var(--muted);margin:0 0 14px">/${esc(o.slug)} · ${esc(o.region || "без региона")} · создатель ${esc(o.ownerAccountId)}</p>
      <p>${esc(o.description || "")}</p>
      <h4>Участники (${o.members.length})</h4><div class="chips">${memberRows}</div>
      <h4>Серверы организации (${o.nodes.length})</h4><div class="list">${nodeRows}</div>
      ${canManage ? `<form id="node-form" class="node-form">
        <h4>Подключить узел</h4>
        <div class="grid">
          <label>Имя<input name="name" required maxlength="60" placeholder="EU voice relay"></label>
          <label>Тип<select name="kind"><option value="game">game</option><option value="voice">voice</option><option value="social">social</option><option value="saves">saves</option><option value="gateway">gateway</option><option value="custom">custom</option></select></label>
          <label>Endpoint<input name="endpoint" required placeholder="https://node.example.org"></label>
          <label>Регион<input name="region" maxlength="40" placeholder="EU-Central"></label>
        </div>
        <div class="form-actions"><button class="btn small primary" type="submit">Добавить узел</button></div>
      </form>` : ""}`;
    $("#org-dialog").showModal();
    if (canManage) {
      $("#node-form").onsubmit = async e => {
        e.preventDefault();
        const f = new FormData(e.target);
        await api(`/mypsn/api/organizations/${o.id}/nodes`, { method: "POST", body: Object.fromEntries(f) });
        toast("Узел добавлен"); openOrg(o.id); renderOrgs(); renderNodes(); renderStats();
      };
      $("#org-detail").querySelectorAll("[data-status-node]").forEach(b => b.onclick = async () => {
        await api(`/mypsn/api/organizations/${o.id}/nodes/${b.dataset.statusNode}`, { method: "PATCH", body: { status: b.dataset.status } });
        openOrg(o.id); renderOrgs(); renderNodes(); renderStats();
      });
      $("#org-detail").querySelectorAll("[data-del-node]").forEach(b => b.onclick = async () => {
        await api(`/mypsn/api/organizations/${o.id}/nodes/${b.dataset.delNode}`, { method: "DELETE" });
        toast("Узел удалён"); openOrg(o.id); renderOrgs(); renderNodes(); renderStats();
      });
    }
  } catch (err) { toast(err.message, true); }
}

async function renderNodes() {
  const kind = $("#filter-kind").value;
  try {
    const { nodes } = await api(`/mypsn/api/discovery?status=all${kind ? "&kind=" + encodeURIComponent(kind) : ""}`, { auth: false });
    $("#nodes-table").innerHTML = `<thead><tr><th>Организация</th><th>Узел</th><th>Тип</th><th>Регион</th><th>Endpoint</th><th>Статус</th></tr></thead><tbody>` +
      (nodes.length ? nodes.map(n => `<tr><td>${esc(n.organizationName)} <span class="chip slug">/${esc(n.organizationSlug)}</span></td><td>${esc(n.name)}</td><td>${esc(n.kind)}</td><td>${esc(n.region || "—")}</td><td><code>${esc(n.endpoint)}</code></td><td><span class="chip ${n.status === "online" ? "on" : "off"}">${esc(n.status)}</span></td></tr>`).join("")
        : `<tr><td colspan="6" style="color:var(--muted);text-align:center;padding:26px">Узлы не найдены</td></tr>`) + `</tbody>`;
  } catch (err) { toast(err.message, true); }
}

// Wiring
$("#tabs").onclick = e => {
  const btn = e.target.closest(".tab");
  if (!btn) return;
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t === btn));
  document.querySelectorAll("main > section").forEach(s => s.classList.toggle("hidden", s.id !== "tab-" + btn.dataset.tab));
  if (btn.dataset.tab === "players") renderPlayers();
  if (btn.dataset.tab === "orgs") renderOrgs();
  if (btn.dataset.tab === "nodes") renderNodes();
};
$("#hero-auth").onclick = () => { authMode = "register"; syncAuthMode(); openAuth(); };
$("#refresh-players").onclick = renderPlayers;
$("#refresh-nodes").onclick = renderNodes;
$("#filter-kind").onchange = renderNodes;
$("#toggle-mine").onclick = e => { mineOnly = !mineOnly; e.target.classList.toggle("primary", mineOnly); if (mineOnly && !requireAuth()) { mineOnly = false; e.target.classList.remove("primary"); } else renderOrgs(); };
$("#new-org-btn").onclick = () => { if (requireAuth()) $("#org-form").classList.toggle("hidden"); };
$("#org-form-cancel").onclick = () => $("#org-form").classList.add("hidden");
$("#org-form").onsubmit = async e => {
  e.preventDefault();
  try {
    const body = Object.fromEntries(new FormData(e.target));
    await api("/mypsn/api/organizations", { method: "POST", body });
    e.target.reset();
    e.target.classList.add("hidden");
    toast("Организация создана"); renderOrgs(); renderStats();
  } catch (err) { toast(err.message, true); }
};
document.querySelectorAll(".switch button").forEach(b => b.onclick = () => { authMode = b.dataset.mode; syncAuthMode(); });
function syncAuthMode() {
  document.querySelectorAll(".switch button").forEach(b => b.classList.toggle("active", b.dataset.mode === authMode));
  $("#auth-title").textContent = authMode === "register" ? "Регистрация в myPSN2" : "Вход в myPSN2";
  $("#auth-submit").textContent = authMode === "register" ? "Создать аккаунт" : "Войти";
  $("#auth-form").querySelector('[name="password"]').minLength = authMode === "register" ? 10 : 1;
}
$("#auth-form").onsubmit = async e => {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  if (!body.inviteCode) delete body.inviteCode;
  try {
    const data = await api(`/freedom/api/${authMode}`, { method: "POST", body, auth: false });
    setToken(data.token);
    closeAuth();
    e.target.reset();
    toast(authMode === "register" ? "Аккаунт создан, добро пожаловать!" : "Вы вошли в сеть");
  } catch (err) {
    $("#auth-error").textContent = err.message;
    $("#auth-error").classList.remove("hidden");
  }
};

renderAccount();
renderStats();
