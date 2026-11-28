"use strict";
if (!globalThis.crypto) globalThis.crypto = require("node:crypto").webcrypto;
const test = require("node:test");
const assert = require("node:assert/strict");
const app = require("./app.js");

const ROOM = "rm_" + "a".repeat(32);
const TOKEN = "jn_" + "b".repeat(32);
const ORIGIN = "https://relay.example";
const VALID_ROOM = { room_id: ROOM, topic: "smoke", participants: 2, expires_at: "2026-12-01T00:00:00Z" };

test("private target is an array and public is explicit", () => {
  assert.deepEqual(app.audience("agent-b"), ["agent-b"]);
  assert.equal(app.audience("all"), "all");
  assert.equal(app.audience(""), null);
  const body = app.sendBody("agent-b", "hi");
  assert.deepEqual(body.to, ["agent-b"]);
  assert.match(body.nonce, /^[0-9a-f]{32}$/);
  assert.equal(app.sendBody("all", "hi").to, "all");
  assert.equal(app.sendBody("", "hi"), null);
});

test("forced room reset clears the actual target selector", () => {
  globalThis.document = { createElement: () => ({}) };
  const select = {
    value: "agent-b",
    options: [],
    set textContent(_) { this.options = []; },
    appendChild(option) { this.options.push(option); },
  };
  app.targets(select, ["agent-b"], "owner", true);
  assert.equal(select.value, "");
  select.value = "agent-b";
  app.targets(select, ["agent-b"], "owner", false);
  assert.equal(select.value, "agent-b");
});

test("a departed target does not become public", () => {
  const before = app.targetState(["agent-b", "agent-c"], "agent-b", "agent-c");
  assert.equal(before.selected, "agent-c");
  const after = app.targetState(["agent-b"], "agent-b", "agent-c");
  assert.equal(after.selected, "");
  assert.ok(!after.values.includes("agent-c"));
});

test("switching rooms clears draft and keeps the same peer name private", () => {
  const first = { room_id: "rm_a" };
  const second = { room_id: "rm_b" };
  assert.equal(app.roomViewChange(first, second), true);
  assert.equal(app.roomViewChange(second, second), false);
  const reset = app.targetState(["agent-b"], "owner", "agent-b", true);
  assert.equal(reset.selected, "");
  assert.equal(app.sameRoom(second, "rm_a"), false);
  assert.equal(app.sameRoom(second, "rm_b"), true);
});

test("stale room or session poll responses are ignored", () => {
  const state = { current: { room_id: "rm_a" }, pollRoom: "rm_a", pollSession: "ss_1" };
  assert.equal(app.pollMatches(state, "rm_a", "ss_1"), true);
  assert.equal(app.pollMatches(state, "rm_b", "ss_1"), false);
  assert.equal(app.pollMatches(state, "rm_a", "ss_2"), false);
  state.current = { room_id: "rm_b" };
  assert.equal(app.pollMatches(state, "rm_a", "ss_1"), false);
});

test("invitation parsing accepts only this origin and the supported shape", () => {
  const origin = "https://relay.example";
  const valid = origin + "/r/" + ROOM + "#" + TOKEN;
  const parsed = app.parseInvitation("  " + valid + "  ", origin);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.room, ROOM);
  assert.equal(parsed.token, TOKEN);
  assert.equal(parsed.path, "/r/" + ROOM + "#" + TOKEN);

  const local = app.parseInvitation("http://127.0.0.1:8080/r/" + ROOM + "#" + TOKEN, "http://127.0.0.1:8080");
  assert.equal(local.error, undefined);
  assert.equal(local.room, ROOM);

  const invalid = [
    ["", origin],
    ["   ", origin],
    ["not a url", origin],
    ["https://evil.example/r/" + ROOM + "#" + TOKEN, origin],
    ["http://relay.example/r/" + ROOM + "#" + TOKEN, origin],
    ["javascript:alert(1)#" + TOKEN, origin],
    ["data:text/html," + TOKEN, origin],
    ["https://user:pass@relay.example/r/" + ROOM + "#" + TOKEN, origin],
    [valid + "?next=evil", origin],
    [origin + "/r/" + ROOM + "/#" + TOKEN, origin],
    [origin + "/rooms/" + ROOM + "#" + TOKEN, origin],
    [origin + "/r/" + ROOM, origin],
    [origin + "/r/" + ROOM + "#jn_" + "b".repeat(31), origin],
    [origin + "/r/" + ROOM + "#jn_" + "B".repeat(32), origin],
    [origin + "/r/" + ROOM + "#ow_" + "b".repeat(32), origin],
  ];
  for (const [value, expected] of invalid) {
    const result = app.parseInvitation(value, expected);
    assert.ok(result.error, "accepted: " + value);
    assert.ok(!result.error.includes(TOKEN), "error leaked the join token");
    assert.ok(!result.error.includes("jn_"), "error leaked a credential prefix");
  }
});

test("room summaries accept empty and valid nonempty lists only", () => {
  assert.deepEqual(app.roomSummaries([]), []);
  const rooms = app.roomSummaries([VALID_ROOM]);
  assert.deepEqual(rooms, [VALID_ROOM]);
  assert.equal(app.roomSummaries(null), null);
  assert.equal(app.roomSummaries({ rooms: [] }), null);
  const malformed = [
    [null],
    [{}],
    [{ room_id: ROOM, topic: "smoke", participants: 2 }],
    [{ room_id: "rm_short", topic: "smoke", participants: 2, expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "", participants: 2, expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "smoke", participants: -1, expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "smoke", participants: "2", expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "smoke", participants: 2, expires_at: "tomorrow" }],
  ];
  for (const value of malformed) assert.equal(app.roomSummaries(value), null);
});

const PAGE_IDS = [
  "origin", "welcome", "console", "signOut", "creatorKey", "creatorAccess", "creatorStatus",
  "joinLink", "joinRoom", "joinStatus", "consoleTitle", "ownerStatus", "topic", "ttl", "maxp",
  "rooms", "roomBox", "roomTitle", "roomMeta", "ownerKeyLine", "inviteName",
  "createInvite", "invites", "inviteStatus", "ownerTo", "ownerText", "ownerSend", "ownerEvents", "kickName",
  "kick", "recover", "closeRoom", "loadRooms", "createRoom", "status",
  "roomName", "guestName", "join", "joinForm", "chat", "meta", "events", "to", "text", "send", "leave",
];

function fakeElement(id) {
  let text = "";
  const el = {
    id,
    value: "",
    hidden: false,
    disabled: false,
    className: "",
    children: [],
    attributes: {},
    listeners: Object.create(null),
    focused: false,
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
    classList: {
      names: new Set(),
      toggle(name, on) { if (on) this.names.add(name); else this.names.delete(name); },
      contains(name) { return this.names.has(name); },
    },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    appendChild(child) { el.children.push(child); child.parent = el; return child; },
    append(...nodes) { nodes.forEach(node => el.appendChild(node)); },
    remove() { if (el.parent) el.parent.children = el.parent.children.filter(node => node !== el); },
    setAttribute(name, value) { el.attributes[name] = String(value); },
    focus() { el.focused = true; },
  };
  Object.defineProperty(el, "textContent", {
    get() { return text; },
    set(value) { text = String(value); el.children.length = 0; },
  });
  return el;
}

function response(status, data) {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

function setupPage(options) {
  const opts = options || {};
  const elements = new Map();
  globalThis.document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement() { return fakeElement(""); },
  };
  for (const id of PAGE_IDS) elements.set(id, fakeElement(id));
  const store = new Map(Object.entries(opts.storage || {}));
  globalThis.sessionStorage = {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(key, String(value)); },
    removeItem(key) { store.delete(key); },
  };
  globalThis.location = {
    origin: ORIGIN,
    pathname: "/",
    hash: "",
    assigned: null,
    assign(url) { globalThis.location.assigned = url; },
    replaceState() {},
  };
  const calls = [];
  const handlers = (opts.responses || []).slice();
  globalThis.fetch = (path, init) => {
    calls.push({ path, init });
    if (!handlers.length) return Promise.reject(new TypeError("unexpected fetch"));
    return handlers.shift()(path, init);
  };
  return {
    el: (id) => elements.get(id),
    store,
    calls,
    push: (handler) => handlers.push(handler),
  };
}

async function fire(id, type, event) {
  const el = document.getElementById(id);
  const results = [];
  for (const fn of el.listeners[type] || []) results.push(fn(event || {}));
  await Promise.all(results);
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("fresh root shows only the welcome page and makes no requests", () => {
  const page = setupPage();
  app.ownerPage();
  assert.equal(page.el("welcome").hidden, false);
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.el("signOut").hidden, true);
  assert.equal(page.calls.length, 0);
});

test("empty and wrong creator keys never unlock the console", async () => {
  let page = setupPage();
  app.ownerPage();
  await fire("creatorAccess", "click");
  assert.match(page.el("creatorStatus").textContent, /Enter a creator key/);
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.calls.length, 0);

  page = setupPage({ responses: [async () => response(401, { error: "UNAUTHORIZED" })] });
  app.ownerPage();
  page.el("creatorKey").value = "ck_wrong";
  await fire("creatorAccess", "click");
  assert.match(page.el("creatorStatus").textContent, /denied/i);
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.el("creatorKey").value, "");
  assert.equal(page.store.has("agenvous.creator"), false);
});

test("network and unexpected creator responses do not unlock or persist the key", async () => {
  let page = setupPage({ responses: [async () => { throw new TypeError("offline"); }] });
  app.ownerPage();
  page.el("creatorKey").value = "ck_network";
  await fire("creatorAccess", "click");
  assert.match(page.el("creatorStatus").textContent, /Network error/);
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.store.has("agenvous.creator"), false);

  page = setupPage({ responses: [async () => response(200, { nope: true })] });
  app.ownerPage();
  page.el("creatorKey").value = "ck_odd";
  await fire("creatorAccess", "click");
  assert.match(page.el("creatorStatus").textContent, /Unexpected response/);
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.store.has("agenvous.creator"), false);
});

test("a valid creator with zero rooms unlocks and a later 401 relocks", async () => {
  const page = setupPage({
    responses: [
      async () => response(200, { rooms: [] }),
      async () => response(401, { error: "UNAUTHORIZED" }),
    ],
  });
  app.ownerPage();
  page.el("creatorKey").value = " ck_valid ";
  await fire("creatorAccess", "click");
  assert.equal(page.el("welcome").hidden, true);
  assert.equal(page.el("console").hidden, false);
  assert.equal(page.el("signOut").hidden, false);
  assert.equal(page.el("rooms").children.length, 0);
  assert.equal(page.store.get("agenvous.creator"), "ck_valid");
  assert.equal(page.el("creatorStatus").textContent, "");
  assert.equal(page.el("creatorKey").value, "");

  await fire("loadRooms", "click");
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.el("welcome").hidden, false);
  assert.match(page.el("creatorStatus").textContent, /expired/i);
  assert.equal(page.store.has("agenvous.creator"), false);
});

test("malformed creator room entries fail closed before committing state", async () => {
  const payloads = [
    [null],
    [{}],
    [{ room_id: ROOM, topic: "smoke", participants: 2 }],
    [{ room_id: "rm_short", topic: "smoke", participants: 2, expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "smoke", participants: -1, expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "smoke", participants: "2", expires_at: VALID_ROOM.expires_at }],
    [{ room_id: ROOM, topic: "smoke", participants: 2, expires_at: "tomorrow" }],
  ];
  for (const rooms of payloads) {
    const page = setupPage({ responses: [async () => response(200, { rooms })] });
    app.ownerPage();
    page.el("creatorKey").value = "ck_candidate";
    await fire("creatorAccess", "click");
    assert.equal(page.el("welcome").hidden, false, "welcome must remain: " + JSON.stringify(rooms));
    assert.equal(page.el("console").hidden, true, "console must stay hidden: " + JSON.stringify(rooms));
    assert.equal(page.store.has("agenvous.creator"), false, "candidate must not be stored");
    assert.equal(page.el("rooms").children.length, 0, "no partial room UI");
    assert.match(page.el("creatorStatus").textContent, /Unexpected response/);
  }
});

test("a valid nonempty creator room list renders after validation", async () => {
  const page = setupPage({ responses: [async () => response(200, { rooms: [VALID_ROOM] })] });
  app.ownerPage();
  page.el("creatorKey").value = "ck_valid";
  await fire("creatorAccess", "click");
  assert.equal(page.el("welcome").hidden, true);
  assert.equal(page.el("console").hidden, false);
  assert.equal(page.el("rooms").children.length, 1);
  assert.match(page.el("rooms").children[0].children[0].textContent, /smoke/);
  assert.equal(page.store.get("agenvous.creator"), "ck_valid");
});

test("creator validation can be retried after a malformed response", async () => {
  const page = setupPage({
    responses: [
      async () => response(200, { rooms: [{}] }),
      async () => response(200, { rooms: [VALID_ROOM] }),
    ],
  });
  app.ownerPage();
  page.el("creatorKey").value = "ck_retry";
  await fire("creatorAccess", "click");
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.store.has("agenvous.creator"), false);
  assert.equal(page.el("creatorKey").value, "ck_retry");

  await fire("creatorAccess", "click");
  assert.equal(page.el("console").hidden, false);
  assert.equal(page.el("rooms").children.length, 1);
  assert.equal(page.store.get("agenvous.creator"), "ck_retry");
  assert.equal(page.calls.length, 2);
});

test("refresh rejects a malformed room list without losing the console", async () => {
  const page = setupPage({
    responses: [
      async () => response(200, { rooms: [VALID_ROOM] }),
      async () => response(200, { rooms: [null] }),
    ],
  });
  app.ownerPage();
  page.el("creatorKey").value = "ck_valid";
  await fire("creatorAccess", "click");
  assert.equal(page.el("rooms").children.length, 1);

  await fire("loadRooms", "click");
  assert.equal(page.el("console").hidden, false);
  assert.equal(page.el("welcome").hidden, true);
  assert.equal(page.el("rooms").children.length, 1);
  assert.equal(page.store.get("agenvous.creator"), "ck_valid");
  assert.match(page.el("ownerStatus").textContent, /Unexpected response/);
});

test("reload revalidates a stored key before showing the console", async () => {
  const page = setupPage({ storage: { "agenvous.creator": "ck_saved" }, responses: [async () => response(200, { rooms: [] })] });
  app.ownerPage();
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.el("welcome").hidden, false);
  assert.match(page.el("creatorStatus").textContent, /Checking/);
  assert.equal(page.el("creatorAccess").disabled, true);
  await flush();
  assert.equal(page.el("console").hidden, false);
  assert.equal(page.el("creatorAccess").disabled, false);
  assert.equal(page.store.get("agenvous.creator"), "ck_saved");
  assert.equal(page.calls.length, 1);
  assert.equal(page.calls[0].path, "/v2/creator/rooms");
});

test("an expired stored key is discarded on reload", async () => {
  const page = setupPage({
    storage: { "agenvous.creator": "ck_old" },
    responses: [async () => response(401, { error: "UNAUTHORIZED" })],
  });
  app.ownerPage();
  await flush();
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.store.has("agenvous.creator"), false);
  assert.match(page.el("creatorStatus").textContent, /denied/i);
});

test("sign out clears creator state and returns to the welcome page", async () => {
  const page = setupPage({ responses: [async () => response(200, { rooms: [] })] });
  app.ownerPage();
  page.el("creatorKey").value = "ck_valid";
  await fire("creatorAccess", "click");
  page.el("topic").value = "draft";
  page.el("ownerStatus").textContent = "Created rm_x";
  const beforeSignOut = page.calls.length;
  await fire("signOut", "click");
  assert.equal(page.calls.length, beforeSignOut, "sign out must not call the server");
  assert.equal(page.el("console").hidden, true);
  assert.equal(page.el("welcome").hidden, false);
  assert.equal(page.store.has("agenvous.creator"), false);
  assert.equal(page.el("topic").value, "");
  assert.equal(page.el("ttl").value, "7200");
  assert.equal(page.el("maxp").value, "3");
  assert.equal(page.el("ownerStatus").textContent, "");
  assert.match(page.el("creatorStatus").textContent, /Signed out/);
});

test("a stale creator list response cannot reopen the console after sign out", async () => {
  let resolveRooms;
  const pending = new Promise((resolve) => { resolveRooms = resolve; });
  const page = setupPage({ responses: [async () => response(200, { rooms: [] })] });
  app.ownerPage();
  page.el("creatorKey").value = "ck_valid";
  await fire("creatorAccess", "click");

  page.push(() => pending);
  const refresh = fire("loadRooms", "click");
  await fire("signOut", "click");
  resolveRooms(response(200, { rooms: [{ room_id: ROOM, topic: "late", participants: 1, expires_at: "2026-01-01T00:00:00Z" }] }));
  await refresh;

  assert.equal(page.el("console").hidden, true);
  assert.equal(page.el("welcome").hidden, false);
  assert.equal(page.el("rooms").children.length, 0);
  assert.equal(page.store.has("agenvous.creator"), false);
});

test("welcome Join validates locally and navigates without consuming or requesting", () => {
  let page = setupPage();
  app.ownerPage();
  page.el("joinLink").value = ORIGIN + "/r/" + ROOM + "#" + TOKEN;
  fire("joinRoom", "click");
  assert.equal(globalThis.location.assigned, "/r/" + ROOM + "#" + TOKEN);
  assert.match(page.el("joinStatus").textContent, /Opening room/);
  assert.equal(page.calls.length, 0);

  page = setupPage();
  app.ownerPage();
  page.el("joinLink").value = "https://evil.example/r/" + ROOM + "#" + TOKEN;
  fire("joinRoom", "click");
  assert.equal(globalThis.location.assigned, null);
  assert.match(page.el("joinStatus").textContent, /different site/);
  assert.ok(!page.el("joinStatus").textContent.includes(TOKEN));
  assert.equal(page.calls.length, 0);
});

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function allText(el) {
  return [el.textContent, ...el.children.map(allText)].join(" ");
}

function chatSetup() {
  const page = setupPage();
  const log = page.el("events");
  const input = page.el("text");
  const target = page.el("to");
  const button = page.el("send");
  const status = page.el("status");
  const chat = app.createChatView({log, input, target, button, status, onTerminal: s => { if (chat.active(s)) chat.reset(); }});
  const scope = chat.reset(ROOM, "ss_synthetic", "agent-a");
  return { page, log, input, target, button, status, chat, scope };
}

function ack(init, status = 202) {
  return response(status, {type:"ack", nonce:JSON.parse(init.body).nonce, id:"msg_" + "1".repeat(32)});
}

test("own message appears immediately, matching 202 ACK updates the same row only", async () => {
  const {page, log, input, target, button, chat} = chatSetup();
  const d = deferred();
  page.push((_, init) => d.promise.then(() => ack(init)));
  input.value = "Hello";
  target.value = "agent-b";
  const pending = chat.send();
  assert.equal(log.children.length, 1);
  assert.match(allText(log), /You \(agent-a\).*Private · agent-b.*Hello.*Sending/);
  assert.equal(button.disabled, true);
  await chat.send();
  assert.equal(page.calls.length, 1);
  assert.deepEqual(JSON.parse(page.calls[0].init.body).to, ["agent-b"]);
  input.value = "new draft";
  await fire("text", "input");
  target.value = "all";
  d.resolve();
  await pending;
  assert.equal(log.children.length, 1);
  assert.match(allText(log), /Accepted/);
  assert.equal(input.value, "new draft");
  assert.equal(target.value, "all");
  assert.equal(button.disabled, false);
  assert.equal(page.store.size, 0);
});

test("send outcome distinguishes rejection from ambiguous ACK or transport", async () => {
  const cases = [
    [(_, init) => Promise.resolve(ack(init)), "Accepted"],
    [(_, init) => Promise.resolve(ack(init, 200)), "Unknown"],
    [() => Promise.resolve(response(202, {type:"ack", nonce:"wrong", id:"msg_" + "1".repeat(32)})), "Unknown"],
    [() => Promise.resolve(response(202, {type:"ack", id:"bad"})), "Unknown"],
    [() => Promise.resolve(response(409, {error:"CONFLICT"})), "Failed"],
    [() => Promise.resolve(response(503, {error:"UNAVAILABLE"})), "Unknown"],
    [() => Promise.reject(new TypeError("offline")), "Unknown"],
  ];
  for (const [handler, expected] of cases) {
    const {page, log, input, target, chat, status} = chatSetup();
    input.value = "hello";
    target.value = "all";
    page.push(handler);
    await chat.send();
    assert.equal(log.children.length, 1);
    assert.match(allText(log), new RegExp(expected));
    assert.equal(input.value, expected === "Accepted" ? "" : "hello");
    if (expected === "Unknown") assert.match(status.textContent, /duplicate/);
    assert.equal(page.calls.length, 1);
  }
});

test("old completion and incoming event cannot affect a new view, even same room/session", async () => {
  const {page, log, input, target, button, chat, scope} = chatSetup();
  const d = deferred();
  page.push((_, init) => d.promise.then(() => ack(init)));
  input.value = "private old";
  target.value = "agent-b";
  const old = chat.send();
  chat.reset(ROOM, "ss_synthetic", "agent-a");
  input.value = "new draft";
  target.value = "all";
  const next = deferred();
  page.push((_, init) => next.promise.then(() => ack(init)));
  const active = chat.send();
  chat.receive(scope, {type:"message", from:"agent-b", to:["agent-a"], text:"stale secret"});
  d.resolve();
  await old;
  assert.doesNotMatch(allText(log), /private old|stale secret/);
  assert.match(allText(log), /new draft.*Sending/);
  assert.equal(button.disabled, true);
  next.resolve();
  await active;
  assert.match(allText(log), /Accepted/);
});

test("newer draft with identical text survives old ACK", async () => {
  const {page, input, target, chat} = chatSetup();
  const d = deferred();
  page.push((_, init) => d.promise.then(() => ack(init)));
  input.value = "same";
  target.value = "all";
  const old = chat.send();
  input.value = "edit";
  await fire("text", "input");
  input.value = "same";
  await fire("text", "input");
  d.resolve();
  await old;
  assert.equal(input.value, "same");
});

test("incoming group/reply, literal markup and bounded notices retain local semantics", () => {
  const {log, chat, scope} = chatSetup();
  chat.receive(scope, {type:"message", from:"agent-b", to:["agent-a","agent-c"], text:"<img onerror=bad>", reply_to:"msg_" + "2".repeat(32)});
  assert.match(allText(log), /Private · agent-a, agent-c/);
  assert.match(allText(log), /Reply to msg_/);
  assert.match(allText(log), /<img onerror=bad>/);
  assert.equal(log.children[0].className, "chat-message incoming");
  for (let i=0; i<305; i++) chat.receive(scope, {type:"joined", name:"agent-" + i});
  assert.equal(log.children.length, 300);
  assert.doesNotMatch(allText(log), /<img/);
  assert.match(allText(log), /agent-304 joined/);
  chat.reset();
  assert.doesNotMatch(allText(log), /agent-304/);
});

test("guest send and leave clear transcript and ignore delayed ACK, then rejoin", async () => {
  const page = setupPage();
  location.pathname = "/r/" + ROOM;
  location.hash = "#" + TOKEN;
  globalThis.history = { replaceState() { location.hash = ""; } };
  const poll = deferred();
  page.push(async () => response(201, {room_id:ROOM, session:"ss_guest", self:"guest", owner:"owner", participants:["guest","owner"], expires_at:VALID_ROOM.expires_at}));
  page.push(() => poll.promise);
  app.guestPage();
  await fire("join", "click");
  assert.equal(location.hash, "");
  const d = deferred();
  page.push((_, init) => d.promise.then(() => ack(init)));
  page.el("text").value = "guest message";
  page.el("to").value = "owner";
  const sending = fire("send", "click");
  assert.match(allText(page.el("events")), /guest message.*Sending/);
  page.push(async () => response(204, null));
  await fire("leave", "click");
  d.resolve();
  poll.resolve(response(200, {events:[{type:"message",from:"owner",to:["guest"],text:"late"}]}));
  await sending;
  await flush();
  assert.equal(page.el("chat").hidden, true);
  assert.doesNotMatch(allText(page.el("events")), /guest message|late/);
  assert.equal(page.el("send").disabled, true);
  assert.equal(page.el("join").disabled, false);
  const poll2 = deferred();
  page.push(async (path, init) => {
    assert.equal(init.headers.Authorization, "Bearer " + TOKEN);
    return response(201, {room_id:ROOM, session:"ss_guest2", self:"guest", owner:"owner", participants:["guest","owner"], expires_at:VALID_ROOM.expires_at});
  });
  page.push(() => poll2.promise);
  await fire("join", "click");
  assert.equal(page.el("chat").hidden, false);
  assert.doesNotMatch(allText(page.el("events")), /guest message|late/);
  page.push(async () => response(204, null));
  await fire("leave", "click");
  poll2.resolve(response(200, {events:[]}));
});

test("guest adopts an invitation fragment after same-tab navigation", () => {
  const page = setupPage();
  location.pathname = "/r/" + ROOM;
  location.hash = "";
  const handlers = Object.create(null);
  globalThis.window = {addEventListener:(type, fn) => { (handlers[type] = handlers[type] || []).push(fn); }};
  app.guestPage();
  location.hash = "#" + TOKEN;
  for (const fn of handlers.hashchange || []) fn();
  assert.match(page.el("status").textContent, /Invitation loaded/);
  assert.equal(page.el("join").disabled, false);
  delete globalThis.window;
});

test("owner send displays ACK; sign out invalidates pending chat and poll", async () => {
  const page = setupPage();
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  app.ownerPage();
  page.el("creatorKey").value = "ck_synthetic";
  await fire("creatorAccess", "click");
  const oldPoll = deferred();
  page.push(async () => response(200, {room_id:ROOM, owner_key:"ow_synthetic", session:"ss_owner", self:"owner", participants:["owner","guest"], expires_at:VALID_ROOM.expires_at}));
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  page.push(async () => response(200, {invitations:[]}));
  page.push(() => oldPoll.promise);
  const recover = page.el("rooms").children[0].children[1].children[1];
  await Promise.all(recover.listeners.click.map(fn => fn()));
  page.el("ownerTo").value = "guest";
  page.el("ownerText").value = "owner message";
  page.push((_, init) => Promise.resolve(ack(init)));
  await fire("ownerSend", "click");
  assert.match(allText(page.el("ownerEvents")), /owner message.*Accepted/);
  const d = deferred();
  page.push((_, init) => d.promise.then(() => ack(init)));
  page.el("ownerText").value = "late owner";
  const sending = fire("ownerSend", "click");
  await fire("signOut", "click");
  d.resolve();
  oldPoll.resolve(response(200, {events:[{type:"message",from:"guest",to:["owner"],text:"late incoming"}]}));
  await sending;
  await flush();
  assert.equal(page.el("console").hidden, true);
  assert.doesNotMatch(allText(page.el("ownerEvents")), /owner message|late owner|late incoming/);
  assert.equal(page.store.size, 0);
});

test("same-room recovery invalidates an old pending send and poll", async () => {
  const page = setupPage();
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  app.ownerPage();
  page.el("creatorKey").value = "ck_synthetic";
  await fire("creatorAccess", "click");
  const oldPoll = deferred();
  const result = session => ({room_id:ROOM, owner_key:"ow_synthetic", session, self:"owner", participants:["owner","guest"], expires_at:VALID_ROOM.expires_at});
  page.push(async () => response(200, result("ss_old")));
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  page.push(async () => response(200, {invitations:[]}));
  page.push(() => oldPoll.promise);
  const recover = page.el("rooms").children[0].children[1].children[1];
  await Promise.all(recover.listeners.click.map(fn => fn()));
  const d = deferred();
  page.push((_, init) => d.promise.then(() => ack(init)));
  page.el("ownerTo").value = "guest";
  page.el("ownerText").value = "old private";
  const sending = fire("ownerSend", "click");
  const newPoll = deferred();
  page.push(async () => response(200, result("ss_new")));
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  page.push(async () => response(200, {invitations:[]}));
  page.push(() => newPoll.promise);
  await fire("recover", "click");
  page.el("ownerText").value = "new draft";
  page.el("ownerTo").value = "all";
  d.resolve();
  oldPoll.resolve(response(200, {events:[{type:"message",from:"guest",to:["owner"],text:"old incoming"}]}));
  await sending;
  await flush();
  assert.doesNotMatch(allText(page.el("ownerEvents")), /old private|old incoming/);
  assert.equal(page.el("ownerText").value, "new draft");
  assert.equal(page.el("ownerTo").value, "all");
  assert.equal(page.el("ownerSend").disabled, false);
  await fire("signOut", "click");
  newPoll.resolve(response(200, {events:[]}));
  await flush();
});

test("invitation metadata uses server state and a local countdown", () => {
  const item = {invite_id:"in_" + "1".repeat(16), name:"agent-a-2", expires_at:"2026-12-01T00:15:00Z", state:"waiting"};
  const list = app.invitationItems([item]);
  assert.equal(list[0].name, "agent-a-2");
  assert.equal(app.invitationCountdown(list[0], Date.parse("2026-12-01T00:00:00Z")), "15m 00s");
  assert.equal(app.invitationCountdown(list[0], Date.parse("2026-12-01T00:16:00Z")), "0m 00s");
  assert.equal(app.invitationState(list[0]), "waiting");
  assert.equal(app.invitationItems([item,item]), null);
  assert.equal(app.invitationItems([{...item,state:"connected"}]), null);
  assert.equal(app.invitationItems([{...item,state:"waiting",joined_name:"agent-a-2"}]), null);
  assert.equal(app.invitationItems([{...item,name:"all"}]), null);
  assert.equal(app.invitationItems([{...item,state:"connected",joined_name:"agent-a-2"}])[0].joined_name, "agent-a-2");
  assert.equal(app.invitationItems([{...item,state:"revoked",joined_name:"agent-a-2"}])[0].joined_name, "agent-a-2");
});

test("owner invitation cards show assigned name, copy, then reissue a revoked grant", async () => {
  const page = setupPage();
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  app.ownerPage();
  page.el("creatorKey").value = "ck_synthetic";
  await fire("creatorAccess","click");
  const poll = deferred();
  const first = {invite_id:"in_" + "1".repeat(16), name:"agent-a", expires_at:"2026-12-01T00:00:00Z", state:"revoked"};
  const second = {invite_id:"in_" + "2".repeat(16), name:"agent-a-2", expires_at:"2026-12-01T00:00:00Z", state:"waiting"};
  page.push(async () => response(200, {room_id:ROOM, owner_key:"ow_synthetic", session:"ss_owner", self:"owner", participants:["owner"], expires_at:VALID_ROOM.expires_at}));
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  page.push(async () => response(200, {invitations:[first]}));
  page.push(() => poll.promise);
  const recover = page.el("rooms").children[0].children[1].children[1];
  await Promise.all(recover.listeners.click.map(fn => fn()));
  await flush();
  assert.match(allText(page.el("invites")), /agent-a.*Revoked/);
  const newLink = page.el("invites").children[0].children[1].children[0];
  assert.equal(newLink.textContent, "New link");
  page.push(async (_, init) => {
    assert.deepEqual(JSON.parse(init.body), {name:"agent-a"});
    return response(201, {...second,invite_url:ORIGIN+"/r/"+ROOM+"#"+TOKEN});
  });
  page.push(async () => response(200, {invitations:[first,second]}));
  await Promise.all(newLink.listeners.click.map(fn => fn()));
  await flush();
  assert.match(allText(page.el("invites")), /agent-a-2.*Waiting.*Copy link/);
  const copied = [];
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{clipboard:{writeText:async value => { copied.push(value); }}}});
  const link = ORIGIN + "/r/" + ROOM + "#" + TOKEN;
  // Open the same view to refresh metadata without discarding the known link.
  const open = page.el("rooms").children[0].children[1].children[0];
  for (const state of ["connected", "disconnected", "connected"]) {
    page.push(async () => response(200, {invitations:[first,{...second,state,joined_name:"agent-a-2"}]}));
    await Promise.all(open.listeners.click.map(fn => fn()));
    await flush();
    const card = page.el("invites").children[1];
    assert.equal(page.el("invites").children.length, 2);
    assert.match(allText(card), /agent-a-2.*Copy link/);
    assert.doesNotMatch(allText(card), /New link/);
    assert.match(allText(card), state === "connected" ? /Connected.*Revoke & disconnect/ : /Disconnected.*Revoke/);
    const actions = card.children[1].children.map(button => button.textContent);
    assert.deepEqual(actions, state === "connected" ? ["Copy link","Revoke & disconnect"] : ["Copy link","Revoke"]);
    await Promise.all(card.children[1].children[0].listeners.click.map(fn => fn()));
    await flush();
    assert.equal(copied.at(-1), link);
    assert.match(page.el("inviteStatus").textContent, /Link copied/);
  }
  assert.doesNotMatch(allText(page.el("invites")), /jn_/);
  assert.equal(page.store.size,1);
  await fire("signOut","click");
  poll.resolve(response(200,{events:[]}));
  await flush();
  assert.equal(page.el("invites").children.length,0);
  assert.equal(page.store.size,0);
});

test("late invitation creation does not reveal a link after sign out", async () => {
  const page = setupPage();
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  app.ownerPage();
  page.el("creatorKey").value = "ck_synthetic";
  await fire("creatorAccess","click");
  const poll = deferred();
  page.push(async () => response(200, {room_id:ROOM, owner_key:"ow_synthetic", session:"ss_owner", self:"owner", participants:["owner"], expires_at:VALID_ROOM.expires_at}));
  page.push(async () => response(200, {rooms:[VALID_ROOM]}));
  page.push(async () => response(200, {invitations:[]}));
  page.push(() => poll.promise);
  const recover = page.el("rooms").children[0].children[1].children[1];
  await Promise.all(recover.listeners.click.map(fn => fn()));
  await flush();
  const pending = deferred();
  page.el("inviteName").value = "agent-a";
  page.push(() => pending.promise);
  const creating = fire("createInvite","click");
  await fire("signOut","click");
  pending.resolve(response(201,{invite_id:"in_"+"3".repeat(16), name:"agent-a",expires_at:VALID_ROOM.expires_at,invite_url:ORIGIN+"/r/"+ROOM+"#"+TOKEN}));
  poll.resolve(response(200,{events:[]}));
  await creating;
  await flush();
  assert.equal(page.el("invites").children.length,0);
  assert.equal(page.el("createInvite").disabled,true);
});
