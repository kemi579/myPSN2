// Classic script so accounts and friends also work without ES modules or WebRTC.
(function () {
  "use strict";
  function el(id) { return document.getElementById(id); }
  function text(id, value) { el(id).textContent = value; }
  function focus(id) { el(id).focus(); }
  function show(id, visible) { el(id).hidden = !visible; }
  function emit(name, value) {
    window.dispatchEvent(new CustomEvent("freedom-" + name, { detail: value }));
  }

  var storageKey = "freedom.console.token";
  var token = "", me = null, requireInvite = false;
  var creating = window.location.hash === "#create";
  var linkId = 0, pollTimer, socket, reconnect, heartbeat, live = false;
  var tab = "all", active = "", directory = null, changeId = 0, requesting = false;
  var flashTimer, refreshTimer, retryTimer;
  function savedToken() {
    try { return localStorage.getItem(storageKey) || ""; }
    catch (error) { return ""; }
  }
  function store(value) {
    try {
      if (value) localStorage.setItem(storageKey, value);
      else localStorage.removeItem(storageKey);
      return true;
    } catch (error) { return false; }
  }
  function request(path, method, body, key) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open(method || "GET", path, true);
      xhr.timeout = 15000;
      if (key) xhr.setRequestHeader("Authorization", "Bearer " + key);
      if (body) xhr.setRequestHeader("Content-Type", "application/json");
      xhr.onload = function () {
        var result;
        try { result = JSON.parse(xhr.responseText); }
        catch (error) { return reject(new Error("Freedom returned an unexpected response.")); }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(result);
        var issue = new Error(result.error || "Please try again.");
        issue.status = xhr.status;
        reject(issue);
      };
      xhr.onerror = xhr.ontimeout = function () {
        reject(new Error("Can't reach Freedom. Check your connection and try again."));
      };
      xhr.send(body ? JSON.stringify(body) : null);
    });
  }
  async function api(route, method, body) {
    var key = token;
    try {
      return await request("/freedom/api" + route, method, body, key);
    } catch (error) {
      if (error.status === 401 && key && key === token) signOut("Your session ended. Sign in again.");
      throw error;
    }
  }

  function feedback(message, error) {
    clearTimeout(flashTimer);
    el("feedback").className = error ? "error" : "";
    text("feedback", message);
    if (message) flashTimer = setTimeout(function () { text("feedback", ""); }, 6500);
  }
  function gate(register) {
    creating = register;
    linkId++;
    clearTimeout(pollTimer);
    show("phone", false);
    show("loading", false);
    show("login", true);
    text("gate-error", "");
    text("heading", register ? "Create Freedom Network Account" : "Freedom Network Login");
    text("submit", register ? "Create account" : "Sign in to Freedom Network");
    text("mode", register ? "Back to sign in" : "Create a Freedom account");
    show("link-phone", !register);
    show("save-password", register);
    show("invite-line", register && requireInvite);
    el("invite").required = register && requireInvite;
    el("username").maxLength = register ? 16 : 24;
    el("username").pattern = register ? "[A-Za-z0-9_\\-]{3,16}" : "[A-Za-z0-9_\\-]{3,24}";
    el("username").title = register ? "Use 3 to 16 letters, numbers, underscores or hyphens." : "Use 3 to 24 letters, numbers, underscores or hyphens.";
    el("password").autocomplete = register ? "new-password" : "current-password";
    el("password").placeholder = register ? "10 to 128 characters" : "";
    el("password").value = "";
    el("invite").value = "";
    focus("username");
  }
  el("mode").onclick = function () { gate(!creating); };
  el("login").onsubmit = async function (event) {
    event.preventDefault();
    if (el("submit").disabled) return;
    el("submit").disabled = el("mode").disabled = el("link-phone").disabled = true;
    text("submit", creating ? "Creating account…" : "Signing in…");
    text("gate-error", "");
    var details = { onlineId: el("username").value.trim(), password: el("password").value };
    if (creating) details.inviteCode = el("invite").value.trim();
    try {
      var result = await api(creating ? "/register" : "/login", "POST", details);
      signIn(result);
    } catch (error) {
      if (creating && error.status === 403) {
        requireInvite = true;
        show("invite-line", true);
        el("invite").required = true;
      }
      text("gate-error", error.message);
      focus(error.status === 403 ? "invite" : "password");
    } finally {
      el("submit").disabled = el("mode").disabled = el("link-phone").disabled = false;
      text("submit", creating ? "Create account" : "Sign in to Freedom Network");
    }
  };

  async function linkPhone() {
    var flow = ++linkId;
    clearTimeout(pollTimer);
    show("login", false);
    show("phone", true);
    show("qr", false);
    show("retry-link", false);
    text("phone-info", "Getting a code…");
    text("phone-url", "");
    text("code", "");
    text("gate-error", "");
    focus("cancel-link");
    function failed(error) {
      if (flow !== linkId) return;
      show("qr", false);
      show("retry-link", true);
      text("phone-info", error.message);
      text("phone-url", "");
      text("code", "");
      focus("retry-link");
    }
    try {
      var session = await api("/device/start", "POST");
      if (flow !== linkId) return;
      text("phone-info", "Scan this code or enter the code below on your phone.");
      text("phone-url", session.verificationUrl.replace(/^https?:\/\//, ""));
      text("code", session.code);
      el("qr").onload = function () { if (flow === linkId) show("qr", true); };
      el("qr").src = session.qrUrl;
      async function poll() {
        if (flow !== linkId) return;
        if (Date.now() >= session.expiresAt) return failed(new Error("This code expired."));
        try {
          var answer = await api("/device/poll", "POST", { deviceToken: session.deviceToken });
          if (flow !== linkId) {
            if (answer.token) request("/freedom/api/logout", "POST", null, answer.token).catch(function () {});
            return;
          }
          if (!answer.pending) return signIn(answer);
          pollTimer = setTimeout(poll, 3000);
        } catch (error) { failed(error); }
      }
      pollTimer = setTimeout(poll, 3000);
    } catch (error) { failed(error); }
  }
  el("link-phone").onclick = el("retry-link").onclick = linkPhone;
  el("cancel-link").onclick = function () { gate(false); focus("link-phone"); };

  function sendSession() { emit("session", me ? { token: token } : null); }
  window.addEventListener("freedom-party-ready", function () {
    sendSession();
    emit("party", !!me && tab === "party");
  });
  window.addEventListener("freedom-call", function (event) { show("call", !!event.detail); });

  function signIn(result, restored) {
    linkId++;
    token = result.token;
    me = result.user;
    el("send").disabled = false;
    el("password").value = el("invite").value = el("username").value = "";
    show("gate", false);
    show("social", true);
    show("account", true);
    document.body.className = "signed";
    text("my-name", me.onlineId);
    sendSession();
    selectTab("all");
    if (!restored && !store(el("remember").checked ? token : "") && el("remember").checked) {
      feedback("This browser can only keep you signed in until the page closes.", true);
    }
    connect();
    refresh();
    updatePresence();
    heartbeat = setInterval(function () {
      if (!live) { updatePresence(); refresh(); }
    }, 60000);
  }
  function signOut(reason) {
    if (savedToken() === token) store("");
    token = "";
    me = null;
    sendSession();
    clearTimeout(reconnect);
    clearTimeout(refreshTimer);
    clearTimeout(retryTimer);
    clearInterval(heartbeat);
    if (socket) socket.close();
    socket = null;
    live = false;
    directory = null;
    changeId++;
    requesting = false;
    show("social", false);
    show("account", false);
    show("gate", true);
    show("call", false);
    document.body.className = "";
    el("target").value = "";
    text("people", "");
    text("network", "");
    gate(false);
    text("gate-error", reason || "");
  }
  el("logout").onclick = function () {
    request("/freedom/api/logout", "POST", null, token).catch(function () {
      if (!me) text("gate-error", "Signed out here. Could not reach Freedom to end the server session.");
    });
    signOut();
  };

  function updatePresence() {
    api("/presence", "PUT", { onlineStatus: "online", platform: "PS5" }).catch(function () {});
  }
  function connect() {
    if (!me || !window.WebSocket) return;
    var ws;
    try {
      ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/freedom/events");
    } catch (error) { return; }
    socket = ws;
    ws.onopen = function () {
      if (socket === ws) ws.send(JSON.stringify({ type: "auth", token: token }));
    };
    ws.onmessage = function (event) {
      if (ws !== socket) return;
      var message = JSON.parse(event.data);
      if (message.type === "ready") { live = true; text("network", ""); }
      if (["ready", "friends", "presence"].indexOf(message.type) !== -1) {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(refresh, 130);
      }
    };
    ws.onclose = function (event) {
      if (ws !== socket) return;
      live = false;
      if (event.code === 4001) return signOut("Your session ended. Sign in again.");
      text("network", "Reconnecting to live updates…");
      reconnect = setTimeout(connect, 6000);
    };
  }
  async function refresh() {
    if (!me) return;
    clearTimeout(retryTimer);
    var change = ++changeId;
    try {
      var response = await api("/friends");
      if (change !== changeId) return;
      text("network", live || !socket ? "" : "Connecting to live updates…");
      if (JSON.stringify(response) === JSON.stringify(directory)) return;
      directory = response;
      render();
    } catch (error) {
      if (change === changeId) {
        text("network", "Can't update friends. Retrying…");
        retryTimer = setTimeout(refresh, 8000);
      }
    }
  }
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && me) refresh();
  });

  function selectTab(name) {
    tab = name;
    active = "";
    feedback("");
    ["all", "requests", "party"].forEach(function (id) {
      el(id).setAttribute("aria-pressed", String(id === tab));
    });
    show("add", name === "add");
    show("voice", name === "party");
    if (name === "party" && !el("voice-qr").src) {
      text("voice-link", el("voice-link").href);
      el("voice-qr").onload = function () { show("voice-qr", true); };
      el("voice-qr").src = "/freedom/party-qr.svg";
    }
    emit("party", name === "party");
    render();
    focus(name === "add" ? "target" : name);
  }
  ["all", "requests", "party"].forEach(function (id) {
    el(id).onclick = function () { selectTab(id); };
  });
  el("show-add").onclick = function () { selectTab("add"); };
  el("cancel").onclick = function () { selectTab("all"); };
  el("add").onsubmit = function (event) {
    event.preventDefault();
    var name = el("target").value.trim();
    mutate("/friends", "POST", { onlineId: name }, "Request sent to " + name + ".");
  };

  async function mutate(path, method, data, message) {
    if (requesting) return;
    var key = token;
    requesting = true;
    el("send").disabled = true;
    try {
      var result = await api(path, method, data);
      if (key !== token) return;
      changeId++;
      directory = result;
      if (data) {
        el("target").value = "";
        selectTab("requests");
      } else {
        render();
        focus(tab === "add" ? "target" : tab);
      }
      feedback(message);
    } catch (error) {
      if (key === token) {
        feedback(error.message, true);
        if (data) focus("target");
        if (error.status === 404) refresh();
      }
    } finally {
      if (key === token) {
        requesting = false;
        el("send").disabled = false;
      }
    }
  }
  function status(player) {
    if (directory.incoming.indexOf(player) !== -1) return "Incoming request";
    if (directory.outgoing.indexOf(player) !== -1) return "Request sent";
    if (player.onlineStatus === "offline") return "Offline";
    var game = player.playingTitleName || player.playingTitleId;
    var online = player.onlineStatus === "away" ? "Away" : "Online";
    return game ? online + " · " + game : online;
  }
  function avatar(node, player) {
    var tint = Number(player.accountId.slice(-2)) % 5;
    node.className = "avatar tint" + tint + " " + (player.onlineStatus || "");
    node.textContent = player.onlineId.slice(0, 2).toUpperCase();
    node.setAttribute("aria-hidden", "true");
  }
  function button(label, className, handler) {
    var node = document.createElement("button");
    node.textContent = label;
    node.className = className;
    node.onclick = handler;
    return node;
  }
  function details(player) {
    active = player.accountId;
    var row = el("people").firstElementChild;
    while (row) {
      row.setAttribute("aria-pressed", String(row.id === "row-" + active));
      row = row.nextElementSibling;
    }
    avatar(el("portrait"), player);
    text("name", player.onlineId);
    text("activity", status(player) + (player.platform && player.onlineStatus !== "offline" ? " · " + player.platform : ""));
    text("about", player.aboutMe || "");
    var path = "/friends/" + player.accountId;
    var actions = el("actions");
    actions.textContent = "";
    function remove(label, message) {
      actions.appendChild(button(label, "", function () { mutate(path, "DELETE", null, message); }));
    }
    if (directory.incoming.indexOf(player) !== -1) {
      actions.appendChild(button("Accept", "primary", function () {
        mutate(path + "/accept", "POST", null, "You and " + player.onlineId + " are now friends.");
      }));
      remove("Decline", "Request declined.");
    } else if (directory.outgoing.indexOf(player) !== -1) {
      remove("Cancel request", "Request canceled.");
    } else {
      actions.appendChild(button("Remove friend", "", function () {
        actions.textContent = "";
        actions.appendChild(button("Keep friend", "", function () {
          details(player);
          actions.firstChild.focus();
        }));
        actions.appendChild(button("Confirm removal", "danger", function () {
          mutate(path, "DELETE", null, player.onlineId + " removed.");
        }));
        actions.firstChild.focus();
      }));
    }
  }
  function playerRow(player) {
    var item = document.createElement("button");
    item.id = "row-" + player.accountId;
    item.className = "player";
    var icon = document.createElement("span");
    avatar(icon, player);
    var summary = document.createElement("span");
    summary.className = "summary";
    var name = document.createElement("strong");
    name.textContent = player.onlineId;
    var presence = document.createElement("small");
    presence.textContent = status(player);
    summary.appendChild(name);
    summary.appendChild(presence);
    item.appendChild(icon);
    item.appendChild(summary);
    item.onfocus = function () { if (active !== player.accountId) details(player); };
    item.onclick = function () {
      details(player);
      el("actions").firstChild.focus();
    };
    return item;
  }
  function render() {
    var roster = tab === "all" || tab === "requests";
    var container = el("people");
    var oldFocus = document.activeElement;
    var refocus = container.contains(oldFocus) || el("actions").contains(oldFocus);
    var scroll = container.scrollTop;
    show("roster", false);
    show("empty", roster);
    if (!directory) {
      text("empty-title", "Loading friends…");
      text("empty-copy", "");
      text("total", "");
      show("badge", false);
      return;
    }
    var count = directory.friends.filter(function (user) { return user.onlineStatus !== "offline"; }).length;
    text("total", directory.friends.length ? count + " of " + directory.friends.length + " online" : "");
    text("badge", directory.incoming.length);
    show("badge", directory.incoming.length > 0);
    if (!roster) return;
    var rank = { online: 0, away: 1, offline: 2 };
    var players = tab === "requests" ? directory.incoming.concat(directory.outgoing) :
      directory.friends.slice().sort(function (a, b) {
        return rank[a.onlineStatus] - rank[b.onlineStatus] || a.onlineId.localeCompare(b.onlineId);
      });
    if (!players.length) {
      text("empty-title", tab === "all" ? "No friends yet" : "No pending requests");
      text("empty-copy", tab === "all" ? "Choose Add friend and enter their Freedom online ID." : "Requests you send or receive will appear here.");
      if (refocus) focus(tab);
      return;
    }
    show("roster", true);
    show("empty", false);
    container.textContent = "";
    var selected = players[0];
    players.forEach(function (player) {
      container.appendChild(playerRow(player));
      if (player.accountId === active) selected = player;
    });
    details(selected);
    container.scrollTop = scroll;
    if (refocus) focus("row-" + active);
  }

  // Prefer controls in the same row or column. Offscreen list rows remain reachable.
  function move(direction) {
    var current = document.activeElement;
    var controls = document.querySelectorAll("button:enabled, input:enabled, a[href]");
    if (!current || current === document.body) return focus(me ? "all" : el("phone").hidden ? "username" : "cancel-link");
    if (direction === "Up" && current.parentNode.tagName === "NAV") return focus("show-add");
    if (direction === "Down" && current.id === "show-add") return focus(tab === "add" ? "target" : tab);
    var rect = current.getBoundingClientRect();
    var horizontal = direction === "Left" || direction === "Right";
    var sign = direction === "Down" || direction === "Right" ? 1 : -1;
    var best = Infinity, choice;
    for (var i = 0; i < controls.length; i++) {
      var candidate = controls[i];
      if (candidate === current || !candidate.getClientRects().length) continue;
      var box = candidate.getBoundingClientRect();
      var dx = (box.left + box.right - rect.left - rect.right) / 2;
      var dy = (box.top + box.bottom - rect.top - rect.bottom) / 2;
      var distance = (horizontal ? dx : dy) * sign;
      var offset = Math.abs(horizontal ? dy : dx);
      if (distance < 3) continue;
      var overlaps = horizontal ? box.left < rect.right && rect.left < box.right :
        box.top < rect.bottom && rect.top < box.bottom;
      if (overlaps) continue;
      var aligned = horizontal ? box.top < rect.bottom && rect.top < box.bottom :
        box.left < rect.right && rect.left < box.right;
      var score = distance + (aligned ? .2 : 2.5) * offset;
      if (score < best) { choice = candidate; best = score; }
    }
    if (choice) choice.focus();
  }
  function back() {
    if (!me) {
      if (!el("phone").hidden) el("cancel-link").click();
      else if (creating && !el("mode").disabled) gate(false);
      else focus("username");
      return;
    }
    if (el("actions").contains(document.activeElement) && el("row-" + active)) focus("row-" + active);
    else selectTab("all");
  }
  document.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
    var key = event.key || { 37: "ArrowLeft", 38: "ArrowUp", 39: "ArrowRight", 40: "ArrowDown", 27: "Escape" }[event.keyCode];
    var field = event.target.tagName === "INPUT";
    if (key === "Escape") { event.preventDefault(); back(); }
    else if (/^Arrow(Up|Down|Left|Right)$/.test(key)) {
      if (field && event.target.type !== "checkbox" && (key === "ArrowLeft" || key === "ArrowRight")) return;
      event.preventDefault();
      move(key.slice(5));
    } else if (key === "Enter" && field) {
      if (event.target.type === "checkbox") { event.preventDefault(); event.target.click(); }
      else if (event.target.id === "username" || (event.target.id === "password" && el("invite").required)) {
        event.preventDefault();
        move("Down");
      }
    }
  });

  var held = "", repeatAt = 0, usingPad = false;
  function scanGamepad() {
    if (document.hidden) return;
    var pads;
    try { pads = navigator.getGamepads(); } catch (error) { clearInterval(padTimer); return; }
    var pad;
    for (var i = 0; i < pads.length; i++) {
      if (pads[i] && pads[i].buttons.length >= 16) { pad = pads[i]; break; }
    }
    if (usingPad !== !!pad) {
      usingPad = !!pad;
      text("move-key", pad ? "D-pad" : "↑ ↓ ← →");
      text("select-key", pad ? "×" : "Enter");
      text("back-key", pad ? "○" : "Esc");
    }
    if (!pad) return;
    var b = pad.buttons, x = pad.axes[0], y = pad.axes[1];
    var action = b[0].pressed ? "select" : b[1].pressed ? "back" :
      b[12].pressed || y < -.65 ? "Up" : b[13].pressed || y > .65 ? "Down" :
      b[14].pressed || x < -.65 ? "Left" : b[15].pressed || x > .65 ? "Right" : "";
    if (!action) { held = ""; return; }
    if (held === action && (action === "select" || action === "back" || Date.now() < repeatAt)) return;
    repeatAt = Date.now() + (held === action ? 145 : 390);
    held = action;
    if (action === "select") document.activeElement.click();
    else if (action === "back") back();
    else move(action);
  }
  var padTimer = navigator.getGamepads ? setInterval(scanGamepad, 55) : null;
  function clock() {
    text("clock", new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  }
  clock();
  setInterval(clock, 15000);
  request("/freedom/health").then(function (info) {
    requireInvite = !!info.inviteRequired;
    if (creating && requireInvite) {
      show("invite-line", true);
      el("invite").required = true;
    }
  }).catch(function () {});
  var explicitLogin = /(?:^|[?&])login=1(?:&|$)/.test(window.location.search);
  token = creating || explicitLogin ? "" : savedToken();
  if (token) {
    api("/me").then(function (result) {
      signIn({ user: result.user, token: token }, true);
    }).catch(function (error) {
      if (!token) return;
      token = "";
      gate(false);
      text("gate-error", error.message);
    });
  } else gate(creating);
})();
