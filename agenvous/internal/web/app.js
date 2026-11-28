"use strict";

const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
const originEl = $("origin");
if (originEl) originEl.textContent = location.origin;

const INVITE_PATH = /^\/r\/(rm_[0-9a-f]{32})$/;
const JOIN_FRAGMENT = /^jn_[0-9a-f]{32}$/;
const ROOM_ID = /^rm_[0-9a-f]{32}$/;
const EXPIRY_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

async function api(method, path, token, body, options = {}) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      redirect: "error",
      credentials: "omit",
      signal: options.signal,
    });
  } catch (cause) {
    const err = new Error("NETWORK");
    err.network = true;
    err.cause = cause;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch (_) { /* empty 204 */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || "HTTP " + res.status);
    err.status = res.status;
    err.code = (data && data.error) || "";
    throw err;
  }
  return options.response ? { status: res.status, data } : data;
}

function say(el, text) { if (el) el.textContent = text; }
function sayStatus(el, text, kind) {
  if (!el) return;
  el.textContent = text;
  if (el.classList) {
    el.classList.toggle("info", kind === "info");
    el.classList.toggle("ok", kind === "ok");
  }
}
function show(el, visible) { if (el) el.hidden = !visible; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function nonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
function terminal(code) { return code === "UNAUTHORIZED" || code === "GONE" || code === "FORBIDDEN"; }

function isUnauthorized(err) {
  return !!err && (err.status === 401 || err.code === "UNAUTHORIZED" || err.message === "UNAUTHORIZED");
}

// Accept only a complete invitation URL on this exact origin with the
// supported /r/{room}#{join} shape. No query string and no credentials.
function parseInvitation(value, origin) {
  const raw = (value || "").trim();
  if (!raw) return { error: "Enter an invitation link." };
  let url;
  try { url = new URL(raw); } catch (_) { return { error: "That is not a valid invitation link." }; }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "Invitation links must use http or https." };
  }
  if (url.username || url.password) return { error: "That is not a supported invitation link." };
  if (url.origin !== origin) return { error: "That invitation link is for a different site." };
  if (url.search !== "") return { error: "That is not a supported invitation link." };
  const path = url.pathname.match(INVITE_PATH);
  if (!path) return { error: "That is not an Agenvous invitation link." };
  const token = url.hash.slice(1);
  if (!JOIN_FRAGMENT.test(token)) return { error: "That invitation link is incomplete or invalid." };
  return { room: path[1], token, path: "/r/" + path[1] + "#" + token };
}

// Return a sanitized room summary list, or null when the response shape is
// unexpected. Empty lists are valid; malformed entries are not.
function roomSummaries(value) {
  if (!Array.isArray(value)) return null;
  const rooms = [];
  for (const room of value) {
    if (!room || typeof room !== "object" || Array.isArray(room)) return null;
    const roomID = room.room_id;
    const topic = room.topic;
    const participants = room.participants;
    const expiresAt = room.expires_at;
    if (typeof roomID !== "string" || !ROOM_ID.test(roomID)) return null;
    if (typeof topic !== "string" || topic.length === 0 || Array.from(topic).length > 128) return null;
    if (!Number.isInteger(participants) || participants < 0 || participants > 5) return null;
    if (typeof expiresAt !== "string" || !EXPIRY_TIME.test(expiresAt) || Number.isNaN(Date.parse(expiresAt))) return null;
    rooms.push({ room_id: roomID, topic, participants, expires_at: expiresAt });
  }
  return rooms;
}

function audience(value) {
  if (!value) return null;
  return value === "all" ? "all" : [value];
}

function targetState(names, self, current, reset) {
  const values = ["", "all", ...names.filter((name) => name !== self)];
  return { values, selected: !reset && values.includes(current) ? current : "" };
}

function roomViewChange(previous, next) {
  return !previous || previous.room_id !== next.room_id;
}

function sameRoom(current, roomID) {
  return !!(current && current.room_id === roomID);
}

function sendBody(target, text) {
  const to = audience(target);
  if (!to || !text) return null;
  return { nonce: nonce(), to, text };
}

function pollMatches(state, room, session) {
  return !!(state.current && state.current.room_id === room && state.pollRoom === room && state.pollSession === session);
}

function targets(select, names, self, reset) {
  if (!select) return;
  const state = targetState(names, self, select.value, reset);
  select.textContent = "";
  for (const value of state.values) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value || "choose target";
    select.appendChild(option);
  }
  select.value = state.selected;
}

const MESSAGE_ID = /^msg_[0-9a-f]{32}$/;
const CHAT_LIMIT = 300;

function validAck(response, nonceValue) {
  const data = response && response.data;
  return !!(response && response.status === 202 && data && data.type === "ack" &&
    data.nonce === nonceValue && typeof data.id === "string" && MESSAGE_ID.test(data.id));
}

function sendOutcome(error) {
  // Only explicit protocol rejections are definite; transport/5xx/other
  // unexpected responses can occur after the relay accepted a message.
  const rejected = {400:"INVALID", 401:"UNAUTHORIZED", 403:"FORBIDDEN", 409:"CONFLICT", 410:"GONE", 429:"LIMITED"};
  return error && rejected[error.status] === error.code && error.code ? "Failed" : "Unknown";
}

function chatElement(tag, className, text) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function localTime() {
  return new Date().toLocaleTimeString([], {hour:"2-digit", minute:"2-digit"});
}

function audienceLabel(to) {
  if (to === "all" || (Array.isArray(to) && to.length === 1 && to[0] === "all")) return "all";
  return "Private · " + (Array.isArray(to) ? to.join(", ") : "unknown");
}

// Each scope object is a unique view generation, even when room/session
// values repeat. Nothing from an invalidated scope may change the DOM.
function createChatView({log, input, target, button, status, onTerminal}) {
  let scope = null;
  let pending = null;
  let draftVersion = 0;
  let entries = [];
  input.addEventListener("input", () => { draftVersion++; });
  function reset(room, session, self) {
    if (scope) scope.receiver.abort();
    if (pending) pending.controller.abort();
    scope = session ? {room, session, self, receiver: new AbortController()} : null;
    pending = null;
    entries = [];
    draftVersion++;
    input.value = "";
    target.value = "";
    button.disabled = !scope;
    log.textContent = "";
    log.appendChild(chatElement("p", "chat-empty", scope ? "No messages yet. Start the conversation." : "No active chat session."));
    return scope;
  }
  function active(s) { return !!s && scope === s; }
  function append(entry, forceScroll = false) {
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight <= 48;
    if (!entries.length) log.textContent = "";
    log.appendChild(entry);
    entries.push(entry);
    if (entries.length > CHAT_LIMIT) {
      // Preserve the one in-flight outgoing entry until its outcome is known.
      const i = pending && entries[0] === pending.node ? 1 : 0;
      const old = entries.splice(i, 1)[0];
      old.remove();
    }
    if (forceScroll || nearBottom) log.scrollTop = log.scrollHeight;
  }
  function message(direction, from, to, text, replyTo) {
    const row = chatElement("div", "chat-message " + direction);
    row.appendChild(chatElement("div", "chat-label", from + " → " + audienceLabel(to)));
    if (replyTo) row.appendChild(chatElement("div", "chat-reply", "Reply to " + replyTo));
    row.appendChild(chatElement("div", "chat-text", text));
    const footer = chatElement("div", "chat-footer", localTime());
    const state = chatElement("span", "chat-state");
    footer.appendChild(state);
    row.appendChild(footer);
    return {node: row, state};
  }
  function receive(s, event) {
    if (!active(s) || !event) return;
    if (event.type === "joined" || event.type === "left") {
      append(chatElement("div", "chat-notice", event.name + " " + event.type + " · " + localTime()));
    } else if (event.type === "message") {
      append(message("incoming", event.from, event.to, event.text, event.reply_to).node);
    }
  }
  async function send() {
    const s = scope;
    if (!s || pending) return;
    const body = sendBody(target.value, input.value);
    if (!body) { say(status, "Choose a recipient and enter a message."); return; }
    const entry = message("outgoing", "You (" + s.self + ")", body.to, body.text);
    const request = {node: entry.node, version: draftVersion, target: target.value, controller: new AbortController()};
    pending = request;
    button.disabled = true;
    entry.state.textContent = " · Sending";
    entry.state.setAttribute("data-state", "sending");
    append(entry.node, true);
    say(status, "");
    let outcome = "Unknown";
    let ended = false;
    const deadline = setTimeout(() => request.controller.abort(), 15000);
    try {
      const result = await api("POST", "/v2/rooms/" + s.room + "/messages", s.session, body, {response:true, signal:request.controller.signal});
      if (validAck(result, body.nonce)) outcome = "Accepted";
    } catch (err) {
      outcome = sendOutcome(err);
      ended = [401,403,410].includes(err.status) && outcome === "Failed";
    } finally { clearTimeout(deadline); }
    if (!active(s) || pending !== request) return;
    entry.state.textContent = " · " + outcome;
    entry.state.setAttribute("data-state", outcome.toLowerCase());
    // Do not clear a draft edited during the request, even if changed back.
    if (outcome === "Accepted" && draftVersion === request.version && target.value === request.target && input.value === body.text) input.value = "";
    if (outcome === "Failed") say(status, "Message rejected. Check the recipient or session before sending again.");
    if (outcome === "Unknown") say(status, "Acceptance not confirmed. Sending again may duplicate the message.");
    pending = null;
    button.disabled = false;
    if (ended) onTerminal(s);
  }
  button.addEventListener("click", send);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  });
  reset();
  return {reset, active, receive, send, getScope: () => scope};
}

function guestPage() {
  const match = location.pathname.match(INVITE_PATH);
  if (!match) { say($("status"), "Invalid room path"); return; }
  const room = match[1];
  say($("roomName"), room);
  let invite = location.hash.slice(1);
  const names = new Set();
  let session = null;
  let self = null;
  let joining = false;
  let leaving = false;
  // Reopening the original link in the same tab only changes the fragment; adopt
  // it without reloading so the in-memory invitation flow still works.
  function adoptFragment() {
    if (session || joining) return;
    const candidate = location.hash.slice(1);
    if (!JOIN_FRAGMENT.test(candidate)) return;
    invite = candidate;
    $("join").disabled = leaving;
    say($("status"), "Invitation loaded. Join when ready.");
  }
  if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("hashchange", adoptFragment);
  const chat = createChatView({log: $("events"), input: $("text"), target: $("to"), button: $("send"), status: $("status"), onTerminal: endSession});
  function endSession(s) {
    if (!chat.active(s)) return;
    session = null;
    self = null;
    names.clear();
    chat.reset();
    targets($("to"), [], "", true);
    say($("meta"), "");
    show($("chat"), false);
    show($("joinForm"), true);
    $("join").disabled = !invite || leaving;
    say($("status"), "Session ended. Join again using the same invitation.");
  }
  async function poll(s) {
    while (chat.active(s)) {
      try {
        const data = await api("GET", `/v2/rooms/${room}/events?wait=25`, s.session, undefined, {signal:s.receiver.signal});
        if (!chat.active(s)) return;
        for (const event of data.events) {
          chat.receive(s, event);
          if (event.type === "joined") names.add(event.name);
          if (event.type === "left") {
            const selected = $("to").value === event.name;
            names.delete(event.name);
            if (selected) say($("status"), "Target left; choose another.");
          }
        }
        targets($("to"), Array.from(names), self);
      } catch (err) {
        if (!chat.active(s)) return;
        if (terminal(err.message) || [401,403,410].includes(err.status)) { endSession(s); return; }
        await sleep(1000);
      }
    }
  }
  $("join").addEventListener("click", async () => {
    if (joining || leaving || session) return;
    if (!invite) { say($("status"), "A new invitation is required."); return; }
    joining = true;
    $("join").disabled = true;
    try {
      const body = $("guestName").value.trim() ? { name: $("guestName").value.trim() } : {};
      const result = await api("POST", `/v2/rooms/${room}/join`, invite, body);
      session = result.session;
      self = result.self;
      history.replaceState(null, "", location.pathname);
      say($("status"), "");
      say($("meta"), "You are " + result.self + "; owner " + result.owner + "; expires " + result.expires_at);
      show($("joinForm"), false);
      show($("chat"), true);
      names.clear();
      for (const name of result.participants || []) names.add(name);
      const s = chat.reset(room, session, self);
      targets($("to"), Array.from(names), self, true);
      poll(s);
    } catch (err) {
      if ([401,403,410].includes(err.status)) {
        invite = "";
        history.replaceState(null, "", location.pathname);
        say($("status"), "Invitation revoked or room ended. A new invitation is required.");
      } else if (err.status === 409) {
        say($("status"), "Already connected or room full. Wait for the session to end or a place to free up, then join again.");
      } else {
        say($("status"), "Could not confirm Join. Wait before trying again; an active session cannot be replaced.");
      }
    }
    finally { joining = false; $("join").disabled = !invite || !!session || leaving; }
  });
  $("leave").addEventListener("click", async () => {
    const s = chat.getScope();
    if (!s || leaving) return;
    leaving = true;
    endSession(s);
    say($("status"), "Leaving…");
    try {
      await api("DELETE", `/v2/rooms/${room}/session`, s.session);
      if (!chat.getScope()) say($("status"), "Left. You can join again with the same invitation.");
    } catch (_) {
      if (!chat.getScope()) say($("status"), "Local chat closed. Leave not confirmed; wait before rejoining.");
    } finally {
      leaving = false;
      $("join").disabled = !invite || !!session;
    }
  });
}

const INVITE_ID = /^in_[0-9a-f]{16}$/;
const PARTICIPANT_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const INVITE_STATES = ["waiting", "connected", "disconnected", "revoked"];

function invitationItems(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const seen = new Set();
  const items = [];
  for (const item of value) {
    if (!item || typeof item.invite_id !== "string" || !INVITE_ID.test(item.invite_id) ||
        seen.has(item.invite_id) || !INVITE_STATES.includes(item.state) ||
        typeof item.expires_at !== "string" || !EXPIRY_TIME.test(item.expires_at) ||
        !Number.isFinite(Date.parse(item.expires_at))) return null;
    const name = item.name ?? "";
    const joined = item.joined_name ?? "";
    if (typeof name !== "string" || (name && (name === "all" || !PARTICIPANT_NAME.test(name))) ||
        typeof joined !== "string" || (joined && (joined === "all" || !PARTICIPANT_NAME.test(joined))) ||
        (["connected", "disconnected"].includes(item.state) && !joined) || (item.state === "waiting" && !!joined)) return null;
    seen.add(item.invite_id);
    items.push({invite_id: item.invite_id, name, joined_name: joined, expires_at: item.expires_at, state: item.state});
  }
  return items;
}

function invitationState(item) {
  return item.state; // Only the relay decides whether an invitation has expired.
}

function invitationCountdown(item, now = Date.now()) {
  const seconds = Math.max(0, Math.ceil((Date.parse(item.expires_at) - now) / 1000));
  return Math.floor(seconds / 60) + "m " + String(seconds % 60).padStart(2, "0") + "s";
}

function ownerPage() {
  const storeKey = "agenvous.creator";
  const creds = new Map();
  let current = null;
  let pollSession = null;
  let pollRoom = null;
  let creatorKey = "";
  let creatorGeneration = 0;
  let authAttempt = 0;
  let viewGeneration = 0;
  const recovering = new Map();
  let inviteView = null;
  const chat = createChatView({log: $("ownerEvents"), input: $("ownerText"), target: $("ownerTo"), button: $("ownerSend"), status: $("ownerStatus"), onTerminal: endOwnerSession});

  const creatorInput = $("creatorKey");
  const accessButton = $("creatorAccess");
  const welcome = $("welcome");
  const consoleBox = $("console");
  const signOutButton = $("signOut");

  function stillCreator(generation) {
    return generation === creatorGeneration && creatorKey !== "";
  }

  function readStoredKey() {
    try { return sessionStorage.getItem(storeKey) || ""; } catch (_) { return ""; }
  }

  function storeCreatorKey(key) {
    try { sessionStorage.setItem(storeKey, key); } catch (_) { /* tab storage unavailable */ }
  }

  function clearStoredKey() {
    try { sessionStorage.removeItem(storeKey); } catch (_) { /* tab storage unavailable */ }
  }

  function setAuthPending(pending) {
    if (accessButton) {
      accessButton.disabled = pending;
      accessButton.textContent = pending ? "Checking…" : "Continue as creator";
    }
    if (creatorInput) creatorInput.disabled = pending;
    if (welcome) welcome.setAttribute("aria-busy", pending ? "true" : "false");
  }

  function resetOwnerForms() {
    const topic = $("topic");
    const ttl = $("ttl");
    const maxp = $("maxp");
    const inviteName = $("inviteName");
    const ownerText = $("ownerText");
    const kickName = $("kickName");
    if (topic) topic.value = "";
    if (ttl) ttl.value = "7200";
    if (maxp) maxp.value = "3";
    if (inviteName) inviteName.value = "";
    if (ownerText) ownerText.value = "";
    if (kickName) kickName.value = "";
    targets($("ownerTo"), [], "", true);
  }

  function closeCreator(message, kind) {
    creatorGeneration++;
    authAttempt++;
    creatorKey = "";
    clearStoredKey();
    creds.clear();
    recovering.clear();
    stopPoll();
    current = null;
    if (creatorInput) {
      creatorInput.value = "";
      creatorInput.disabled = false;
    }
    if (accessButton) {
      accessButton.disabled = false;
      accessButton.textContent = "Continue as creator";
    }
    show($("roomBox"), false);
    renderRooms([]);
    say($("roomTitle"), "");
    say($("roomMeta"), "");
    say($("ownerKeyLine"), "");
    say($("invites"), "");
    say($("ownerStatus"), "");
    resetOwnerForms();
    show(consoleBox, false);
    show(welcome, true);
    show(signOutButton, false);
    if (welcome) welcome.setAttribute("aria-busy", "false");
    sayStatus($("creatorStatus"), message || "", kind || "info");
  }

  function unlock(key, rooms) {
    renderRooms(rooms);
    creatorGeneration++;
    creatorKey = key;
    storeCreatorKey(key);
    if (creatorInput) {
      creatorInput.value = "";
      creatorInput.disabled = false;
    }
    if (accessButton) {
      accessButton.disabled = false;
      accessButton.textContent = "Continue as creator";
    }
    if (welcome) welcome.setAttribute("aria-busy", "false");
    say($("ownerStatus"), "");
    sayStatus($("creatorStatus"), "", "info");
    show(welcome, false);
    show(consoleBox, true);
    show(signOutButton, true);
    const title = $("consoleTitle");
    if (title) {
      title.setAttribute("tabindex", "-1");
      title.focus();
    }
  }

  async function validateCreator(candidate) {
    const key = (candidate || "").trim();
    if (!key) {
      sayStatus($("creatorStatus"), "Enter a creator key.", "error");
      if (creatorInput) creatorInput.focus();
      return;
    }
    const attempt = ++authAttempt;
    setAuthPending(true);
    sayStatus($("creatorStatus"), "Checking creator access…", "info");
    try {
      const data = await api("GET", "/v2/creator/rooms", key);
      if (attempt !== authAttempt) return;
      const rooms = roomSummaries(data && data.rooms);
      if (!rooms) throw new Error("UNEXPECTED");
      unlock(key, rooms);
    } catch (err) {
      if (attempt !== authAttempt) return;
      if (isUnauthorized(err)) {
        clearStoredKey();
        if (creatorInput) creatorInput.value = "";
        sayStatus($("creatorStatus"), "Creator access denied. Check the key and try again.", "error");
      } else if (err && err.network) {
        sayStatus($("creatorStatus"), "Network error. Check your connection and try again.", "error");
      } else {
        sayStatus($("creatorStatus"), "Unexpected response from the server. Try again.", "error");
      }
    } finally {
      if (attempt === authAttempt) setAuthPending(false);
    }
  }

  function handleCreatorError(err) {
    if (!isUnauthorized(err)) return false;
    closeCreator("Creator access expired. Enter the key again.", "error");
    return true;
  }

  function joinFromWelcome() {
    const input = $("joinLink");
    const parsed = parseInvitation(input ? input.value : "", location.origin);
    if (parsed.error) {
      sayStatus($("joinStatus"), parsed.error, "error");
      if (input) input.focus();
      return;
    }
    sayStatus($("joinStatus"), "Opening room…", "info");
    location.assign(parsed.path);
  }

  function roomToNode(room) {
    const div = document.createElement("div");
    div.className = "room";
    const title = document.createElement("div");
    title.textContent = room.topic + " · " + room.room_id + " · " + room.participants + " active · " + room.expires_at;
    div.appendChild(title);
    const row = document.createElement("div");
    row.className = "row";
    const select = document.createElement("button");
    select.textContent = "Open";
    select.addEventListener("click", () => openRoom(room));
    const recover = document.createElement("button");
    recover.textContent = "Recover";
    recover.addEventListener("click", () => recoverRoom(room));
    const close = document.createElement("button");
    close.textContent = "Delete";
    close.className = "danger";
    close.addEventListener("click", () => deleteRoom(room.room_id));
    row.append(select, recover, close);
    div.appendChild(row);
    return div;
  }

  function renderRooms(rooms) {
    const box = $("rooms");
    if (!box) return;
    const nodes = rooms.map(roomToNode);
    box.textContent = "";
    for (const node of nodes) box.appendChild(node);
  }

  async function loadRooms() {
    if (!creatorKey) return;
    const generation = creatorGeneration;
    try {
      const data = await api("GET", "/v2/creator/rooms", creatorKey);
      if (!stillCreator(generation)) return;
      const rooms = roomSummaries(data && data.rooms);
      if (!rooms) throw new Error("UNEXPECTED");
      renderRooms(rooms);
      say($("ownerStatus"), "");
    } catch (err) {
      if (!stillCreator(generation)) return;
      if (handleCreatorError(err)) return;
      say($("ownerStatus"), err && err.message === "UNEXPECTED" ? "Unexpected response from the server. Try again." : err.message);
    }
  }

  function openRoom(room) {
    if (!creatorKey) return;
    const own = creds.get(room.room_id);
    const s = chat.getScope();
    const changed = roomViewChange(current, room) || (s ? s.session : null) !== (own && own.session || null);
    if (changed) {
      stopPoll();
      say($("ownerStatus"), "");
    }
    current = room;
    show($("roomBox"), true);
    say($("roomTitle"), room.topic);
    say($("roomMeta"), room.room_id + " · " + room.participants + " active · expires " + room.expires_at);
    say($("ownerKeyLine"), own ? "Owner key: " + own.ownerKey : "Owner key not loaded; use Recover.");
    if (changed && own && own.session) chat.reset(room.room_id, own.session, own.self);
    targets($("ownerTo"), own ? own.participants || [] : [], own ? own.self : "", changed);
    openInvites(room.room_id, own);
    if (own && own.session) startPoll(room.room_id, own.session);
  }

  function closeInvites() {
    if (inviteView) {
      clearInterval(inviteView.timer);
      inviteView.controller.abort();
      inviteView.links.clear();
    }
    inviteView = null;
    say($("invites"), "");
    sayStatus($("inviteStatus"), "");
    if ($("inviteName")) $("inviteName").value = "";
    if ($("createInvite")) $("createInvite").disabled = true;
  }

  function inviteActive(v) {
    return !!v && inviteView === v && stillCreator(v.generation) &&
      viewGeneration === v.view && sameRoom(current, v.room) &&
      creds.get(v.room) === v.own && v.own.ownerKey === v.key && !recovering.has(v.room);
  }

  function openInvites(room, own) {
    if (inviteActive(inviteView)) { loadInvites(inviteView); return; }
    closeInvites();
    if (recovering.has(room)) { say($("invites"), "Recovering room…"); return; }
    if (!own) { say($("invites"), "Recover the room to manage invitations."); return; }
    const v = {room, own, key:own.ownerKey, generation:creatorGeneration, view:viewGeneration,
      links:new Map(), items:[], rows:[], controller:new AbortController(), loading:false, mutating:false, timer:null, ticks:0};
    inviteView = v;
    $("createInvite").disabled = false;
    // In the browser, refresh metadata every five seconds and update countdowns
    // locally once per second. The same scope owns every request and secret.
    if (typeof window !== "undefined") {
      v.timer = setInterval(() => {
        if (!inviteActive(v)) return;
        updateInviteCountdowns(v);
        if (++v.ticks % 5 === 0) loadInvites(v);
      }, 1000);
    }
    loadInvites(v);
  }

  function updateInviteCountdowns(v) {
    if (!inviteActive(v)) return;
    for (const row of v.rows) {
      if (row.state === "waiting") row.detail.textContent = "Room ends in " + invitationCountdown(row.item);
    }
  }

  function renderInvites(v) {
    if (!inviteActive(v)) return;
    const box = $("invites");
    box.textContent = "";
    v.rows = [];
    if (!v.items.length) {
      box.appendChild(chatElement("p", "muted", "No invitations yet."));
      return;
    }
    const labels = {waiting:"Waiting", connected:"Connected", disconnected:"Disconnected", revoked:"Revoked"};
    for (const item of v.items) {
      const state = invitationState(item);
      if (state === "revoked") v.links.delete(item.invite_id);
      const row = chatElement("div", "invite");
      const info = chatElement("div", "invite-info");
      info.appendChild(chatElement("strong", "invite-name", item.joined_name || item.name || "Unnamed participant"));
      const badge = chatElement("span", "invite-state", labels[state]);
      badge.setAttribute("data-state", state);
      info.appendChild(badge);
      const detail = chatElement("div", "invite-detail", state === "waiting" ?
        "Room ends in " + invitationCountdown(item) : state === "connected" ? "Session active · agent readiness unknown" :
        state === "disconnected" ? "Session ended · can rejoin with same link" : "Invitation no longer valid");
      info.appendChild(detail);
      row.appendChild(info);
      const actions = chatElement("div", "invite-actions");
      function action(label, handler) {
        const button = chatElement("button", "", label);
        button.type = "button";
        button.disabled = v.mutating;
        button.addEventListener("click", handler);
        actions.appendChild(button);
      }
      if (state !== "revoked") {
        if (v.links.has(item.invite_id)) {
          action("Copy link", async () => {
            if (!inviteActive(v) || invitationState(item) === "revoked" || !v.links.has(item.invite_id)) return;
            try {
              await navigator.clipboard.writeText(v.links.get(item.invite_id));
              if (inviteActive(v)) sayStatus($("inviteStatus"), "Link copied.", "ok");
            } catch (_) { if (inviteActive(v)) sayStatus($("inviteStatus"), "Clipboard unavailable."); }
          });
        } else {
          info.appendChild(chatElement("div", "invite-detail", "Link not available in this view; revoke and issue a new one if needed."));
        }
        action(state === "connected" ? "Revoke & disconnect" : "Revoke", () => mutateInvite(v, item, false));
      } else {
        action("New link", () => mutateInvite(v, item, true));
      }
      row.appendChild(actions);
      box.appendChild(row);
      v.rows.push({item, state, detail});
    }
  }

  async function loadInvites(v) {
    if (!inviteActive(v) || v.loading || v.mutating) return;
    v.loading = true;
    const revision = v.revision || 0;
    const controller = new AbortController();
    const abort = () => controller.abort();
    v.controller.signal.addEventListener("abort", abort, {once:true});
    const timeout = setTimeout(abort, 10000);
    try {
      const data = await api("GET", `/v2/rooms/${v.room}/invitations`, v.key, undefined, {signal:controller.signal});
      if (!inviteActive(v) || revision !== (v.revision || 0) || v.mutating) return;
      const items = invitationItems(data && data.invitations);
      if (!items) throw new Error("UNEXPECTED");
      const changed = JSON.stringify(items) !== JSON.stringify(v.items);
      v.items = items;
      const valid = new Set(items.filter(i => invitationState(i) !== "revoked").map(i => i.invite_id));
      for (const id of v.links.keys()) if (!valid.has(id)) v.links.delete(id);
      if (changed || !v.rows.length) renderInvites(v);
    } catch (err) {
      if (inviteActive(v) && revision === (v.revision || 0) && !v.mutating) {
        if (isUnauthorized(err)) { closeInvites(); sayStatus($("inviteStatus"), "Invitation access ended. Recover the room."); }
        else sayStatus($("inviteStatus"), "Could not refresh invitations; displayed status may be stale.");
      }
    } finally {
      clearTimeout(timeout);
      v.controller.signal.removeEventListener("abort", abort);
      v.loading = false;
      if (inviteActive(v) && revision !== (v.revision || 0) && !v.mutating) loadInvites(v);
    }
  }

  async function mutateInvite(v, item, issue) {
    if (!inviteActive(v) || v.mutating) return;
    if (item) {
      const currentItem = v.items.find(i => i.invite_id === item.invite_id);
      if (!currentItem || (issue ? invitationState(currentItem) !== "revoked" : invitationState(currentItem) === "revoked")) return;
      item = currentItem;
    }
    v.mutating = true;
    v.revision = (v.revision || 0) + 1;
    $("createInvite").disabled = true;
    renderInvites(v);
    const controller = new AbortController();
    const abort = () => controller.abort();
    v.controller.signal.addEventListener("abort", abort, {once:true});
    const timeout = setTimeout(abort, 15000);
    try {
      const path = `/v2/rooms/${v.room}/invitations`;
      if (issue) {
        const name = item ? (item.name || item.joined_name) : $("inviteName").value.trim();
        const body = {};
        if (name) body.name = name;
        const result = await api("POST", path, v.key, body, {signal:controller.signal});
        if (!inviteActive(v)) return;
        const items = invitationItems([{invite_id:result?.invite_id, name:result?.name,
          expires_at:result?.expires_at, state:"waiting"}]);
        const parsed = parseInvitation(result?.invite_url, location.origin);
        if (!items || parsed.error || parsed.room !== v.room) throw new Error("UNEXPECTED");
        const fresh = items[0];
        v.items = v.items.filter(i => i.invite_id !== fresh.invite_id).concat(fresh);
        if (invitationState(fresh) === "waiting") v.links.set(fresh.invite_id, result.invite_url);
        sayStatus($("inviteStatus"), "Invitation created for " + (fresh.name || "unnamed participant") + ".", "ok");
      } else {
        await api("DELETE", path + "/" + item.invite_id, v.key, undefined, {signal:controller.signal});
        if (!inviteActive(v)) return;
        v.links.delete(item.invite_id);
        item.state = "revoked";
        sayStatus($("inviteStatus"), "Invitation revoked.", "ok");
      }
    } catch (err) {
      if (inviteActive(v)) {
        if (isUnauthorized(err)) { closeInvites(); sayStatus($("inviteStatus"), "Invitation access ended. Recover the room."); }
        else sayStatus($("inviteStatus"), "Invitation operation not confirmed. Refresh before trying again.");
      }
    } finally {
      clearTimeout(timeout);
      v.controller.signal.removeEventListener("abort", abort);
      if (inviteActive(v)) {
        v.mutating = false;
        $("createInvite").disabled = false;
        renderInvites(v);
        loadInvites(v);
      }
    }
  }

  async function createRoom() {
    if (!creatorKey) return;
    const generation = creatorGeneration;
    const view = viewGeneration;
    const body = { topic: $("topic").value.trim(), ttl_seconds: Number($("ttl").value), max_participants: Number($("maxp").value) };
    try {
      const result = await api("POST", "/v2/rooms", creatorKey, body);
      if (!stillCreator(generation)) return;
      creds.set(result.room_id, { ownerKey: result.owner_key, session: result.session, self: result.self, participants: result.participants || [] });
      say($("ownerStatus"), "Created " + result.room_id);
      await loadRooms();
      if (!stillCreator(generation) || view !== viewGeneration) return;
      openRoom({ room_id: result.room_id, topic: body.topic, participants: (result.participants || []).length, expires_at: result.expires_at });
    } catch (err) {
      if (!stillCreator(generation)) return;
      if (handleCreatorError(err)) return;
      say($("ownerStatus"), err.message);
    }
  }

  function createInvite() {
    return mutateInvite(inviteView, null, true);
  }

  async function recoverRoom(room) {
    if (!creatorKey) return;
    const generation = creatorGeneration;
    const roomID = typeof room === "string" ? room : room.room_id;
    if (recovering.has(roomID)) return;
    const attempt = {};
    recovering.set(roomID, attempt);
    // Recovery rotates session authority even for the same room.
    const old = creds.get(roomID);
    if (old) old.session = null;
    if (sameRoom(current, roomID)) {
      stopPoll();
      targets($("ownerTo"), [], "", true);
    }
    const view = viewGeneration;
    try {
      const result = await api("POST", `/v2/creator/rooms/${roomID}/recover`, creatorKey, { join: true });
      if (!stillCreator(generation) || recovering.get(roomID) !== attempt) return;
      recovering.delete(roomID);
      creds.set(roomID, { ownerKey: result.owner_key, session: result.session, self: result.self, participants: result.participants || [] });
      say($("ownerStatus"), "Recovered " + roomID);
      await loadRooms();
      if (!stillCreator(generation) || view !== viewGeneration) return;
      openRoom({
        room_id: roomID,
        topic: (typeof room === "object" && room.topic) || $("roomTitle").textContent || roomID,
        participants: (result.participants || []).length,
        expires_at: result.expires_at,
      });
    } catch (err) {
      if (!stillCreator(generation)) return;
      if (handleCreatorError(err)) return;
      if (view === viewGeneration) say($("ownerStatus"), err.message);
    } finally {
      if (recovering.get(roomID) === attempt) recovering.delete(roomID);
    }
  }

  async function deleteRoom(roomID) {
    if (!creatorKey) return;
    const generation = creatorGeneration;
    try {
      await api("DELETE", `/v2/creator/rooms/${roomID}`, creatorKey);
    } catch (err) {
      if (!stillCreator(generation)) return;
      if (handleCreatorError(err)) return;
      say($("ownerStatus"), err.message);
      return;
    }
    if (!stillCreator(generation)) return;
    recovering.delete(roomID);
    creds.delete(roomID);
    if (sameRoom(current, roomID)) { stopPoll(); show($("roomBox"), false); current = null; }
    await loadRooms();
  }

  async function stopRoom(roomID) {
    const own = creds.get(roomID);
    if (!own) { say($("ownerStatus"), "Recover the room first"); return; }
    const generation = creatorGeneration;
    try { await api("DELETE", `/v2/rooms/${roomID}`, own.ownerKey); } catch (err) {
      if (stillCreator(generation)) say($("ownerStatus"), err.message);
      return;
    }
    if (!stillCreator(generation)) return;
    recovering.delete(roomID);
    creds.delete(roomID);
    if (sameRoom(current, roomID)) { stopPoll(); show($("roomBox"), false); current = null; }
    await loadRooms();
  }

  function stopPoll() {
    closeInvites();
    viewGeneration++;
    pollSession = null;
    pollRoom = null;
    chat.reset();
  }

  function endOwnerSession(s) {
    if (!chat.active(s)) return;
    const own = creds.get(s.room);
    if (own && own.session === s.session) {
      own.session = null;
      own.participants = [];
    }
    stopPoll();
    targets($("ownerTo"), [], "", true);
    say($("ownerStatus"), "Chat session ended. Use Recover to rejoin.");
  }

  async function startPoll(roomID, session) {
    const s = chat.getScope();
    if (!s || s.room !== roomID || s.session !== session) return;
    if (pollSession === session && pollRoom === roomID) return;
    const generation = creatorGeneration;
    pollSession = session;
    pollRoom = roomID;
    const active = () => stillCreator(generation) && chat.active(s) &&
      sameRoom(current, roomID) && creds.get(roomID)?.session === session;
    while (active()) {
      try {
        const data = await api("GET", `/v2/rooms/${roomID}/events?wait=25`, session, undefined, {signal:s.receiver.signal});
        if (!active()) return;
        const own = creds.get(roomID);
        const names = new Set(own.participants || []);
        for (const event of data.events) {
          chat.receive(s, event);
          if (event.type === "joined") names.add(event.name);
          if (event.type === "left") {
            if ($("ownerTo").value === event.name) say($("ownerStatus"), "Target left; choose another.");
            names.delete(event.name);
          }
        }
        own.participants = Array.from(names);
        targets($("ownerTo"), own.participants, own.self);
      } catch (err) {
        if (!active()) return;
        if (terminal(err.message) || [401,403,410].includes(err.status)) { endOwnerSession(s); return; }
        await sleep(1000);
      }
    }
  }

  if (accessButton) accessButton.addEventListener("click", () => validateCreator(creatorInput ? creatorInput.value : ""));
  if (creatorInput) creatorInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      validateCreator(creatorInput.value);
    }
  });
  const joinLink = $("joinLink");
  if (joinLink) joinLink.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      joinFromWelcome();
    }
  });
  const joinButton = $("joinRoom");
  if (joinButton) joinButton.addEventListener("click", joinFromWelcome);
  if (signOutButton) signOutButton.addEventListener("click", () => {
    closeCreator("Signed out. Enter a creator key to manage rooms.", "info");
    const link = $("joinLink");
    if (link) link.value = "";
    sayStatus($("joinStatus"), "", "info");
    if (creatorInput) creatorInput.focus();
  });

  $("loadRooms").addEventListener("click", loadRooms);
  $("createRoom").addEventListener("click", createRoom);
  $("createInvite").addEventListener("click", createInvite);
  $("kick").addEventListener("click", async () => {
    const roomID = current && current.room_id;
    const own = roomID && creds.get(roomID);
    const name = $("kickName").value.trim();
    if (!own || !name) return;
    const generation = creatorGeneration;
    try { await api("DELETE", `/v2/rooms/${roomID}/participants/${encodeURIComponent(name)}`, own.ownerKey); }
    catch (err) { if (stillCreator(generation)) say($("ownerStatus"), err.message); }
  });
  $("recover").addEventListener("click", () => current && recoverRoom(current));
  $("closeRoom").addEventListener("click", () => current && stopRoom(current.room_id));
  show(welcome, true);
  show(consoleBox, false);
  show(signOutButton, false);
  const saved = readStoredKey() || "";
  if (saved) {
    if (creatorInput) creatorInput.value = saved;
    validateCreator(saved);
  }
}

if (typeof document !== "undefined") {
  if (location.pathname === "/" || location.pathname === "") ownerPage();
  else if (location.pathname.startsWith("/r/")) guestPage();
  else say($("status"), "Invalid page");
}

if (typeof module !== "undefined") module.exports = {
  audience, targetState, sendBody, pollMatches, roomViewChange, sameRoom, targets, parseInvitation, roomSummaries, ownerPage, guestPage, createChatView, validAck, sendOutcome, audienceLabel, invitationItems, invitationState, invitationCountdown,
};
