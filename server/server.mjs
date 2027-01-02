// myPSN2 server — built from scratch for the MangoScango fork (../).
//
// Zero dependencies: node:http + node:sqlite (Node >= 22.5). It speaks
// exactly what the fork's "myPSN2 link" panel (assets/index.html) expects:
//   GET  /freedom/health                      panel health check
//   GET|POST /mypsn2/discover                 LAN discovery token
//   POST /mypsn2/register {onlineId}          issue/return an Account ID
//   GET  /mypsn2/activator/account?onlineId=  the issued Account ID
//   GET  /mypsn2/activator/avatar?onlineId=   profile avatar (404 until set)
//   POST /mypsn2/presence {onlineId,status}   online status reported by UI
//   GET  /mypsn2/presence?onlineId=           read it back
//   POST /mypsn2/rooms {onlineId,name}        create a room (persisted in SQLite)
//   GET  /mypsn2/rooms                        list rooms + members
//   POST /mypsn2/rooms/join|leave {onlineId,roomId}
//
// Users persist in SQLite (MYPSN2_DB or ./data/mypsn2.db); rooms are
// persisted too (voice/chat joins later). GET / serves the rooms
// site page: register, create a room, find/join rooms from the browser. All responses carry
// CORS * because the caller is the fork's browser UI on another origin.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const STATUSES = new Set(["online", "offline", "away", "invisible"]);
const ONLINE_ID_RE = /^[A-Za-z0-9_.\-]{1,32}$/;

const SITE_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>myPSN2 — rooms</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}
body{margin:0;font:15px/1.5 system-ui,sans-serif;background:radial-gradient(1000px 500px at 20% -10%,#16283e,#0e1116 45%) fixed,#0e1116;color:#e6edf3}
main{max-width:760px;margin:0 auto;padding:24px 18px}
h1{font-size:20px;margin:0 0 4px}.sub{color:#7d8794;font-size:13px;margin-bottom:18px}
.card{background:#11161d;border:1px solid #232a33;border-radius:12px;padding:16px;margin-bottom:14px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
input{background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:9px 10px;font-size:14px}
input:focus{outline:none;border-color:#1f6feb;box-shadow:0 0 0 3px #1f6feb33}
button{background:#238636;color:#fff;border:0;padding:9px 16px;border-radius:6px;cursor:pointer;font-size:14px;transition:filter .15s}
button:hover{filter:brightness(1.15)}button.alt{background:#1f6feb}button.warn{background:#9e3b2e}button.ghost{background:#21262d;color:#adbac7}
.room{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:10px 12px;margin-top:8px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:space-between}
.msg{color:#8b949e;font-size:13px;margin-top:10px;min-height:18px}
.hint{color:#7d8794;font-size:12px}
.pill{display:inline-block;padding:2px 10px;border-radius:10px;font-size:11px;background:#17351f;color:#56d364}
.dmbub{max-width:80%;padding:6px 10px;border-radius:10px;margin:4px 0;font-size:14px}.dmbub.me{margin-left:auto;background:#1f6feb33;border:1px solid #1f6feb55;text-align:right}.dmbub.them{background:#0d1117;border:1px solid #21262d}.friendrow{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:10px 12px;margin-top:8px;display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:space-between}
</style></head><body><main>
<h1>myPSN2 rooms</h1><div class="sub">Create a room or find one people already made — then join from here or from the PS5 panel.</div>
<div class="card">
<div class="row"><input id="online" placeholder="Your online ID" style="width:200px"><button id="reg" class="alt">Register</button></div>
<div class="row" style="margin-top:10px"><input id="roomname" placeholder="New room name" style="width:200px"><button id="create">Create room</button><button id="refresh" class="ghost">Refresh rooms</button></div>
<div class="msg" id="msg"></div>
</div>
<div class="card"><b>Find a room</b><div class="hint">Every room on this server:</div><div id="rooms"><p class="hint">Loading…</p></div></div>
<div class="card"><b>Friends</b><div class="row" style="margin-top:8px"><input id="friend" placeholder="Friend online ID" style="width:200px"><button id="addfriend" class="alt">Send friend request</button><button id="refreshfriends" class="ghost">Refresh friends</button></div><div id="friends"><p class="hint">Not loaded.</p></div></div>
<div class="card" id="dmcard" hidden><b id="dmtitle">Messages</b><div id="dmthread"></div><div class="row" style="margin-top:8px"><input id="dminput" placeholder="Type a message…" style="width:260px" maxlength="500"><button id="dmsend">Send</button><button id="dmclose" class="ghost">Close</button></div></div>
<div class="card" id="voicecard" hidden><b>Voice</b><div class="hint">Walkie-talkie voice clips for your current room: hold the button, talk, release to send.</div><div class="row" style="margin-top:8px"><button id="ptt">Hold to talk</button><button id="voicemute" class="ghost">Mute playback</button><span class="hint" id="voicestatus"></span></div></div>
<script>
var $=function(s){return document.querySelector(s)};
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function onlineId(){return ($('#online').value||'').trim()}
function looksHex(s){return /^0x[0-9a-f]+$/i.test(s||'')}
function msg(t){$('#msg').textContent=t}
try{var saved=localStorage.getItem('mypsn2.onlineId'); if(saved) $('#online').value=saved;}catch(e){}
async function api(path,body){
  var opts=body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{};
  var r=await fetch(path,opts); var j=await r.json().catch(function(){return null});
  if(!r.ok||!j||!j.ok) throw new Error((j&&j.error)||('HTTP '+r.status));
  return j;
}
async function loadRooms(){
  var el=$('#rooms');
  try{
    var j=await api('/mypsn2/rooms'); var on=onlineId();
    if(!j.rooms.length){el.innerHTML='<p class="hint">No rooms yet — create the first one.</p>';return;}
    el.innerHTML=j.rooms.map(function(rm){
      var member=on&&rm.members.indexOf(on)>=0;
      var btn=member?'<button class="warn" data-leave="'+rm.id+'">Leave</button>':'<button data-join="'+rm.id+'">Join</button>';
      return '<div class="room"><span><b>'+esc(rm.name)+'</b> <span class="pill">'+rm.members.length+' online</span><br><span class="hint">members: '+rm.members.map(esc).join(', ')+'</span></span>'+btn+'</div>';
    }).join('');
    el.querySelectorAll('[data-join]').forEach(function(b){b.onclick=function(){joinRoom(b.getAttribute('data-join'))}});
    el.querySelectorAll('[data-leave]').forEach(function(b){b.onclick=function(){leaveRoom(b.getAttribute('data-leave'))}});
  }catch(e){el.innerHTML='<p class="hint">rooms failed: '+esc(e.message)+'</p>';}
}
async function joinRoom(id){var on=onlineId(); if(!on){msg('type your online ID first');return;} try{await api('/mypsn2/rooms/join',{onlineId:on,roomId:id}); msg('joined'); myRoomId=id; voiceSince=0; $('#voicecard').hidden=false; await loadRooms();}catch(e){msg('join failed: '+e.message)}}
async function leaveRoom(id){var on=onlineId(); if(!on){msg('type your online ID first');return;} try{await api('/mypsn2/rooms/leave',{onlineId:on,roomId:id}); msg('left'); if(myRoomId===id){myRoomId=null; voiceQueue=[]; $('#voicecard').hidden=true;} await loadRooms();}catch(e){msg('leave failed: '+e.message)}}
$('#reg').onclick=async function(){var on=onlineId(); if(!on){msg('type an online ID first');return;} if(looksHex(on)){msg('that is an Account ID — type a nickname as your online ID');return;} try{var j=await api('/mypsn2/register',{onlineId:on}); try{localStorage.setItem('mypsn2.onlineId',on)}catch(e){} msg('registered '+j.onlineId+' — Account ID '+j.accountIdHex); await loadRooms();}catch(e){msg('register failed: '+e.message)}};
$('#create').onclick=async function(){var on=onlineId(); var nm=($('#roomname').value||'').trim(); if(!on){msg('type your online ID first');return;} if(looksHex(on)){msg('that is an Account ID — type a nickname as your online ID');return;} if(!nm){msg('type a room name');return;} try{var j=await api('/mypsn2/rooms',{onlineId:on,name:nm}); msg('room created: '+j.room.name); myRoomId=j.room.id; voiceSince=0; $('#voicecard').hidden=false; await loadRooms();}catch(e){msg('create failed: '+e.message)}};
$('#refresh').onclick=loadRooms;
loadRooms();
var dmWith=null;
async function loadFriends(){
  var el=$('#friends'); var on=onlineId();
  if(!on){el.innerHTML='<p class="hint">Type your online ID above first.</p>';return;}
  try{
    var j=await api('/mypsn2/friends?onlineId='+encodeURIComponent(on));
    if(!j.friends.length){el.innerHTML='<p class="hint">Friends: none yet — send a request above.</p>';return;}
    el.innerHTML=j.friends.map(function(f){
      var btns='';
      if(f.state==='pending'&&f.direction==='incoming') btns='<button data-accept="'+esc(f.onlineId)+'">Accept</button> <button class="warn" data-remove="'+esc(f.onlineId)+'">Decline</button>';
      else if(f.state==='pending') btns='<span class="hint">request sent</span> <button class="ghost" data-remove="'+esc(f.onlineId)+'">Cancel</button>';
      else btns='<button class="ghost" data-dm="'+esc(f.onlineId)+'">Message</button> <button class="warn" data-remove="'+esc(f.onlineId)+'">Remove</button>';
      var info=f.state==='pending'?(f.direction==='incoming'?'wants to be friends':'pending'):f.presence;
      return '<div class="friendrow"><span><b>'+esc(f.onlineId)+'</b> <span class="hint">'+esc(info)+(f.roomId?' · in a room':'')+'</span></span><span>'+btns+'</span></div>';
    }).join('');
    el.querySelectorAll('[data-accept]').forEach(function(b){b.onclick=function(){friendAccept(b.getAttribute('data-accept'))}});
    el.querySelectorAll('[data-remove]').forEach(function(b){b.onclick=function(){friendRemove(b.getAttribute('data-remove'))}});
    el.querySelectorAll('[data-dm]').forEach(function(b){b.onclick=function(){dmOpen(b.getAttribute('data-dm'))}});
  }catch(e){el.innerHTML='<p class="hint">friends failed: '+esc(e.message)+'</p>';}
}
async function friendAccept(from){var on=onlineId(); try{await api('/mypsn2/friends/accept',{onlineId:on,from:from}); await loadFriends();}catch(e){msg('accept failed: '+e.message)}}
async function friendRemove(other){var on=onlineId(); try{await api('/mypsn2/friends/remove',{onlineId:on,other:other}); if(dmWith===other) dmClose(); await loadFriends();}catch(e){msg('remove failed: '+e.message)}}
async function dmOpen(other){
  var on=onlineId(); if(!on){msg('type your online ID first');return;}
  dmWith=other; $('#dmcard').hidden=false; $('#dmtitle').textContent='Messages with '+other;
  await dmRefresh();
}
function dmClose(){dmWith=null; $('#dmcard').hidden=true;}
async function dmRefresh(){
  if(!dmWith) return;
  var on=onlineId(); var el=$('#dmthread');
  try{
    var j=await api('/mypsn2/messages?onlineId='+encodeURIComponent(on)+'&with='+encodeURIComponent(dmWith));
    el.innerHTML=j.messages.length?j.messages.map(function(m){
      if(m.kind==='invite') return '<div class="dmbub them">Party invite from <b>'+esc(m.from)+'</b> <button data-joinroom="'+m.roomId+'">Join party</button></div>';
      var mine=m.from===on;
      return '<div class="dmbub '+(mine?'me':'them')+'">'+esc(m.body)+'</div>';
    }).join(''):'<p class="hint">No messages yet — say hi.</p>';
    el.querySelectorAll('[data-joinroom]').forEach(function(b){b.onclick=function(){joinRoom(b.getAttribute('data-joinroom'))}});
  }catch(e){el.innerHTML='<p class="hint">messages failed: '+esc(e.message)+'</p>';}
}
$('#addfriend').onclick=async function(){var on=onlineId(); var to=($('#friend').value||'').trim(); if(!on){msg('type your online ID first');return;} if(looksHex(on)){msg('that is an Account ID — type a nickname as your online ID');return;} if(!to){msg('type a friend online ID');return;} try{await api('/mypsn2/friends/request',{onlineId:on,to:to}); msg('friend request sent to '+to); await loadFriends();}catch(e){msg('friend request failed: '+e.message)}};
$('#refreshfriends').onclick=loadFriends;
$('#dmsend').onclick=async function(){var on=onlineId(); var inp=$('#dminput'); var text=(inp.value||'').trim(); if(!on||!dmWith||!text) return; try{await api('/mypsn2/messages',{onlineId:on,to:dmWith,body:text}); inp.value=''; await dmRefresh();}catch(e){msg('send failed: '+e.message)}};
$('#dmclose').onclick=dmClose;
$('#dminput').addEventListener('keydown',function(e){if(e.key==='Enter') $('#dmsend').click();});
setInterval(function(){loadFriends(); if(dmWith) dmRefresh();},15000);
loadFriends();
var myRoomId=null, voiceSince=0, voiceMuted=false, voiceQueue=[], voicePlaying=false, rec=null, recChunks=[];
async function voicePoll(){
  var on=onlineId(); if(!myRoomId||!on||voiceMuted) return;
  try{
    var j=await api('/mypsn2/voice?onlineId='+encodeURIComponent(on)+'&roomId='+encodeURIComponent(myRoomId)+'&since='+voiceSince);
    voiceSince=j.latest;
    j.clips.forEach(function(c){voiceQueue.push(c)});
    voicePlayNext();
  }catch(e){}
}
function voicePlayNext(){
  if(voicePlaying||voiceMuted||!voiceQueue.length) return;
  var c=voiceQueue.shift(); voicePlaying=true;
  var a=new Audio('data:'+(c.mime||'audio/webm')+';base64,'+c.audio);
  a.onended=function(){voicePlaying=false; voicePlayNext();};
  a.onerror=a.onended;
  a.play().catch(function(){voicePlaying=false;});
}
async function pttStart(e){
  if(e&&e.preventDefault) e.preventDefault();
  var st=$('#voicestatus');
  try{
    if(!rec){
      var stream=await navigator.mediaDevices.getUserMedia({audio:true});
      rec=new MediaRecorder(stream);
      rec.ondataavailable=function(ev){if(ev.data&&ev.data.size) recChunks.push(ev.data);};
      rec.onstop=async function(){
        var mime=rec.mimeType||'audio/webm';
        var blob=new Blob(recChunks,{type:mime}); recChunks=[];
        var on=onlineId(); if(!myRoomId||!on) return;
        if(st) st.textContent='sending…';
        try{
          var buf=new Uint8Array(await blob.arrayBuffer());
          var bin=''; for(var i=0;i<buf.length;i+=0x8000){ bin+=String.fromCharCode.apply(null,buf.subarray(i,i+0x8000)); }
          var r=await fetch('/mypsn2/voice',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({onlineId:on,roomId:myRoomId,audio:btoa(bin),mime:mime})});
          var j=await r.json().catch(function(){return null});
          if(st) st.textContent=(r.ok&&j&&j.ok)?'sent':'send failed';
        }catch(err){ if(st) st.textContent='send failed'; }
      };
    }
    recChunks=[]; rec.start();
    if(st) st.textContent='recording… release to send';
  }catch(err){ if(st) st.textContent='mic blocked: '+err.message; }
}
function pttStop(){ if(rec&&rec.state==='recording') rec.stop(); }
$('#ptt').addEventListener('pointerdown',pttStart);
['pointerup','pointerleave','pointercancel'].forEach(function(ev){$('#ptt').addEventListener(ev,pttStop);});
$('#voicemute').onclick=function(){ voiceMuted=!voiceMuted; this.textContent=voiceMuted?'Unmute playback':'Mute playback'; if(voiceMuted) voiceQueue=[]; };
setInterval(voicePoll,3000);


</script></main></body></html>`;


export function createMyPsnServer({ dbPath } = {}) {
  const file = dbPath || path.resolve(process.env.MYPSN2_DB || "./data/mypsn2.db");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    online_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL UNIQUE,
    presence TEXT NOT NULL DEFAULT 'offline',
    updated_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS friendships (
    user_a TEXT NOT NULL,
    user_b TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    requested_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_a, user_b)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'dm',
    room_id TEXT,
    read_at TEXT,
    created_at TEXT NOT NULL
  )`);

  db.exec(`CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL,
    online_id TEXT NOT NULL,
    joined_at TEXT NOT NULL,
    PRIMARY KEY (room_id, online_id)
  )`);

  const rooms = new Map(); // id -> { id, name, owner, members: Set<string>, createdAt }
  for (const r of db.prepare("SELECT * FROM rooms ORDER BY created_at").all()) {
    const members = db.prepare(
      "SELECT online_id FROM room_members WHERE room_id=? ORDER BY joined_at"
    ).all(r.id).map((m) => m.online_id);
    if (members.length)
      rooms.set(r.id, { id: r.id, name: r.name, owner: r.owner, members: new Set(members), createdAt: r.created_at });
  }
  const now = () => new Date().toISOString();
  const genAccountId = () =>
    (1000000000000000000n + (BigInt(randomBytes(8).readBigUInt64BE()) % 8000000000000000000n)).toString();
  const userRow = (onlineId) =>
    onlineId ? db.prepare("SELECT * FROM users WHERE online_id=?").get(onlineId) : null;
  const accountPayload = (row) => ({
    ok: true,
    onlineId: row.online_id,
    accountIdDec: String(row.account_id),
    accountIdHex: "0x" + BigInt(row.account_id).toString(16),
  });
  const voiceClips = new Map(); // roomId -> [{id,from,audio,mime,at}] (RAM only)
  let voiceSeq = 0;

  const roomPayload = (r) => ({
    id: r.id, name: r.name, owner: r.owner,
    members: [...r.members], memberCount: r.members.size, createdAt: r.createdAt,
  });
  const setPresence = (onlineId, status) =>
    db.prepare("UPDATE users SET presence=?, updated_at=? WHERE online_id=?").run(status, now(), onlineId);
  const pairKey = (a, b) => (a < b ? [a, b] : [b, a]);
  const friendshipRow = (a, b) => {
    if (!a || !b || a === b) return null;
    const [x, y] = pairKey(a, b);
    return db.prepare("SELECT * FROM friendships WHERE user_a=? AND user_b=?").get(x, y) || null;
  };
  const roomOf = (onlineId) => {
    for (const r of rooms.values()) if (r.members.has(onlineId)) return r.id;
    return null;
  };

  function send(res, status, obj, type = "application/json") {
    const body = type === "application/json" ? JSON.stringify(obj) : obj;
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    res.end(body);
  }
  const fail = (res, status, error) => send(res, status, { ok: false, error });

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    let tooBig = false;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 524288) { tooBig = true; continue; }
      if (!tooBig) chunks.push(chunk);
    }
    if (tooBig) throw new Error("body too large");
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new Error("invalid JSON"); }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const p = url.pathname;
      const method = req.method || "GET";

      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400",
        });
        return res.end();
      }

      if (p === "/" && method === "GET") {
        return send(res, 200, SITE_PAGE, "text/html; charset=utf-8");
      }

      if (p === "/mypsn2/discover") {
        if (method !== "GET" && method !== "POST") return fail(res, 405, "method not allowed");
        return send(res, 200, { ok: true, service: "mypsn2", v: 2 });
      }

      if (p === "/freedom/health") {
        const accounts = db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
        const online = db.prepare("SELECT COUNT(*) AS c FROM users WHERE presence!='offline'").get().c;
        return send(res, 200, {
          ok: true, network: "myPSN2", version: "0.1.0",
          accounts, online, consoleIp: null, activatorUrl: null,
        });
      }

      if (p === "/mypsn2/register") {
        if (method !== "POST") return fail(res, 405, "method not allowed");
        const { onlineId } = await readBody(req);
        if (!ONLINE_ID_RE.test(onlineId || "")) return fail(res, 400, "invalid onlineId");
        let row = userRow(onlineId);
        if (!row) {
          db.prepare("INSERT INTO users (online_id, account_id, presence, updated_at) VALUES (?,?,?,?)")
            .run(onlineId, genAccountId(), "offline", now());
          row = userRow(onlineId);
          return send(res, 201, accountPayload(row));
        }
        return send(res, 200, accountPayload(row));
      }

      if (p === "/mypsn2/activator/account") {
        const onlineId = url.searchParams.get("onlineId") || "";
        if (!onlineId) return fail(res, 400, "onlineId is required");
        const row = userRow(onlineId);
        if (!row) return fail(res, 404, "no such myPSN2 user");
        return send(res, 200, accountPayload(row));
      }

      if (p === "/mypsn2/activator/avatar") {
        const onlineId = url.searchParams.get("onlineId") || "";
        if (!onlineId) return fail(res, 400, "onlineId is required");
        if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
        return fail(res, 404, "no custom avatar");
      }

      if (p === "/mypsn2/presence") {
        if (method === "POST") {
          const { onlineId, status } = await readBody(req);
          if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
          if (!STATUSES.has(status)) return fail(res, 400, "invalid status");
          setPresence(onlineId, status);
          return send(res, 200, { ok: true, onlineId, status });
        }
        if (method === "GET") {
          const onlineId = url.searchParams.get("onlineId") || "";
          const row = userRow(onlineId);
          if (!row) return fail(res, 404, "no such myPSN2 user");
          return send(res, 200, { ok: true, onlineId: row.online_id, status: row.presence });
        }
        return fail(res, 405, "method not allowed");
      }

      if (p === "/mypsn2/friends" || p.startsWith("/mypsn2/friends/")) {
        if (method === "GET" && p === "/mypsn2/friends") {
          const onlineId = url.searchParams.get("onlineId") || "";
          if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
          const rows = db.prepare(
            "SELECT * FROM friendships WHERE user_a=? OR user_b=? ORDER BY created_at"
          ).all(onlineId, onlineId);
          const list = rows.map((r) => {
            const other = r.user_a === onlineId ? r.user_b : r.user_a;
            const row = userRow(other);
            return {
              onlineId: other,
              presence: row ? row.presence : "offline",
              state: r.state,
              direction: r.state === "pending"
                ? (r.requested_by === onlineId ? "outgoing" : "incoming") : "friends",
              roomId: roomOf(other),
            };
          });
          return send(res, 200, { ok: true, friends: list });
        }
        if (method !== "POST") return fail(res, 405, "method not allowed");
        const { onlineId: me, to, from, other } = await readBody(req);
        if (!userRow(me)) return fail(res, 404, "no such myPSN2 user");

        if (p === "/mypsn2/friends/request") {
          if (!to || to === me) return fail(res, 400, "invalid friend");
          if (!userRow(to)) return fail(res, 404, "no such myPSN2 user");
          const existing = friendshipRow(me, to);
          if (existing) return send(res, 200, { ok: true, state: existing.state });
          const [a, b] = pairKey(me, to);
          db.prepare("INSERT INTO friendships (user_a, user_b, state, requested_by, created_at) VALUES (?,?, 'pending', ?, ?)")
            .run(a, b, me, now());
          return send(res, 201, { ok: true, state: "pending" });
        }
        if (p === "/mypsn2/friends/accept") {
          const [a, b] = pairKey(me, from);
          const row = db.prepare("SELECT * FROM friendships WHERE user_a=? AND user_b=? AND state='pending' AND requested_by=?").get(a, b, from);
          if (!row) return fail(res, 404, "no pending request");
          db.prepare("UPDATE friendships SET state='accepted' WHERE user_a=? AND user_b=?").run(a, b);
          return send(res, 200, { ok: true, state: "accepted" });
        }
        if (p === "/mypsn2/friends/remove") {
          const [a, b] = pairKey(me, other);
          db.prepare("DELETE FROM friendships WHERE user_a=? AND user_b=?").run(a, b);
          return send(res, 200, { ok: true });
        }
        return fail(res, 404, "unknown friends endpoint");
      }

      if (p.startsWith("/mypsn2/messages")) {
        if (method === "POST") {
          const { onlineId: from, to, body: text, kind, roomId } = await readBody(req);
          if (!userRow(from) || !userRow(to)) return fail(res, 404, "no such myPSN2 user");
          const fr = friendshipRow(from, to);
          if (!fr || fr.state !== "accepted") return fail(res, 403, "not friends");
          const k = kind === "invite" ? "invite" : "dm";
          const clean = (text || "").trim();
          if (k === "dm" && (!clean || clean.length > 500)) return fail(res, 400, "invalid message");
          if (k === "invite" && !rooms.has(roomId)) return fail(res, 404, "no such room");
          const info = db.prepare(
            "INSERT INTO messages (from_id, to_id, body, kind, room_id, created_at) VALUES (?,?,?,?,?,?)"
          ).run(from, to, k === "invite" ? "" : clean, k, k === "invite" ? roomId : null, now());
          return send(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
        }
        if (method !== "GET") return fail(res, 405, "method not allowed");
        const me = url.searchParams.get("onlineId") || "";
        if (!userRow(me)) return fail(res, 404, "no such myPSN2 user");

        if (p === "/mypsn2/messages/unread") {
          const c = db.prepare("SELECT COUNT(*) AS c FROM messages WHERE to_id=? AND read_at IS NULL").get(me).c;
          return send(res, 200, { ok: true, unread: c });
        }
        if (p === "/mypsn2/messages/inbox") {
          const rows = db.prepare(
            "SELECT *, CASE WHEN from_id=? THEN to_id ELSE from_id END AS other FROM messages WHERE from_id=? OR to_id=? ORDER BY id DESC"
          ).all(me, me, me);
          const seen = new Map();
          for (const m of rows) if (!seen.has(m.other)) seen.set(m.other, m);
          const inbox = [...seen.values()].map((m) => ({
            with: m.other,
            last: { id: m.id, from: m.from_id, body: m.body, kind: m.kind, roomId: m.room_id, createdAt: m.created_at },
            unread: db.prepare("SELECT COUNT(*) AS c FROM messages WHERE from_id=? AND to_id=? AND read_at IS NULL").get(m.other, me).c,
          }));
          return send(res, 200, { ok: true, inbox });
        }
        if (p === "/mypsn2/messages") {
          const other = url.searchParams.get("with") || "";
          if (!userRow(other)) return fail(res, 404, "no such myPSN2 user");
          const rows = db.prepare(
            "SELECT * FROM messages WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY id ASC"
          ).all(me, other, other, me);
          db.prepare("UPDATE messages SET read_at=? WHERE from_id=? AND to_id=? AND read_at IS NULL").run(now(), other, me);
          return send(res, 200, {
            ok: true,
            messages: rows.map((m) => ({ id: m.id, from: m.from_id, to: m.to_id, body: m.body, kind: m.kind, roomId: m.room_id, createdAt: m.created_at })),
          });
        }
        return fail(res, 404, "unknown messages endpoint");
      }

      if (p === "/mypsn2/voice") {
        if (method === "POST") {
          const { onlineId, roomId, audio, mime } = await readBody(req);
          if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
          const room = rooms.get(roomId);
          if (!room) return fail(res, 404, "no such room");
          if (!room.members.has(onlineId)) return fail(res, 403, "not a room member");
          if (typeof audio !== "string" || !audio || audio.length > 350000) return fail(res, 400, "invalid audio");
          const m = typeof mime === "string" && mime.startsWith("audio/") && mime.length <= 64 ? mime : "audio/webm";
          const clip = { id: ++voiceSeq, from: onlineId, audio, mime: m, at: now() };
          if (!voiceClips.has(roomId)) voiceClips.set(roomId, []);
          const arr = voiceClips.get(roomId);
          arr.push(clip);
          while (arr.length > 50) arr.shift();
          return send(res, 201, { ok: true, id: clip.id });
        }
        if (method === "GET") {
          const onlineId = url.searchParams.get("onlineId") || "";
          const roomId = url.searchParams.get("roomId") || "";
          const since = Number(url.searchParams.get("since") || 0) || 0;
          if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");
          const room = rooms.get(roomId);
          if (!room) return fail(res, 404, "no such room");
          if (!room.members.has(onlineId)) return fail(res, 403, "not a room member");
          const clips = (voiceClips.get(roomId) || [])
            .filter((c) => c.id > since && c.from !== onlineId)
            .map((c) => ({ id: c.id, from: c.from, audio: c.audio, mime: c.mime, at: c.at }));
          return send(res, 200, { ok: true, clips, latest: voiceSeq });
        }
        return fail(res, 405, "method not allowed");
      }

      if (p === "/mypsn2/rooms" || p.startsWith("/mypsn2/rooms/")) {
        if (method === "GET" && p === "/mypsn2/rooms") {
          return send(res, 200, { ok: true, rooms: [...rooms.values()].map(roomPayload) });
        }
        if (method !== "POST") return fail(res, 405, "method not allowed");
        const { onlineId, roomId, name } = await readBody(req);
        if (!userRow(onlineId)) return fail(res, 404, "no such myPSN2 user");

        if (p === "/mypsn2/rooms") {
          const roomName = (name || "").trim();
          if (!roomName || roomName.length > 40) return fail(res, 400, "invalid room name");
          const room = {
            id: randomBytes(4).toString("hex"),
            name: roomName,
            owner: onlineId,
            members: new Set([onlineId]),
            createdAt: now(),
          };
          db.prepare("INSERT INTO rooms (id, name, owner, created_at) VALUES (?,?,?,?)")
            .run(room.id, room.name, room.owner, room.createdAt);
          db.prepare("INSERT INTO room_members (room_id, online_id, joined_at) VALUES (?,?,?)")
            .run(room.id, onlineId, room.createdAt);
          rooms.set(room.id, room);
          setPresence(onlineId, "online");
          return send(res, 201, { ok: true, room: roomPayload(room) });
        }
        const room = rooms.get(roomId);
        if (!room) return fail(res, 404, "no such room");
        if (p === "/mypsn2/rooms/join") {
          room.members.add(onlineId);
          db.prepare("INSERT OR IGNORE INTO room_members (room_id, online_id, joined_at) VALUES (?,?,?)")
            .run(room.id, onlineId, now());
          setPresence(onlineId, "online");
          return send(res, 200, { ok: true, room: roomPayload(room) });
        }
        if (p === "/mypsn2/rooms/leave") {
          room.members.delete(onlineId);
          db.prepare("DELETE FROM room_members WHERE room_id=? AND online_id=?").run(room.id, onlineId);
          if (!room.members.size) {
            db.prepare("DELETE FROM rooms WHERE id=?").run(room.id);
            rooms.delete(room.id);
            voiceClips.delete(room.id);
          }
          return send(res, 200, { ok: true, room: roomPayload(room) });
        }
        return fail(res, 404, "unknown activator endpoint");
      }

      return fail(res, 404, "not found");
    } catch (err) {
      return fail(res, 400, err.message || "bad request");
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 9443);
  const server = createMyPsnServer();
  server.listen(port, "0.0.0.0", () => {
    console.log(`myPSN2 server (MangoScango edition) listening on http://0.0.0.0:${port}/`);
  });
}
