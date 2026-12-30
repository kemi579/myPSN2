import { connectVoice } from '../voice.js';

// Keep the static phone option usable even on browsers that skip modules
// or do not expose a microphone to the page.
if (navigator.mediaDevices?.getUserMedia && window.RTCPeerConnection && window.WebSocket) {
  installParty();
}

function installParty() {
  const get = id => document.getElementById(id);
  const container = get('voice');
  const controls = document.createElement('div');
  controls.id = 'voice-controls';
  controls.innerHTML = `
    <div id="voice-start">
      <h2>Talk on this device</h2>
      <p>Allow microphone access to talk with up to five other players.</p>
      <button id="voice-create" class="primary" disabled>Create party</button>
      <form id="voice-join">
        <label for="voice-code">Join with a room code</label>
        <div>
          <input id="voice-code" required maxlength="12" autocomplete="off" spellcheck="false"
            placeholder="12 characters" pattern="[A-Fa-f0-9]{12}" title="Enter the 12-character code">
          <button id="voice-enter" disabled>Join party</button>
        </div>
      </form>
    </div>
    <div id="voice-active" hidden>
      <div id="voice-info">
        <h2>Share this room code</h2>
        <output id="voice-key"></output>
        <p id="voice-mic"></p>
        <div class="actions">
          <button id="voice-mute" class="primary">Mute</button>
          <button id="voice-leave" class="danger">Leave party</button>
        </div>
      </div>
      <div id="voice-team">
        <h2 id="voice-count"></h2>
        <ul id="voice-members"></ul>
      </div>
    </div>
    <p id="voice-status" role="status">Connecting to voice chat…</p>
    <button id="voice-cancel" hidden>Cancel</button>
    <p id="voice-error" role="alert"></p>`;
  container.insertBefore(controls, get('voice-phone'));

  let token, voice, active = false, waiting = false;
  let visible = !container.hidden;
  const showError = message => { get('voice-error').textContent = message; };
  function setActive(inParty, busy) {
    const changed = active !== inParty;
    const focusChanged = changed || waiting !== busy;
    active = inParty;
    waiting = busy;
    get('voice-start').hidden = active || busy;
    get('voice-cancel').hidden = !busy;
    get('voice-phone').hidden = active;
    get('voice-active').hidden = !active;
    if (changed) window.dispatchEvent(new CustomEvent('freedom-call', { detail: active }));
    if (visible && focusChanged) get(active ? 'voice-mute' : busy ? 'voice-cancel' : 'voice-create').focus();
  }

  function render({ connected, busy, muted, roomCode, members }) {
    get('voice-create').disabled = get('voice-enter').disabled = !connected || busy;
    get('voice-status').textContent = !connected ? 'Connecting to voice chat…' : busy ? 'Starting your microphone…' : '';
    setActive(Boolean(roomCode), Boolean(busy));
    get('voice-key').textContent = roomCode;
    get('voice-members').textContent = '';
    if (!active) return;
    get('voice-code').value = '';
    get('voice-mute').textContent = muted ? 'Unmute' : 'Mute';
    get('voice-mic').textContent = muted ? 'Your microphone is muted.' : 'Your microphone is on.';
    get('voice-count').textContent = 'In the party · ' + members.length + ' of 6';
    for (const member of members) {
      const row = document.createElement('li');
      const name = document.createElement('strong');
      name.textContent = member.onlineId + (member.me ? ' (you)' : '');
      const status = document.createElement('span');
      status.textContent = !member.connected ? 'Connecting…' : (member.me ? muted : member.muted) ? 'Muted' : 'Mic on';
      row.append(name, status);
      get('voice-members').appendChild(row);
    }
  }

  function stop() {
    voice?.close();
    voice = undefined;
    render({ connected: false, roomCode: '' });
    get('voice-code').value = '';
    showError('');
  }

  function sync() {
    if (voice && !visible && !active) stop();
    if (!voice && visible && token) {
      voice = connectVoice({
        token, onState: render, onError: showError,
        onEvent(event) {
          if (event.type === 'expired') stop();
        }
      });
    }
  }

  get('voice-create').onclick = () => {
    showError('');
    voice?.create();
  };
  get('voice-join').onsubmit = event => {
    event.preventDefault();
    showError('');
    voice?.join(get('voice-code').value);
  };
  get('voice-mute').onclick = () => voice?.toggleMute();
  get('voice-cancel').onclick = get('voice-leave').onclick = () => {
    showError('');
    voice?.leave();
  };
  window.addEventListener('freedom-session', ({ detail }) => {
    if (token !== detail?.token) stop();
    token = detail?.token;
    sync();
  });
  window.addEventListener('freedom-party', ({ detail }) => {
    visible = detail;
    sync();
  });
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', sync);
  window.dispatchEvent(new CustomEvent('freedom-party-ready'));
}
