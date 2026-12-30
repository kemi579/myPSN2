const $ = name => document.querySelector(name);
const button = $("#approve");
let creating = false;
let inviteRequired = false;
let token = sessionStorage.getItem("freedom-token");
const fromQR = location.hash.slice(1).toUpperCase();
if (/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(fromQR)) $("#code").value = fromQR;
history.replaceState(null, "", "/link");

async function request(route, body) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  const response = await fetch("/freedom/api/" + route, {
    method: body ? "POST" : "GET", headers, body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 401) signedOut();
    throw Object.assign(new Error(result.error || "Please try again."), { status: response.status });
  }
  return result;
}

function showInvite() {
  $("#invite-field").hidden = !(creating && inviteRequired);
  $("#invite").required = creating && inviteRequired;
}

function showForm(register) {
  creating = register;
  $("#name").disabled = $("#password").disabled = $("#invite").disabled = false;
  $("#heading").textContent = creating ? "Create your Freedom account" : "Link your TV";
  $("#error").textContent = "";
  $("#login").hidden = $("#mode").hidden = false;
  $("#switch").hidden = true;
  $("#name").required = $("#password").required = true;
  $("#name").maxLength = creating ? 16 : 24;
  $("#password").autocomplete = creating ? "new-password" : "current-password";
  $("#password").minLength = creating ? 10 : 0;
  $("#password").value = $("#invite").value = "";
  $("#rules").hidden = !creating;
  $("#mode").textContent = creating ? "Already have an account? Sign in" : "Create a Freedom account";
  button.textContent = creating ? "Create account and link TV" : "Sign in and link TV";
  button.disabled = false;
  showInvite();
}

function signedOut() {
  token = null;
  sessionStorage.removeItem("freedom-token");
  showForm(false);
}

function signedIn(user) {
  creating = false;
  $("#password").value = $("#invite").value = "";
  $("#login").hidden = $("#mode").hidden = true;
  $("#name").disabled = $("#password").disabled = $("#invite").disabled = true;
  $("#switch").hidden = false;
  $("#heading").textContent = "Link your TV";
  button.textContent = "Link as " + user.onlineId;
}

$("#mode").onclick = () => {
  showForm(!creating);
  $("#name").focus();
};
$("#switch").onclick = () => {
  $("#name").value = "";
  signedOut();
  $("#name").focus();
};

async function init() {
  fetch("/freedom/health").then(response => response.json()).then(info => {
    inviteRequired = Boolean(info.inviteRequired);
    showInvite();
  }).catch(() => {});
  if (!token) return signedOut();
  try {
    const { user } = await request("me");
    signedIn(user);
    button.disabled = false;
  } catch {
    signedOut();
  }
}

$("#credentials").onsubmit = async event => {
  event.preventDefault();
  if (button.disabled) return;
  $("#error").textContent = "";
  const code = $("#code").value.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z2-9]{8}$/.test(code)) {
    $("#error").textContent = "Enter the eight characters shown on your TV.";
    return;
  }
  button.disabled = $("#mode").disabled = $("#switch").disabled = true;
  $("#code").readOnly = true;
  try {
    if (!token) {
      const details = { onlineId: $("#name").value.trim(), password: $("#password").value };
      if (creating) details.inviteCode = $("#invite").value.trim();
      const login = await request(creating ? "register" : "login", details);
      token = login.token;
      signedIn(login.user);
      sessionStorage.setItem("freedom-token", token);
    }
    await request("device/approve", { code: code.slice(0, 4) + "-" + code.slice(4) });
    $("#credentials").hidden = true;
    $("#loading").hidden = false;
  } catch (error) {
    $("#error").textContent = error.message;
    if (creating && error.status === 403) {
      inviteRequired = true;
      showInvite();
      $("#invite").focus();
    }
    if (error.status === 410) $("#code").select();
  } finally {
    $("#code").readOnly = false;
    button.disabled = $("#mode").disabled = $("#switch").disabled = false;
  }
};
init();
