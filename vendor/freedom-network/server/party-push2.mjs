// Native Push2 party notifications. The session routes decide who may change
// state; this module only delivers an event to current, context-bearing members.
const PARTY_TOPIC = "psn:sessionManager:sys:v2:ps:";
const ID = /^(?:0|[1-9][0-9]{0,19})$/;
const CONTEXT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicMember(member, onlineId) {
  const out = {
    accountId: String(member.accountId),
    platform: "PROSPERO",
    onlineId,
    joinTimestamp: Number.isSafeInteger(member.joinTimestamp) ? member.joinTimestamp : Date.now(),
  };
  if (typeof member.deviceUniqueId === "string" &&
      Buffer.byteLength(member.deviceUniqueId) <= 128) out.deviceUniqueId = member.deviceUniqueId;
  if (Number.isSafeInteger(member.joinOrder) && member.joinOrder >= 0) {
    out.joinOrder = member.joinOrder;
  }
  for (const field of ["voiceChatActivated", "isOnShareScreen", "customFlag1"]) {
    if (typeof member[field] === "boolean") out[field] = member[field];
  }
  for (const field of ["customData1", "customData2", "customData3", "customData4"]) {
    if (typeof member[field] === "string" && Buffer.byteLength(member[field]) <= 1024) {
      out[field] = member[field];
    }
  }
  return out;
}

export function createPartyPush2({ db, publish, nextSequence, saveSequences }) {
  const lookup = db.prepare("SELECT onlineId FROM users WHERE accountId=?");
  const name = id => lookup.get(String(id))?.onlineId || "";

  function send(session, recipientIds, suffix, data, senderId, noSequence = false) {
    if (!session || typeof session.sessionId !== "string") return 0;
    if (typeof publish !== "function" || typeof nextSequence !== "function") return 0;
    const from = senderId && ID.test(String(senderId)) ? {
      accountId: String(senderId), onlineId: name(senderId), platform: "PROSPERO",
    } : undefined;
    const members = new Map((session.members || []).map(member => [String(member.accountId), member]));
    const pending = [];
    for (const id of new Set(recipientIds.map(String))) {
      if (!ID.test(id) || !members.has(id)) continue;
      const member = members.get(id);
      const contexts = [...new Set((member.pushContexts || [])
        .map(context => context?.contextId)
        .filter(value => typeof value === "string" && CONTEXT_ID.test(value)))];
      if (!noSequence && !contexts.length) continue;
      const event = {
        version: "2.1", method: 3001, dataType: PARTY_TOPIC + suffix,
        // Account IDs exceed Number.MAX_SAFE_INTEGER. JSON.rawJSON preserves
        // the exact decimal integer required by the outer Push2 envelope.
        to: { accountId: JSON.rawJSON(id), onlineId: name(id),
          platform: ["PROSPERO"], isSystemOnly: false, toSystem: false },
        body: { data: { ...data, sessionId: session.sessionId,
          ...(from ? { customProperties: { from } } : {}) } },
        ...(!noSequence ? {
          contexts: contexts.map(contextId => ({ contextId, sequenceNumber: nextSequence(contextId) })),
        } : {}),
      };
      pending.push([id, event]);
    }
    // Persist every assigned sequence before the first recipient sees the event.
    if (pending.length && !noSequence) saveSequences();
    let delivered = 0;
    for (const [id, event] of pending) delivered += publish(id, event);
    return delivered;
  }

  return {
    membersCreated(session, member, recipientIds) {
      const id = String(member.accountId);
      if (!ID.test(id)) return 0;
      return send(session, recipientIds, "members:created",
        { members: [publicMember(member, name(id))] }, id);
    },
    bridgesCreated(session, bridges, recipientIds, senderId) {
      const safe = bridges.map(bridge => ({
        bridgeId: bridge.bridgeId, bridgeToken: bridge.bridgeToken, bridgeEtag: bridge.bridgeEtag,
      }));
      if (safe.some(bridge => typeof bridge.bridgeId !== "string" || Buffer.byteLength(bridge.bridgeId) > 64 ||
          typeof bridge.bridgeToken !== "string" || Buffer.byteLength(bridge.bridgeToken) > 64 ||
          typeof bridge.bridgeEtag !== "string" || Buffer.byteLength(bridge.bridgeEtag) > 32)) return 0;
      return send(session, recipientIds, "bridges:created", { bridges: safe }, senderId);
    },
    customMessageCreated(session, channel, payload, recipientIds, senderId,
      withoutSequenceNumber = false) {
      if (typeof channel !== "string" || !channel || Buffer.byteLength(channel) > 64 ||
          typeof payload !== "string" || Buffer.byteLength(payload) > 0x4000) return 0;
      // The native custom-message callback receives this root `owner` record.
      // Use the authenticated sender, including for guest-to-creator replies,
      // so signaling does not identify every peer as the party creator.
      const sender = session?.members?.find(member =>
        String(member.accountId) === String(senderId));
      if (!sender || !ID.test(String(senderId))) return 0;
      const owner = {
        accountId: String(senderId), platform: "PROSPERO", onlineId: name(senderId),
      };
      return send(session, recipientIds,
        withoutSequenceNumber ? "customMessage:noSeq:created" : "customMessage:created",
        { customMessage: { channel, payload }, owner },
        senderId, withoutSequenceNumber);
    },
  };
}
