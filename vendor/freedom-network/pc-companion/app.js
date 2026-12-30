import { connectVoice } from './voice.js';

const $ = selector => document.querySelector(selector);
const all = selector => document.querySelectorAll(selector);
const icons = {
  cloud: 'M6 19a5 5 0 0 1-.6-10A7 7 0 0 1 19 10a4.5 4.5 0 0 1-.5 9Z',
  friends: 'M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12.5 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 3a4 4 0 0 1 0 8m2 4a4 4 0 0 1 4 4v2',
  headphones: 'M3 14v-2a9 9 0 0 1 18 0v2M3 13h4v8H5a2 2 0 0 1-2-2zm18 0h-4v8h2a2 2 0 0 0 2-2z',
  settings: 'M10 2h4l.5 2.8 2.1 1.1 2.7-.9 2.2 3.7-2.1 2v2.6l2.1 2-2.2 3.7-2.7-.9-2.1 1.1L14 22h-4l-.5-2.8-2.1-1.1-2.7.9-2.2-3.7 2.1-2v-2.6l-2.1-2L4.7 5l2.7.9 2.1-1.1ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  logout: 'M10 3H4v18h6m0-9h11m-5-5 5 5-5 5',
  upload: 'M12 16V3m-5 5 5-5 5 5M3 15v5h18v-5',
  download: 'M12 3v13m-5-5 5 5 5-5M3 15v5h18v-5',
  drive: 'M2 14h20v6H2Zm0 0L6 4h12l4 10M6 17h.5m3 0h.5',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  refresh: 'M21 4v6h-6M3 20v-6h6m12-4A9 9 0 0 0 4 8m-1 6a9 9 0 0 0 17 2',
  add: 'M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M12.5 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 10h6m-3-3v6',
  plus: 'M12 5v14M5 12h14',
  arrow: 'M3 12h18l-7-7m7 7-7 7',
  copy: 'M8 8h13v13H8ZM3 16V3h13',
  end: 'M2 14q10-10 20 0v4l-5 1-1-4q-4-2-8 0l-1 4-5-1Z',
  mic: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0Zm-4 5a7 7 0 1 0 14 0m-7 7v4m-3 0h6',
  muted: 'M3 3l18 18M9 9v2a3 3 0 0 0 4 3m2-4V6a3 3 0 0 0-5-2m-5 7a7 7 0 0 0 11 6m3-6v2m-7 5v4',
  close: 'M5 5l14 14M19 5 5 19',
  file: 'M5 3h10l4 4v14H5ZM14 3v5h5M9 13h6m-6 4h4',
  trash: 'M3 6h18M6 6l1 15h10l1-15m-9 0V3h6v3m-5 4v7m4-7v7'
};
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', icons[name]);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('fill', 'none');
  svg.append(path);
  return svg;
}

function el(tag, className, ...children) {
  const item = document.createElement(tag);
  item.className = className;
  item.append(...children);
  return item;
}

function empty(symbol, title, note) {
  return el('div', 'empty', el('span', 'tile', icon(symbol)), el('h2', '', title), el('p', '', note));
}

for (const node of all('[data-icon]')) node.prepend(icon(node.dataset.icon));
for (const button of all('[data-close]')) button.onclick = () => button.closest('dialog').close();

let token = sessionStorage.getItem('freedom-token');
let me, voice, library, people, noticeTimer;
let registering = false;
let requests = false;
const auth = $('#credentials');

function notice(text) {
  clearTimeout(noticeTimer);
  $('#notice').hidden = false;
  $('#notice').textContent = text;
  noticeTimer = setTimeout(() => { $('#notice').hidden = true; }, 4000);
}

function confirmAction(title, message, action) {
  const dialog = $('#confirm');
  $('#confirm-label').textContent = title;
  $('#confirm-text').textContent = message;
  $('#confirm-action').textContent = action;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => resolve(dialog.returnValue === 'confirm');
  });
}

async function api(path, method = 'GET', body, headers = {}, download = false) {
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body instanceof File) headers['Content-Type'] = 'application/octet-stream';
  else if (body) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch('/freedom/api' + path, { method, headers, body, cache: 'no-store' });
  if (!response.ok) {
    if (response.status === 401 && token) endSession();
    const error = await response.json().catch(() => ({}));
    throw new Error(error.error || 'Request failed (' + response.status + '). Please try again.');
  }
  return download ? response.blob() : response.json();
}

function endSession() {
  voice?.close();
  sessionStorage.removeItem('freedom-token');
  location.reload();
}

function submit(form, handler) {
  form.onsubmit = async event => {
    event.preventDefault();
    const submitter = form.querySelector('button:not([type="button"])');
    if (submitter.disabled) return;
    const error = form.querySelector('.error');
    error.textContent = '';
    const data = Object.fromEntries(new FormData(form));
    const inputs = form.querySelectorAll('input,button,select,textarea');
    const dialog = form.closest('dialog');
    if (dialog) dialog.oncancel = event => event.preventDefault();
    inputs.forEach(input => { input.disabled = true; });
    const previous = [...submitter.childNodes];
    submitter.replaceChildren('Working…');
    try {
      await handler(data);
    } catch (e) {
      error.textContent = e.message;
    } finally {
      inputs.forEach(input => { input.disabled = false; });
      submitter.replaceChildren(...previous);
      if (dialog) dialog.oncancel = null;
    }
  };
}

function action(label, className, symbol, handler) {
  const button = el('button', className);
  if (symbol) button.append(icon(symbol));
  if (className.includes('icon')) {
    button.title = label;
    button.setAttribute('aria-label', label);
  } else button.append(label);
  button.onclick = async () => {
    button.disabled = true;
    try { await handler(); }
    catch (error) { notice(error.message); }
    finally { button.disabled = false; }
  };
  return button;
}

async function checkInvite() {
  if (!registering) return;
  try {
    const response = await fetch('/freedom/health', { cache: 'no-store' });
    const { inviteRequired } = await response.json();
    if (registering) {
      $('#invite-field').hidden = !inviteRequired;
      auth.elements.inviteCode.required = !!inviteRequired;
    }
  } catch {
    auth.querySelector('.error').textContent = 'Could not reach Freedom. Check your connection and try again.';
  }
}

$('#auth-mode').onclick = () => {
  registering = !registering;
  auth.querySelector('.error').textContent = '';
  $('#auth-heading').textContent = registering ? 'Create an account' : 'Welcome back';
  $('#auth-text').textContent = registering ? 'Choose a Freedom ID your friends will recognize.' : 'Sign in with your Freedom account.';
  $('#switch-copy').textContent = registering ? 'Already have an account?' : 'New to Freedom?';
  $('#auth-mode').textContent = registering ? 'Sign in' : 'Create an account';
  $('#authenticate').textContent = registering ? 'Create account' : 'Sign in';
  $('#online-id').maxLength = registering ? 16 : 24;
  $('#online-id').pattern = registering ? '[A-Za-z0-9_\\-]{3,16}' : '[A-Za-z0-9_\\-]{3,24}';
  $('#online-id').title = registering ? 'Use 3 to 16 letters, numbers, underscores or hyphens.' : 'Use 3 to 24 letters, numbers, underscores or hyphens.';
  $('#password').autocomplete = registering ? 'new-password' : 'current-password';
  $('#pass-note').hidden = !registering;
  $('#invite-field').hidden = true;
  auth.elements.inviteCode.required = false;
  $('#online-id').focus();
  checkInvite();
};

submit(auth, async ({ onlineId, password, inviteCode }) => {
  const body = { onlineId, password };
  if (registering && inviteCode) body.inviteCode = inviteCode;
  try {
    const session = await api(registering ? '/register' : '/login', 'POST', body);
    token = session.token;
    sessionStorage.setItem('freedom-token', token);
    auth.reset();
    openApp(session.user);
  } catch (error) {
    checkInvite();
    throw error;
  }
});

$('#sign-out').onclick = async () => {
  $('#sign-out').disabled = true;
  voice?.close();
  try {
    await api('/logout', 'POST');
  } catch {
    sessionStorage.setItem('freedom-signout', 'Signed out on this device. The server could not confirm session revocation.');
  }
  endSession();
};

function openApp(user) {
  $('#auth').hidden = true;
  $('#app').hidden = false;
  renderMe(user);
  voice = connectVoice({
    token, onState: renderVoice, onEvent: handleEvent,
    onError: message => { $('#voice-error').textContent = message; }
  });
  refresh('saves');
  refresh('friends');
  if (location.hash === '#party') $('[data-page="party"]').click();
}

function handleEvent({ type }) {
  if (type === 'expired') return endSession();
  if (['friends', 'presence', 'reconnected'].includes(type)) refresh('friends');
  if (['presence', 'reconnected'].includes(type)) refresh('me');
  if (['saves', 'reconnected'].includes(type)) refresh('saves');
}

// Discard late responses if a newer snapshot was requested.
const latest = { saves: 0, friends: 0, me: 0 };
const errors = new Map();
async function refresh(section) {
  const sequence = ++latest[section];
  try {
    const snapshot = await api('/' + section);
    if (sequence !== latest[section]) return;
    if (section === 'saves') {
      library = snapshot;
      renderFiles();
    } else if (section === 'friends') {
      people = snapshot;
      renderFriends();
    } else renderMe(snapshot.user);
    errors.delete(section);
  } catch (error) {
    if (sequence === latest[section]) errors.set(section, error.message);
  }
  $('#sync-error').textContent = [...errors.values()].join(' ');
}

for (const item of all('nav button')) {
  item.onclick = () => {
    for (const other of all('nav button')) {
      if (other === item) other.setAttribute('aria-current', 'page');
      else other.removeAttribute('aria-current');
      $('#' + other.dataset.page).hidden = other !== item;
    }
    const page = item.dataset.page;
    history.replaceState(null, '', location.pathname + (page === 'party' ? '#party' : ''));
    if (page !== 'party') refresh(page);
  };
}

function statusText(user) {
  const status = { online: 'Online', away: 'Away', offline: 'Offline' }[user.onlineStatus];
  const title = user.playingTitleName || user.playingTitleId;
  return title && user.onlineStatus !== 'offline' ? status + ' · ' + title : status;
}

const initials = name => name.slice(0, 2).toUpperCase();
function renderMe(user) {
  me = user;
  $('#avatar').textContent = initials(user.onlineId);
  $('#my-id').textContent = user.onlineId;
  const game = user.onlineStatus !== 'offline' && (user.playingTitleName || user.playingTitleId);
  $('#my-status').textContent = game || statusText(user);
  $('#my-status').title = statusText(user);
  $('#status-dot').className = 'dot ' + user.onlineStatus;
  $('#profile-button').setAttribute('aria-label', 'Edit ' + user.onlineId + ' profile and presence');
}

const profile = $('#profile form');
$('#profile-button').onclick = () => {
  $('#profile-label').textContent = me.onlineId;
  for (const name of ['aboutMe', 'onlineStatus', 'playingTitleId', 'playingTitleName']) {
    profile.elements[name].value = me[name] || '';
  }
  profile.querySelector('.error').textContent = '';
  $('#profile').showModal();
};
$('#stop-playing').onclick = () => {
  profile.elements.playingTitleId.value = '';
  profile.elements.playingTitleName.value = '';
};
submit(profile, async ({aboutMe, onlineStatus, playingTitleId, playingTitleName}) => {
  if (!playingTitleId && playingTitleName) throw new Error('Enter a title ID to show your game.');
  if (aboutMe !== me.aboutMe) await api('/me', 'PATCH', { aboutMe });
  const { user } = await api('/presence', 'PUT', {
    onlineStatus, playingTitleId: playingTitleId.toUpperCase(), playingTitleName, platform: 'PC'
  });
  renderMe(user);
  $('#profile').close();
  notice('Profile updated.');
});

const upload = $('#upload form');
const savePath = save => '/saves/' + save.titleId + '/' + encodeURIComponent(save.fileName);
const ifMatch = save => ({ 'If-Match': '"' + save.sha256 + '"' });
const fileDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
function bytes(size) {
  const unit = Math.min(3, Math.floor(Math.log(Math.max(size, 1)) / Math.log(1024)));
  return Number((size / (1024 ** unit)).toFixed(1)) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][unit];
}

async function downloadSave(save) {
  const file = await api(savePath(save), 'GET', null, ifMatch(save), true);
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const hex = [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join('');
  if (hex !== save.sha256) throw new Error('File verification failed. Refresh your saves and try again.');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = save.fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

async function deleteSave(save) {
  if (!await confirmAction('Delete cloud save?', 'This permanently removes “' + save.fileName + '” from ' + save.titleId + '.', 'Delete save')) return;
  await api(savePath(save), 'DELETE', null, ifMatch(save));
  notice('Cloud save deleted.');
  refresh('saves');
}

function fileRow(save) {
  const date = new Date(save.updatedAt);
  const time = el('time', '', fileDate.format(date));
  time.dateTime = save.updatedAt;
  time.title = date.toLocaleString();
  return el('div', 'row',
    el('span', 'tile', icon('file')),
    el('div', 'grow', el('b', '', save.fileName), el('small', '', save.titleId)),
    el('div', 'metadata', time, el('small', '', bytes(save.size))),
    el('div', 'actions',
      action('Download', '', 'download', () => downloadSave(save)),
      action('Delete ' + save.fileName, 'icon remove', 'trash', () => deleteSave(save))));
}

function renderFiles() {
  if (!library) return;
  const { saves, maxBytes, quotaBytes } = library;
  const used = saves.reduce((sum, save) => sum + save.size, 0);
  $('#save-total').textContent = saves.length + (saves.length === 1 ? ' save' : ' saves');
  $('#storage-label').textContent = bytes(used) + ' of ' + bytes(quotaBytes) + ' used';
  $('#storage').max = quotaBytes;
  $('#storage').value = used;
  $('#upload-button').disabled = false;
  $('#file-limit').textContent = 'Maximum file size is ' + bytes(maxBytes) + '.';
  $('#known-titles').replaceChildren(...[...new Set(saves.map(s => s.titleId))].sort().map(id => new Option(id, id)));
  if ($('#upload').open) checkReplacement();
  const search = $('#search').value.trim().toLowerCase();
  const filtered = saves.filter(save => (save.titleId + ' ' + save.fileName).toLowerCase().includes(search));
  const sort = {
    recent: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
    size: (a, b) => b.size - a.size,
    title: (a, b) => a.titleId.localeCompare(b.titleId),
    file: (a, b) => a.fileName.localeCompare(b.fileName)
  }[$('#sort').value];
  const list = $('#files');
  if (!saves.length) list.replaceChildren(empty('cloud', 'No saves yet', 'Upload a save file from your PC to access it here on any device.'));
  else if (!filtered.length) list.replaceChildren(empty('search', 'No matching saves', 'Try another file name or title ID.'));
  else list.replaceChildren(...filtered.sort(sort).map(fileRow));
}

$('#search').oninput = $('#sort').onchange = renderFiles;
$('#refresh').onclick = async () => {
  $('#refresh').disabled = true;
  await refresh('saves');
  $('#refresh').disabled = false;
};

let replacement;
function checkReplacement() {
  const titleId = upload.elements.titleId.value.toUpperCase();
  const name = upload.elements.save.files[0]?.name.normalize('NFC');
  const file = library.saves.find(s => s.titleId === titleId && s.fileName === name);
  if (file?.sha256 !== replacement?.sha256) upload.elements.replace.checked = false;
  replacement = file;
  $('#replace').hidden = !file;
  upload.elements.replace.required = !!file;
}

$('#upload-button').onclick = () => {
  upload.reset();
  upload.querySelector('.error').textContent = '';
  upload.elements.titleId.value = me.playingTitleId || '';
  checkReplacement();
  $('#upload').showModal();
};
upload.elements.titleId.oninput = upload.elements.save.onchange = () => {
  upload.elements.replace.checked = false;
  checkReplacement();
};
submit(upload, async ({ titleId, save, replace }) => {
  if (!save.size || save.size > library.maxBytes) throw new Error('Choose a non-empty file up to ' + bytes(library.maxBytes) + '.');
  if (replacement && !replace) throw new Error('Confirm that you want to replace this file.');
  const path = savePath({titleId: titleId.toUpperCase(), fileName: save.name.normalize('NFC')});
  try {
    await api(path, 'PUT', save, replacement ? ifMatch(replacement) : { 'If-None-Match': '*' });
    $('#upload').close();
    $('#search').value = '';
    notice('Save uploaded.');
  } finally {
    refresh('saves');
  }
});

function showRequests(active) {
  requests = active;
  $('#friend-tab').setAttribute('aria-pressed', String(!active));
  $('#request-tab').setAttribute('aria-pressed', String(active));
  renderFriends();
}
$('#friend-tab').onclick = () => showRequests(false);
$('#request-tab').onclick = () => showRequests(true);

submit($('#add-friend'), async ({ onlineId }) => {
  await api('/friends', 'POST', { onlineId });
  $('#add-friend').reset();
  await refresh('friends');
  showRequests(true);
  notice('Friend request sent.');
});

function friendRow(user, type) {
  const details = el('div', 'grow', el('b', '', user.onlineId));
  const controls = el('div', 'actions');
  const path = '/friends/' + user.accountId;
  if (type === 'friends') {
    details.append(el('small', '', el('span', 'dot ' + user.onlineStatus), statusText(user)));
    if (user.aboutMe) details.append(el('p', '', user.aboutMe));
  } else if (type === 'incoming') {
    controls.append(action('Accept', 'primary', null, async () => {
      await api(path + '/accept', 'POST');
      await refresh('friends');
      notice(user.onlineId + ' added to friends.');
    }));
  }
  const label = { friends: 'Remove', incoming: 'Decline', outgoing: 'Cancel request' }[type];
  controls.append(action(label, '', null, async () => {
    if (type === 'friends' && !await confirmAction('Remove friend?', 'Remove ' + user.onlineId + ' from your friends?', 'Remove')) return;
    await api(path, 'DELETE');
    refresh('friends');
  }));
  return el('div', 'row', el('span', 'avatar', initials(user.onlineId)), details, controls);
}

function renderFriends() {
  if (!people) return;
  const { incoming, outgoing, friends } = people;
  $('#friend-count').textContent = incoming.length;
  $('#friend-count').hidden = !incoming.length;
  $('#friend-tab').textContent = 'Friends (' + friends.length + ')';
  $('#request-tab').textContent = 'Requests (' + (incoming.length + outgoing.length) + ')';
  const list = $('#people');
  list.replaceChildren();
  const card = type => el('div', 'card', ...people[type].map(user => friendRow(user, type)));
  if (!requests) {
    if (friends.length) list.append(card('friends'));
    else list.append(el('div', 'card', empty('friends', 'No friends yet', 'Send a request using a friend’s Freedom ID.')));
  } else {
    if (incoming.length) list.append(el('h3', '', 'Received'), card('incoming'));
    if (outgoing.length) list.append(el('h3', '', 'Sent'), card('outgoing'));
    if (!incoming.length && !outgoing.length) list.append(el('div', 'card', empty('friends', 'No pending requests', 'Incoming and sent requests will appear here.')));
  }
}

const join = $('#join-party');
function renderVoice({ connected, roomCode, members, muted, busy }) {
  $('#connection').hidden = connected;
  $('#create-party').disabled = join.querySelector('button').disabled = !connected || busy || !!roomCode;
  $('#party-home').hidden = !!roomCode || busy;
  $('#party-pending').hidden = !busy;
  $('#party-active').hidden = $('#in-call').hidden = !roomCode;
  $('#in-call').replaceChildren(icon(muted ? 'muted' : 'mic'));
  $('#in-call').title = muted ? 'Microphone muted' : 'Microphone on';
  $('#mic-note').hidden = !!roomCode || busy;
  $('#room-code').textContent = roomCode;
  $('#mute').replaceChildren(icon(muted ? 'mic' : 'muted'), muted ? 'Unmute' : 'Mute');
  $('#party-count').textContent = 'In the party (' + members.length + '/6)';
  $('#members').replaceChildren(...members.map(member => {
    const isMuted = member.me ? muted : member.muted;
    return el('div', 'row',
      el('span', 'avatar', initials(member.onlineId)),
      el('div', 'grow', el('b', '', member.onlineId + (member.me ? ' (you)' : '')),
        el('small', '', member.connected ? (isMuted ? 'Muted' : 'Mic on') : 'Connecting…')),
      icon(isMuted ? 'muted' : 'mic'));
  }));
  if (roomCode) join.reset();
}

$('#create-party').onclick = () => {
  $('#voice-error').textContent = '';
  voice.create();
};
join.onsubmit = event => {
  event.preventDefault();
  $('#voice-error').textContent = '';
  voice.join(join.elements.code.value);
};
$('#mute').onclick = () => voice.toggleMute();
$('#cancel-party').onclick = $('#leave').onclick = () => {
  $('#voice-error').textContent = '';
  voice.leave();
};
$('#copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('#room-code').textContent);
    notice('Room code copied.');
  } catch {
    notice('Select the room code and copy it manually.');
  }
};

async function start() {
  if (token) {
    try {
      const { user } = await api('/me');
      openApp(user);
      return;
    } catch (error) {
      token = null;
      auth.querySelector('.error').textContent = error.message;
    }
  }
  $('#loading').hidden = true;
  auth.hidden = false;
  const signoutMessage = sessionStorage.getItem('freedom-signout');
  if (signoutMessage) {
    auth.querySelector('.error').textContent = signoutMessage;
    sessionStorage.removeItem('freedom-signout');
  }
}
start();
