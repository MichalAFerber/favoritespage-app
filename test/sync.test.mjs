// A device must never cost a person their favorites. Runs the page's own main
// <script> on stand-in devices that share one stand-in KV behind the real
// Worker (favorites/worker.js), with the clock under test control. Nothing is
// sent. No dependencies: `node --test`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import worker from "../favorites/worker.js";

const html = readFileSync(new URL("../favorites/public/index.html", import.meta.url), "utf8");
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
const ORIGIN = "https://app.favoritespage.us";
const KEY = "KEY1-KEY1-KEY1-KEY1";
let calls = 0; // requests still being answered
const settle = async () => {
  for (let quiet = 0; quiet < 5; quiet = calls ? 0 : quiet + 1) await new Promise(setImmediate);
};

function element() {
  const on = {};
  const classes = new Set();
  const el = {
    value: "", textContent: "", hidden: false, dataset: {}, style: {}, files: [], children: [], className: "",
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle: (c, v) => (v ? classes.add(c) : classes.delete(c)),
    },
    addEventListener: (type, fn) => (on[type] ||= []).push(fn),
    fire: async (type, event = {}) => { for (const fn of on[type] || []) await fn({ preventDefault() {}, ...event }); },
    replaceChildren: (...c) => { el.children = c; },
    appendChild: (c) => { el.children.push(c); },
    showModal() {}, close() {}, focus() {}, blur() {}, click() {}, setCustomValidity() {}, reportValidity: () => true,
  };
  return el;
}

// One person's server: `docs` holds what each userId has stored.
function server() {
  const kv = new Map([["token:" + createHash("sha256").update(KEY).digest("hex"), "u1"]]);
  const s = {
    kv, puts: 0, stale: null, down: false,
    get doc() { return JSON.parse(kv.get("state:u1") ?? "null"); },
    set doc(d) { kv.set("state:u1", JSON.stringify(d)); },
    names: () => s.doc && s.doc.shortcuts.map((x) => x.name),
    env: { SHORTCUTS_KV: {
      get: async (k) => (s.stale && k.startsWith("state:") ? JSON.stringify(s.stale) : kv.get(k)) ?? null,
      put: async (k, v) => { s.puts++; kv.set(k, v); },
    } },
  };
  return s;
}

const doc = (names, updatedAt, settings = {}) => ({
  shortcuts: names.map((name) => ({ id: "id_" + name, name, url: `https://${name.toLowerCase()}.example/` })),
  settings: { theme: "dark", ...settings },
  updatedAt,
});

// Two pages with the same `disk` are two tabs of one browser.
function open(srv, disk = { data: new Map(), tabs: [] }) {
  const els = {};
  const $ = (id) => (els[id] ||= element());
  const on = {};
  const timers = new Map();
  let timerId = 0;
  const tab = { on };
  const document = {
    title: "Favorites", visibilityState: "visible", body: element(), documentElement: element(),
    getElementById: $, createElement: element,
    querySelector: (s) => (s === ".tile.lifted" && tab.dragging ? element() : null),
    addEventListener: (type, fn) => (on[type] ||= []).push(fn),
  };
  const write = (key, value) => {
    if (value === null) disk.data.delete(key); else disk.data.set(key, String(value));
    for (const other of disk.tabs) if (other !== tab) for (const fn of other.on.storage || []) fn({ key });
  };
  const page = vm.createContext({
    document, URL, URLSearchParams, Blob, console,
    location: { origin: ORIGIN, search: "", pathname: "/", reload() {} },
    localStorage: {
      getItem: (k) => disk.data.get(k) ?? null,
      setItem: (k, v) => write(k, v),
      removeItem: (k) => write(k, null),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (type, fn) => (on[type] ||= []).push(fn),
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; },
    clearTimeout: (id) => timers.delete(id),
    fetch: async (url, init = {}) => {
      if (srv.down) throw new Error("offline");
      calls++;
      try { return await worker.fetch(new Request(url, init), srv.env, null); } finally { calls--; }
    },
  });
  page.window = page;
  disk.tabs.push(tab);
  vm.runInContext(script, page);
  const device = {
    disk, $,
    names: () => JSON.parse(disk.data.get("favorites:state") ?? '{"shortcuts":[]}').shortcuts.map((s) => s.name),
    shown: () => $("grid").children.map((t) => t.children[1].textContent),
    state: () => JSON.parse(disk.data.get("favorites:state")),
    toast: () => $("toast").textContent,
    // Every pending timer, until none is left: the save delay, not real time.
    run: async () => {
      await settle();
      for (let i = 0; i < 9 && timers.size; i++) {
        const due = [...timers.values()];
        timers.clear();
        due.forEach((fn) => fn());
        await settle();
      }
    },
    add: async (name, url = `https://${name.toLowerCase()}.example/`) => {
      await $("addBtn").fire("click");
      $("editName").value = name;
      $("editUrl").value = url;
      await $("editForm").fire("submit");
    },
    remove: async (name) => {
      const sc = device.state().shortcuts.find((s) => s.name === name);
      vm.runInContext(`openEditDialog(state.shortcuts.find((s) => s.id === ${JSON.stringify(sc.id)}))`, page);
      await $("deleteBtn").fire("click");
      await $("deleteBtn").fire("click");
    },
    rename: async (from, to) => {
      const sc = device.state().shortcuts.find((s) => s.name === from);
      vm.runInContext(`openEditDialog(state.shortcuts.find((s) => s.id === ${JSON.stringify(sc.id)}))`, page);
      $("editName").value = to;
      await $("editForm").fire("submit");
    },
    drag: (on) => { tab.dragging = on; },
    reorder: (names) => {
      const ids = names.map((n) => device.state().shortcuts.find((s) => s.name === n).id);
      $("grid").children = ids.map((id) => ({ dataset: { id } }));
      vm.runInContext("commitGridOrder()", page);
    },
    save: async (fields) => {
      await $("settingsBtn").fire("click");
      for (const [id, value] of Object.entries(fields)) $(id).value = value;
      await $("settingsSave").fire("click");
    },
    imports: async (text) => {
      $("importFile").files = [{ text: async () => text }];
      await $("importFile").fire("change");
    },
    look: async () => { for (const fn of on.visibilitychange || []) fn(); await device.run(); },
    reopen: () => { disk.tabs.splice(disk.tabs.indexOf(tab), 1); return open(srv, disk); },
  };
  return device;
}

async function synced(srv) {
  const d = open(srv);
  await d.save({ setToken: KEY });
  await d.run();
  return d;
}

test("a new device that gets the key and a new theme in one Save keeps the server's favorites", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000, { bgColor: "#123456" });
  const d = open(srv);
  await d.save({ setToken: KEY, setTheme: "light" });
  await d.run();
  assert.deepEqual(d.names(), ["Mail", "Bank"]);
  assert.deepEqual(srv.names(), ["Mail", "Bank"]);
  assert.equal(srv.doc.settings.theme, "light", "the theme just chosen was lost");
  assert.equal(srv.doc.settings.bgColor, "#123456", "a setting nobody touched here was lost");
});

test("a device never writes with a key before it has read with it", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  srv.down = true;
  const d = open(srv);
  await d.save({ setToken: KEY, setTheme: "light" });
  await d.run();
  await d.add("Here");
  await d.run();
  srv.down = false;
  const again = d.reopen();
  await again.run();
  assert.deepEqual(srv.names(), ["Mail", "Bank", "Here"]);
});

for (const [when, updatedAt] of [["older", 1000], ["newer", 9e12]]) {
  test(`favorites on both sides are all kept when the server's are ${when}`, async () => {
    const srv = server();
    srv.doc = doc(["Mail", "Bank"], updatedAt);
    const d = open(srv);
    await d.add("Laptop only");
    await d.save({ setToken: KEY });
    await d.run();
    assert.deepEqual(d.names().sort(), ["Bank", "Laptop only", "Mail"]);
    assert.deepEqual(srv.names().sort(), ["Bank", "Laptop only", "Mail"]);
    assert.ok(srv.doc.updatedAt > updatedAt, "an old version of the page would ignore this document");
    assert.equal(d.toast(), "Added 1 shortcut from this device to your synced favorites");
  });
}

test("the same favorite on both sides is kept once, and nothing is written for it", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const d = open(srv);
  await d.add("Mail");
  await d.save({ setToken: KEY });
  await d.run();
  assert.deepEqual(d.names(), ["Mail", "Bank"]);
  assert.equal(srv.puts, 0);
  assert.equal(d.toast(), "");
});

test("a device's favorites start an empty account", async () => {
  const srv = server();
  const d = open(srv);
  await d.add("Mail");
  await d.save({ setToken: KEY });
  await d.run();
  assert.deepEqual(srv.names(), ["Mail"]);
  assert.equal(d.toast(), "");
});

test("a new key over an ended one works at once", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const d = open(srv);
  await d.save({ setToken: "OLD1-OLD1-OLD1-OLD1" });
  await d.run();
  assert.equal(d.$("syncStatus").textContent, "Pull failed (HTTP 401).");
  await d.save({ setToken: KEY });
  await d.run();
  assert.deepEqual(d.shown(), ["Mail"]);
  assert.equal(d.$("syncStatus").textContent, "Synced.");
});

test("nothing is written when nothing changed", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  let d = await synced(srv);
  for (let i = 0; i < 3; i++) { d = d.reopen(); await d.run(); await d.look(); }
  await d.save({ setToken: KEY });
  await d.run();
  assert.equal(srv.puts, 0);
  await d.add("Bank");
  await d.run();
  assert.equal(srv.puts, 1);
  await d.look();
  assert.equal(srv.puts, 1);
});

test("an old copy from the server neither replaces a newer one nor is written back", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const d = await synced(srv);
  srv.stale = srv.doc;
  srv.doc = doc(["Mail", "From the phone"], 2000);
  await d.look();
  assert.deepEqual(srv.names(), ["Mail", "From the phone"]);
  srv.stale = null;
  await d.look();
  srv.stale = doc(["Mail"], 1000);
  await d.look();
  assert.deepEqual(d.names(), ["Mail", "From the phone"]);
});

test("a device that synced with an older version of the page carries on", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 2000);
  const disk = { data: new Map([
    ["favorites:sync", JSON.stringify({ token: KEY })],
    ["favorites:state", JSON.stringify(doc(["Mail", "Deleted on the phone"], 1000))],
  ]), tabs: [] };
  const d = open(srv, disk);
  await d.run();
  assert.deepEqual(d.names(), ["Mail"]);
  assert.equal(srv.puts, 0);
  assert.deepEqual(Object.keys(srv.doc).sort(), ["settings", "shortcuts", "updatedAt"]);
});

test("an edit after the key ended stays on the device and says so", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const d = await synced(srv);
  for (const k of srv.kv.keys()) if (k.startsWith("token:")) srv.kv.delete(k);
  await d.add("After");
  await d.run();
  assert.deepEqual(d.names(), ["Mail", "After"]);
  assert.equal(d.toast(), "Push failed");
  assert.equal(d.$("syncStatus").textContent, "Push failed (HTTP 401).");
});

test("the first edit after a read is sent, in place or not", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const d = await synced(srv);
  await d.rename("Bank", "My bank");
  await d.run();
  assert.deepEqual(srv.names(), ["Mail", "My bank"]);
  await d.remove("Mail");
  await d.run();
  assert.deepEqual(srv.names(), ["My bank"]);
});

test("two tabs without a key keep each other's edits", async () => {
  const srv = server();
  const a = open(srv);
  const b = open(srv, a.disk);
  await a.add("From tab one");
  assert.deepEqual(b.shown(), ["From tab one"]);
  await b.add("From tab two");
  await a.remove("From tab one");
  assert.deepEqual(a.names(), ["From tab two"]);
  assert.deepEqual(b.shown(), ["From tab two"]);
});

test("a tab that missed the news while frozen catches up when it is shown", async () => {
  const srv = server();
  const a = open(srv);
  const b = open(srv, a.disk);
  a.disk.tabs.pop();
  await a.add("Meanwhile");
  assert.deepEqual(b.shown(), []);
  await b.look();
  await b.add("Later");
  assert.deepEqual(b.names(), ["Meanwhile", "Later"]);
});

test("a key entered in one tab reaches the other, and both write one document", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const a = open(srv);
  const b = open(srv, a.disk);
  await a.save({ setToken: KEY });
  await a.run();
  await b.add("Two");
  await b.run();
  await a.add("Three");
  await a.run();
  assert.deepEqual(srv.names(), ["Mail", "Two", "Three"]);
  assert.equal(srv.puts, 2);
});

test("two devices left open keep each other's adds, edits, deletes, and settings", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank", "News"], 1000);
  const laptop = await synced(srv);
  const phone = await synced(srv);
  await phone.add("Phone");
  await phone.remove("News");
  await phone.save({ setTheme: "light" });
  await phone.run();
  await laptop.rename("Bank", "My bank");
  await laptop.add("Laptop");
  await laptop.save({ setBgColor: "#abcdef" });
  await laptop.run();
  assert.deepEqual(srv.names(), ["Mail", "My bank", "Phone", "Laptop"]);
  assert.deepEqual([srv.doc.settings.theme, srv.doc.settings.bgColor], ["light", "#abcdef"]);
  assert.deepEqual(laptop.names(), srv.names());
  assert.equal(laptop.toast(), "", "an ordinary sync says nothing");
  await phone.look();
  assert.deepEqual(phone.names(), srv.names());
});

test("an edit made offline survives newer edits from another device", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const laptop = await synced(srv);
  const phone = await synced(srv);
  srv.down = true;
  await laptop.add("On the plane");
  await laptop.run();
  srv.down = false;
  await phone.add("Phone");
  await phone.run();
  const later = laptop.reopen();
  await later.run();
  assert.deepEqual(srv.names(), ["Mail", "Phone", "On the plane"]);
});

test("a shortcut edited here outlives its deletion elsewhere", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const laptop = await synced(srv);
  const phone = await synced(srv);
  await phone.remove("Bank");
  await phone.run();
  await laptop.rename("Bank", "My bank");
  await laptop.run();
  assert.deepEqual(srv.names().sort(), ["Mail", "My bank"]);
});

test("a rearranged page keeps its order and the other side's addition", async () => {
  const srv = server();
  srv.doc = doc(["A", "B", "C"], 1000);
  const laptop = await synced(srv);
  const phone = await synced(srv);
  await phone.add("D");
  await phone.run();
  laptop.reorder(["C", "A", "B"]);
  await laptop.run();
  assert.deepEqual(srv.names(), ["C", "A", "B", "D"]);
});

test("shortcuts without an id, or with the same one, are all kept", async () => {
  const srv = server();
  const odd = doc(["A", "B", "C"], 1000);
  delete odd.shortcuts[0].id;
  odd.shortcuts[2].id = odd.shortcuts[1].id;
  srv.doc = odd;
  const laptop = await synced(srv);
  const phone = await synced(srv);
  await phone.add("D");
  await phone.run();
  await laptop.add("E");
  await laptop.run();
  assert.deepEqual(srv.names(), ["A", "B", "C", "D", "E"]);
});

test("an import refuses every address that is not a web or file address, and says how many", async () => {
  const d = open(server());
  const bad = ["javascript:alert(1)", " javascript:alert(1)", "JAVASCRIPT://x/%0aalert(1)", "java\nscript:alert(1)",
    "data:text/html,x", "vbscript:x", "blob:https://x.example/1", "x.example"];
  await d.imports(JSON.stringify({ shortcuts: [
    { name: "Web", url: "https://web.example/" }, { name: "Home server", url: "HTTP://nas.example/" },
    { name: "Taxes", url: "file:///home/sam/taxes" }, ...bad.map((url, i) => ({ name: "Bad " + i, url })),
  ] }));
  assert.deepEqual(d.names(), ["Web", "Home server", "Taxes"]);
  assert.equal(d.toast(), "Imported 3 shortcuts (8 skipped: not a web or file address)");
  await d.imports(JSON.stringify([{ name: "Web", url: "https://web.example/" }]));
  assert.equal(d.toast(), "Imported 0 shortcuts (1 already present)");
  await d.imports(JSON.stringify([{ name: "Web", url: "https://web.example/" }, { name: "Bad", url: "javascript:1" }]));
  assert.equal(d.toast(), "Imported 0 shortcuts (1 already present, 1 skipped: not a web or file address)");
});

test("a drag held while another tab adds a favorite is not redrawn, and drops without losing it", async () => {
  const a = open(server());
  await a.add("One");
  await a.add("Two");
  const b = open(server(), a.disk);
  a.drag(true);
  await b.add("Three");
  assert.deepEqual(a.shown(), ["One", "Two"]);
  a.drag(false);
  a.reorder(["Two", "One"]);
  assert.deepEqual(a.names(), ["Two", "One", "Three"]);
});

test("a drag held while the server answers is not redrawn, and what it brought comes after", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const d = open(srv);
  await d.save({ setToken: KEY });
  await d.run();
  srv.doc = doc(["Mail", "Bank", "Phone"], 2000);
  d.drag(true);
  await d.look();
  assert.deepEqual(d.shown(), ["Bank", "Mail"]);
  d.drag(false);
  await d.run();
  assert.deepEqual(d.shown(), ["Bank", "Mail", "Phone"]);
});
