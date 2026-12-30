// Each membership gets a fresh peer ID. A late ICE candidate can never
// attach to a different call, even if the same account immediately rejoins.
export function connectVoice({ token, onState, onEvent, onError }) {
  const peers = new Map();
  let socket, reconnectTimer, accountId, stream, pending;
  let roomCode = '', members = [], muted = false;
  let connected = false, closed = false, wasReady = false, retry = 1000;

  function render() {
    onState({
      roomCode, muted, connected, busy: Boolean(pending),
      members: members.map(member => ({
        ...member, me: member.accountId === accountId,
        connected: member.accountId === accountId || peers.get(member.peerId)?.pc.connectionState === 'connected'
      }))
    });
  }

  function send(message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function removePeer(id) {
    const { pc, audio, resume } = peers.get(id);
    peers.delete(id);
    pc.close();
    document.removeEventListener('click', resume);
    audio.pause();
    audio.srcObject = null;
  }

  function resetParty() {
    pending = undefined;
    roomCode = '';
    members = [];
    muted = false;
    for (const id of peers.keys()) removePeer(id);
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
  }

  function leave() {
    if (roomCode || pending?.requested) send({ type: 'leave' });
    resetParty();
    render();
  }

  function addPeer(id, initiator, iceServers) {
    const pc = new RTCPeerConnection({ iceServers });
    const audio = new Audio();
    const active = () => peers.has(id);
    const signal = body => { if (active()) send({ type: 'signal', to: id, ...body }); };
    const resume = () => audio.play().catch(() => {
      if (active()) {
        onError('Click the page to allow voice playback.');
        document.addEventListener('click', resume, { once: true });
      }
    });
    pc.ontrack = ({ track }) => {
      if (!active()) return;
      audio.srcObject = new MediaStream([track]);
      resume();
    };
    pc.onicecandidate = ({ candidate }) => { if (candidate) signal({ candidate }); };
    pc.onconnectionstatechange = () => {
      if (!active()) return;
      render();
      if (pc.connectionState === 'failed') {
        onError('Voice connection failed. Leave and rejoin the party to retry.');
      }
    };
    pc.addTrack(stream.getAudioTracks()[0], stream);

    // One side makes the sole offer. Process each description before any
    // candidates that arrive while the browser is applying that description.
    let queue = Promise.resolve();
    function receive(message) {
      queue = queue.then(async () => {
        if (!active()) return;
        if (message?.candidate) return pc.addIceCandidate(message.candidate);
        if (message) {
          await pc.setRemoteDescription(message.description);
          if (message.description.type === 'answer') return;
        }
        await pc.setLocalDescription();
        signal({ description: pc.localDescription });
      }).catch(() => {
        if (active()) onError('Could not negotiate audio with a party member.');
      });
    }
    peers.set(id, { pc, audio, resume, receive });
    if (initiator) receive();
  }

  function updateParty(message) {
    if (!stream || (!pending?.requested && roomCode !== message.code)) return;
    pending = undefined;
    roomCode = message.code;
    members = message.members;
    const self = members.find(member => member.accountId === accountId);
    for (const id of peers.keys()) {
      if (!members.some(member => member.peerId === id)) removePeer(id);
    }
    for (const { peerId } of members) {
      if (peerId !== self.peerId && !peers.has(peerId)) {
        addPeer(peerId, self.peerId < peerId, message.iceServers);
      }
    }
    render();
  }

  function connect() {
    socket = new WebSocket(new URL('/freedom/events', location.href.replace(/^http/, 'ws')));
    socket.onopen = () => send({ type: 'auth', token });
    socket.onmessage = ({ data }) => {
      if (closed) return;
      const message = JSON.parse(data);
      switch (message.type) {
        case 'ready':
          connected = true;
          accountId = message.accountId;
          retry = 1000;
          render();
          if (wasReady) onEvent({ type: 'reconnected' });
          wasReady = true;
          break;
        case 'party':
          try { updateParty(message); }
          catch {
            leave();
            onError('Could not start the voice connection. Check the network configuration.');
          }
          break;
        case 'signal':
          peers.get(message.from)?.receive(message);
          break;
        case 'left':
          break;
        case 'error':
          if (['create', 'join'].includes(message.request)) {
            resetParty();
            render();
          }
          onError(message.message);
          break;
        default:
          onEvent(message);
      }
    };
    socket.onclose = ({ code }) => {
      if (closed) return;
      const wasInParty = Boolean(roomCode || pending);
      connected = false;
      resetParty();
      render();
      if (code === 4001) return onEvent({ type: 'expired' });
      if (wasInParty) onError('Voice chat disconnected. Rejoin to start the microphone again.');
      reconnectTimer = setTimeout(connect, retry);
      retry = Math.min(30_000, retry * 2);
    };
  }

  async function enter(type, code) {
    if (!connected || pending || roomCode || closed) return;
    if (type === 'join' && !/^[a-f0-9]{12}$/i.test(code)) return onError('Enter the 12-character party code.');
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      return onError('Voice chat needs a supported browser on HTTPS or localhost.');
    }
    const request = {};
    pending = request;
    render();
    let media;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      if (pending !== request) return;
      pending = undefined;
      render();
      return onError('Could not access your microphone. Check the device and microphone permission.');
    }
    if (pending !== request) return media.getTracks().forEach(track => track.stop());
    stream = media;
    stream.getAudioTracks()[0].onended = () => {
      if (stream === media) {
        leave();
        onError('Your microphone disconnected. Rejoin with an available microphone.');
      }
    };
    request.requested = true;
    send({ type, code });
  }

  connect();
  return {
    create: () => enter('create'),
    join: code => enter('join', code.trim()),
    leave,
    toggleMute() {
      if (!roomCode || !stream) return;
      muted = !muted;
      stream.getAudioTracks().forEach(track => { track.enabled = !muted; });
      send({ type: 'mute', muted });
      render();
    },
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      connected = false;
      resetParty();
      socket.close();
    }
  };
}
