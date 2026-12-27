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
const script = mainScript(html);
const ORIGIN = "https://app.favoritespage.us";
const KEY = "KEY1-KEY1-KEY1-KEY1";
function mainScript(page) { return [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1]; }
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
    kv, puts: 0, stale: null, down: false, hangs: false, loseAnswer: false,
    now: () => Date.now() + s.later, later: 0, // move the clock with `later`
    get doc() { return JSON.parse(kv.get("state:u1") ?? "null"); },
    set doc(d) { kv.set("state:u1", JSON.stringify(d)); },
    names: () => s.doc && s.doc.shortcuts.map((x) => x.name),
    // Each Cloudflare location keeps what it read, a miss too, for a minute.
    at: (place) => {
      const cache = (places[place] ||= new Map());
      const read = (k) => (s.stale && k.startsWith("state:") ? JSON.stringify(s.stale) : kv.get(k)) ?? null;
      const keep = (k, value) => { cache.set(k, { value, until: s.now() + 60000 }); return value; };
      return { SHORTCUTS_KV: {
        get: async (k) => (place && cache.get(k)?.until > s.now() ? cache.get(k).value : keep(k, read(k))),
        put: async (k, v) => { s.puts++; kv.set(k, v); keep(k, v); },
      } };
    },
  };
  const places = {};
  return s;
}

const doc = (names, updatedAt, settings = {}) => ({
  shortcuts: names.map((name) => ({ id: "id_" + name, name, url: `https://${name.toLowerCase()}.example/` })),
  settings: { theme: "dark", ...settings },
  updatedAt,
});

// Two pages with the same `disk` are two tabs of one browser.
// `place` is the Cloudflare location it reaches; `skew` is how wrong its clock is.
function open(srv, disk = { data: new Map(), tabs: [] }, { place = "", skew = 0 } = {}) {
  const els = {};
  const $ = (id) => (els[id] ||= element());
  const on = {};
  const timers = new Map();
  let timerId = 0;
  const tab = { on, down: false };
  const document = {
    title: "Favorites", visibilityState: "visible", body: element(), documentElement: element(),
    getElementById: $, createElement: element,
    querySelector: (s) => (s === ".tile.lifted" && tab.dragging ? element() : null),
    addEventListener: (type, fn) => (on[type] ||= []).push(fn),
  };
  const write = (key, value) => {
    if (disk.full) throw new Error("full");
    if (value === null) disk.data.delete(key); else disk.data.set(key, String(value));
    for (const other of disk.tabs) if (other !== tab) for (const fn of other.on.storage || []) fn({ key });
  };
  const page = vm.createContext({
    document, URLSearchParams, Blob, console, TextEncoder,
    URL: class extends URL { static createObjectURL(file) { tab.saved = file; } static revokeObjectURL() {} },
    AbortSignal: { timeout: (ms) => { const c = new AbortController(); tab.giveUp = () => c.abort(); tab.limit = ms; return c.signal; } },
    __now: () => srv.now() + (tab.skew ?? skew),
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
      if (srv.down || tab.down) throw new Error("offline");
      if (srv.hangs) return new Promise((_, no) => init.signal?.addEventListener("abort", () => no(new Error("timed out"))));
      calls++;
      try {
        const res = await worker.fetch(new Request(url, { ...init, signal: null }), srv.at(place), null);
        if (srv.loseAnswer && init.method === "PUT") throw new Error("offline");
        return res;
      } finally { calls--; }
    },
  });
  page.window = page;
  disk.tabs.push(tab);
  vm.runInContext("Date.now = __now;", page);
  vm.runInContext(script, page);
  const device = {
    disk, $, tab,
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
    edit: async (name) => {
      const sc = device.state().shortcuts.find((s) => s.name === name);
      vm.runInContext(`openEditDialog(state.shortcuts.find((s) => s.id === ${JSON.stringify(sc.id)}))`, page);
    },
    remove: async (name) => {
      await device.edit(name);
      await $("deleteBtn").fire("click");
      await $("deleteBtn").fire("click");
    },
    rename: async (from, to) => {
      await device.edit(from);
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
    close: () => { disk.tabs.splice(disk.tabs.indexOf(tab), 1); },
    reopen: () => { device.close(); return open(srv, disk, { place, skew }); },
  };
  return device;
}

async function synced(srv, options) {
  const d = open(srv, undefined, options);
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

test("a device that synced with an older version of the page keeps what only it has, and says so", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 2000);
  const disk = { data: new Map([
    ["favorites:sync", JSON.stringify({ token: KEY })],
    ["favorites:state", JSON.stringify(doc(["Mail", "Added on the plane"], 1000))],
  ]), tabs: [] };
  const d = open(srv, disk);
  await d.run();
  assert.deepEqual(srv.names(), ["Mail", "Added on the plane"]);
  assert.equal(d.toast(), "Added 1 shortcut from this device to your synced favorites");
  assert.deepEqual(Object.keys(srv.doc).sort(), ["seen", "settings", "shortcuts", "updatedAt"]);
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

/* ---------- found by an independent reader, 2026-12-27 ---------- */

const MIN = 60000;
const PHONE = { place: "cellular" };
const LAPTOP = { place: "home" };
const wait = (srv, ms) => { srv.later += ms; };

for (const copy of [undefined, "null", "{}"]) {
  test(`a lost server copy (${copy}) is put back by the first device that looks`, async () => {
    const srv = server();
    srv.doc = doc(["Mail", "Bank"], 1000);
    const laptop = await synced(srv);
    if (copy) srv.kv.set("state:u1", copy); else srv.kv.delete("state:u1");
    await laptop.look();
    assert.deepEqual(srv.names(), ["Mail", "Bank"]);
    const phone = await synced(srv);
    await phone.add("Phone");
    await phone.run();
    await laptop.look();
    assert.deepEqual(laptop.names(), ["Mail", "Bank", "Phone"]);
  });
}

for (const damaged of [null, "{", '{"shortcuts":1}']) {
  test(`favorites damaged in this browser (${damaged}) come back, and nobody loses any`, async () => {
    const srv = server();
    srv.doc = doc(["Mail", "Bank"], 1000);
    let d = await synced(srv);
    if (damaged) d.disk.data.set("favorites:state", damaged); else d.disk.data.delete("favorites:state");
    srv.down = true;
    d = d.reopen();
    assert.deepEqual(d.shown(), ["Bank", "Mail"], "they are in the last synced copy, so offline works too");
    await d.add("One");
    srv.down = false;
    await d.run();
    assert.deepEqual(srv.names(), ["Mail", "Bank", "One"]);
  });
}

test("a phone set up seconds before a laptop cannot cost the laptop its list, however late it looks", async () => {
  const srv = server();
  const laptop = open(srv, undefined, LAPTOP);
  await laptop.imports(JSON.stringify(Array.from({ length: 60 }, (_, i) => ({ name: "L" + i, url: `https://l${i}.example/` }))));
  const phone = await synced(srv, PHONE);
  wait(srv, 15000);
  await laptop.save({ setToken: KEY });
  await laptop.run();
  wait(srv, 15000);
  await phone.add("P1");
  await phone.run();
  assert.deepEqual(srv.names(), ["P1"], "KV let the phone write over a list it never saw");
  wait(srv, 9 * MIN);
  await phone.add("P2");
  await phone.run();
  await laptop.look();
  assert.equal(laptop.names().length, 62);
  assert.equal(srv.names().length, 62);
});

test("favorites added offline survive an edit elsewhere seconds before they are sent", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const laptop = await synced(srv, LAPTOP);
  const phone = await synced(srv, PHONE);
  phone.tab.down = true;
  for (const n of ["o1", "o2"]) await phone.add(n);
  wait(srv, 1000);
  await laptop.add("fromLaptop");
  await laptop.rename("Bank", "My bank");
  await laptop.run();
  phone.tab.down = false;
  wait(srv, 20000);
  await phone.look();
  assert.deepEqual(srv.names(), ["Mail", "Bank", "o1", "o2"]);
  for (const d of [laptop, phone, laptop]) { wait(srv, 2 * MIN); await d.look(); }
  for (const d of [laptop, phone]) assert.deepEqual(d.names().sort(), ["Mail", "My bank", "fromLaptop", "o1", "o2"].sort());
});

test("a device that only looked keeps what a crossed write dropped", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const phone = await synced(srv, PHONE);
  const laptop = await synced(srv, LAPTOP);
  const office = await synced(srv, LAPTOP);
  await laptop.add("X");
  await laptop.run();
  await office.look();
  await phone.add("P");
  await phone.run();
  wait(srv, 9 * MIN);
  await office.look(); // the laptop is never opened again
  assert.deepEqual(srv.names().sort(), ["Mail", "P", "X"]);
});

test("a favorite deleted elsewhere a minute after it was added stays deleted", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const laptop = await synced(srv, LAPTOP);
  const phone = await synced(srv, PHONE);
  await laptop.add("X");
  await laptop.run();
  wait(srv, 70000);
  await phone.look();
  await phone.remove("X");
  await phone.run();
  wait(srv, 70000);
  await laptop.look();
  assert.deepEqual([srv.names(), laptop.names()], [["Mail"], ["Mail"]]);
});

test("a clock a day wrong neither hides a write nor drops one", async () => {
  for (const skew of [-1440 * MIN, 1440 * MIN]) {
    const srv = server();
    srv.doc = doc(["Mail"], 1000);
    const laptop = await synced(srv, LAPTOP);
    const phone = await synced(srv, { ...PHONE, skew });
    await laptop.add("L");
    await laptop.run();
    await phone.add("P");
    await phone.run();
    for (const d of [laptop, phone]) { wait(srv, 2 * MIN); await d.look(); }
    for (const d of [srv, laptop, phone]) assert.deepEqual(d.names().sort(), ["L", "Mail", "P"]);
  }
});

test("a write whose answer was lost is known as ours, so a later deletion holds", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  let laptop = await synced(srv);
  const phone = await synced(srv);
  srv.loseAnswer = true;
  await laptop.add("X");
  await laptop.run();
  srv.loseAnswer = false;
  await phone.look();
  await phone.remove("X");
  await phone.run();
  laptop = laptop.reopen();
  await laptop.run();
  assert.deepEqual([srv.names(), laptop.names()], [["Mail"], ["Mail"]]);
});

test("a write whose answer was lost is not sent twice", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const laptop = await synced(srv);
  srv.loseAnswer = true;
  await laptop.add("X");
  await laptop.run();
  srv.loseAnswer = false;
  const { puts } = srv;
  await laptop.look();
  assert.deepEqual([srv.names(), srv.puts], [["Mail", "X"], puts]);
});

for (const typo of [false, true]) {
  test(`a favorite deleted while the key was ${typo ? "mistyped" : "lapsed"} stays deleted under the ${typo ? "right" : "new"} one`, async () => {
    const srv = server();
    srv.doc = doc(["Mail", "Bank"], 1000);
    const d = await synced(srv);
    const again = typo ? KEY : "KEY2-KEY2-KEY2-KEY2";
    if (typo) await d.save({ setToken: "KEY1-KEY1-KEY1-KEYI" });
    else srv.kv.clear(), srv.doc = doc(["Mail", "Bank"], 1000);
    await d.run();
    await d.remove("Bank");
    await d.add("Meanwhile");
    await d.run();
    srv.kv.set("token:" + createHash("sha256").update(again).digest("hex"), "u1");
    await d.save({ setToken: again });
    await d.run();
    assert.deepEqual(srv.names(), ["Mail", "Meanwhile"]);
  });
}

test("a key for another account brings this device's favorites along, whatever their dates", async () => {
  for (const updatedAt of [500, 9e12]) {
    const srv = server();
    srv.doc = doc(["Mail", "Bank"], 1000);
    const d = await synced(srv);
    srv.doc = doc(["Work"], updatedAt);
    srv.kv.set("token:" + createHash("sha256").update("KEY2").digest("hex"), "u1");
    await d.save({ setToken: "KEY2" });
    await d.run();
    assert.deepEqual(srv.names().sort(), ["Bank", "Mail", "Work"]);
  }
});

test("a read that never answers is given up after 15 seconds, and the edit goes out", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const d = await synced(srv);
  srv.hangs = true;
  const looking = d.look();
  await d.add("X");
  await d.run();
  assert.equal(d.tab.limit, 15000);
  srv.hangs = false;
  d.tab.giveUp();
  await looking;
  await d.run();
  assert.deepEqual(srv.names(), ["Mail", "X"]);
});

test("a full browser says so, shows the favorite, still syncs it, and keeps it when the tab is left", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const d = await synced(srv);
  d.disk.full = true;
  await d.add("X");
  assert.equal(d.toast(), "This browser couldn't save that. Its storage may be full.");
  assert.deepEqual(d.shown(), ["Mail", "X"]);
  await d.look();
  assert.deepEqual(d.shown(), ["Mail", "X"]);
  assert.deepEqual(srv.names(), ["Mail", "X"]);
  d.disk.full = false;
  await d.look();
  assert.deepEqual(d.names(), ["Mail", "X"]);
});

test("saving an edit to a favorite deleted elsewhere puts it back", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const laptop = await synced(srv);
  const phone = await synced(srv);
  await laptop.edit("Bank");
  await phone.remove("Bank");
  await phone.run();
  await laptop.look();
  assert.deepEqual(laptop.names(), ["Mail"]);
  laptop.$("editName").value = "My bank";
  await laptop.$("editForm").fire("submit");
  await laptop.run();
  assert.deepEqual(srv.names(), ["Mail", "My bank"]);
});

test("Settings left open in one tab does not erase the key entered in another", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const a = open(srv);
  const b = open(srv, a.disk);
  await b.$("settingsBtn").fire("click");
  await a.save({ setToken: KEY });
  await a.run();
  b.$("setBgColor").value = "#222222";
  await b.$("settingsSave").fire("click");
  await b.run();
  assert.equal(JSON.parse(a.disk.data.get("favorites:sync")).token, KEY);
  assert.equal(srv.doc.settings.bgColor, "#222222");
  await b.save({ setToken: "" });
  assert.equal(a.disk.data.has("favorites:sync"), false, "clearing the key on purpose still works");
});

test("an import too big for the server is refused whole, counted in bytes", async () => {
  const d = open(server());
  await d.add("Mail");
  await d.imports(JSON.stringify(Array.from({ length: 480 }, (_, i) =>
    ({ name: "\u6536\u85cf\u5939".repeat(12) + i, url: `https://a${i}.example/${"y".repeat(50)}` }))));
  assert.equal(d.toast(), "Import too large — it would exceed the 100 KB sync limit");
  await d.add("Bank");
  assert.deepEqual(d.names(), ["Mail", "Bank"]);
});

test("nothing is said to be synced until it is", async () => {
  const srv = server();
  const big = (p) => JSON.stringify(Array.from({ length: 330 }, (_, i) =>
    ({ name: `${p} ${i} `.padEnd(40, "x"), url: `https://${p}${i}.example/${"y".repeat(60)}` })));
  const [laptop, phone] = [open(srv), open(srv)];
  for (const [d, p] of [[laptop, "a"], [phone, "b"]]) {
    await d.imports(big(p));
    await d.save({ setToken: KEY });
    await d.run();
  }
  assert.equal(phone.names().length, 660);
  assert.equal(phone.toast(), "Push failed");
  assert.equal(srv.names().length, 330);
});

test("a tab still on the old page cannot wipe what a new tab added", async () => {
  const srv = server();
  srv.doc = { ...doc(["Mail", "Bank"], 1000), seen: {} };
  const tab = await synced(srv);
  await tab.add("First");
  await tab.run();
  const before = tab.disk.data.get("favorites:state");
  await tab.add("New");
  await tab.run();
  // The old page saves the list it loaded, plus its own addition, and pushes it.
  const old = JSON.parse(before);
  old.shortcuts.push({ id: "old1", name: "Old tab", url: "https://old.example/" });
  old.updatedAt = srv.now() + 5;
  srv.doc = old;
  tab.disk.data.set("favorites:state", JSON.stringify(old));
  const later = tab.reopen();
  await later.run();
  assert.deepEqual(srv.names().sort(), ["Bank", "First", "Mail", "New", "Old tab"]);
});

for (const [when, key, seen] of [["synced", KEY, true], ["synced, opened before the update", KEY, false], ["no key", "", false]]) {
  test(`an unsent favorite survives a save by a tab on the old page (${when})`, async () => {
    const srv = server();
    const tab = open(srv);
    await tab.add("Mail");
    await tab.save({ setToken: key });
    await tab.run();
    // What the old page loaded; before the update, no document had `seen`.
    const old = tab.state();
    if (!seen) delete old.seen;
    tab.tab.down = true;
    await tab.add("New");
    await tab.run();
    old.shortcuts.push({ id: "old1", name: "Old tab", url: "https://old.example/" });
    old.updatedAt = srv.now() + 5;
    tab.disk.data.set("favorites:state", JSON.stringify(old));
    tab.tab.down = false;
    for (const fn of tab.tab.on.storage) fn({});
    await tab.run();
    assert.deepEqual(tab.names().sort(), ["Mail", "New", "Old tab"]);
    assert.deepEqual(tab.shown().sort(), ["Mail", "New", "Old tab"]);
    if (key) assert.deepEqual(srv.names().sort(), ["Mail", "New", "Old tab"], "and it is sent");
  });
}

test("a full browser with no key keeps the favorite while its tab is open", async () => {
  const d = open(server());
  await d.add("Bank");
  d.disk.full = true;
  await d.add("Mail");
  await d.look();
  assert.deepEqual(d.shown(), ["Bank", "Mail"]);
  d.disk.full = false;
  await d.look();
  assert.deepEqual(d.names(), ["Bank", "Mail"]);
});

test("a deletion that crossed several of this device's writes still holds", async () => {
  const srv = server();
  srv.doc = { ...doc(["Mail", "Bank"], 1000), seen: { other: 1000 } };
  const laptop = await synced(srv, LAPTOP);
  const phone = await synced(srv, PHONE);
  for (const n of ["l1", "l2", "l3"]) { await laptop.add(n); await laptop.run(); wait(srv, 5000); }
  await phone.remove("Bank");
  await phone.run();
  for (const d of [laptop, phone]) { wait(srv, 2 * MIN); await d.look(); }
  assert.deepEqual(srv.names().sort(), ["Mail", "l1", "l2", "l3"]);
});

// A second browser holding all that this one stored: a copied profile, or a backup.
const copyOf = (srv, device, data = device.disk.data, options = LAPTOP) => open(srv, { data: new Map(data), tabs: [] }, options);

test("a copied browser does not overwrite what the first one added", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const first = await synced(srv, LAPTOP);
  await first.add("Old");
  await first.run();
  const copy = copyOf(srv, first);
  await copy.run();
  wait(srv, 5 * MIN);
  await first.add("New");
  await first.run();
  wait(srv, 5 * MIN);
  await copy.add("Copy");
  await copy.run();
  assert.deepEqual(srv.names().sort(), ["Bank", "Copy", "Mail", "New", "Old"]);
  // Each now has its own name, so later edits and deletions work as usual.
  for (const d of [first, copy, first]) { wait(srv, 2 * MIN); await d.look(); }
  await first.remove("Copy");
  await first.run();
  wait(srv, 2 * MIN);
  await copy.look();
  assert.deepEqual(copy.names().sort(), ["Bank", "Mail", "New", "Old"]);
  assert.equal(Object.keys(srv.doc.seen).length, 3); // the seeded server's "-", and one each
});

// Both clocks are behind, so each write is timed from the document it follows.
for (const merging of [false, true]) {
  test(`a browser and its copy that write seconds apart keep both favorites${merging ? ", merging too" : ""}`, async () => {
    const srv = server();
    srv.doc = doc(["Mail"], srv.now());
    const behind = -1440 * MIN;
    const first = await synced(srv, { place: "A", skew: behind });
    const other = await synced(srv, { place: "A" });
    await first.add("Old");
    await first.run();
    const copy = copyOf(srv, first, undefined, { place: "B", skew: behind });
    await copy.run();
    wait(srv, 5 * MIN);
    first.tab.down = copy.tab.down = true;
    await first.add("First");
    await first.run();
    await copy.add("Copy");
    await copy.run();
    first.tab.down = copy.tab.down = false;
    await other.look();
    if (merging) { await other.add("Other"); await other.run(); }
    await copy.look();
    await first.look(); // A's cache is from before the copy's write
    for (let round = 0; round < 2; round++) for (const d of [first, copy, other]) { wait(srv, 3 * MIN); await d.look(); }
    assert.deepEqual(srv.names().sort(), ["Copy", "First", "Mail", "Old", ...(merging ? ["Other"] : [])]);
  });
}

test("a second open tab does not undo the new name of a copied browser", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const first = await synced(srv, LAPTOP);
  await first.add("Old");
  await first.run();
  const tab = open(srv, first.disk, LAPTOP);
  await tab.run();
  const phone = await synced(srv, PHONE);
  const copy = copyOf(srv, first);
  await copy.run();
  wait(srv, 5 * MIN);
  // The phone's old cached copy replaces a write by the first browser.
  await phone.look();
  await first.add("Lost");
  await first.run();
  await phone.add("Phone");
  await phone.run();
  wait(srv, 5 * MIN);
  await copy.add("Copy");
  await copy.run();
  first.tab.down = tab.tab.down = true;
  wait(srv, 5 * MIN);
  await tab.add("Offline"); // later than all the copy wrote, and not sent
  await tab.run();
  first.tab.down = tab.tab.down = false;
  await first.look();
  for (const d of [tab, copy, phone, first]) { wait(srv, 3 * MIN); await d.look(); }
  assert.deepEqual(srv.names().sort(), ["Copy", "Lost", "Mail", "Offline", "Old", "Phone"]);
});

test("an old cached copy is not taken for a server that went back", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const laptop = await synced(srv, LAPTOP);
  srv.stale = srv.doc;
  await laptop.add("New");
  await laptop.run();
  const puts = srv.puts;
  wait(srv, MIN);
  await laptop.look();
  assert.equal(srv.puts, puts);
});

test("a write is never timed before an earlier one by the same browser", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const laptop = await synced(srv, { ...LAPTOP, skew: -1440 * MIN });
  await laptop.add("Old");
  await laptop.run();
  const ahead = srv.now() + 1440 * MIN;
  const state = laptop.state();
  const sync = JSON.parse(laptop.disk.data.get("favorites:sync"));
  state.seen[sync.me] = sync.sent = ahead;
  state.shortcuts.push(doc(["New"], 1).shortcuts[0]);
  state.updatedAt += 1;
  laptop.disk.data.set("favorites:state", JSON.stringify(state));
  laptop.disk.data.set("favorites:sync", JSON.stringify(sync));
  await laptop.reopen().run();
  assert.ok(srv.names().includes("New"));
  assert.ok(srv.doc.seen[sync.me] > ahead);
});

test("a browser restored from a backup keeps what it synced since, and its own offline edits", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const laptop = await synced(srv, LAPTOP);
  await laptop.add("Before");
  await laptop.run();
  const backup = new Map(laptop.disk.data);
  wait(srv, 9 * MIN);
  for (const name of ["Since1", "Since2"]) { await laptop.add(name); await laptop.run(); wait(srv, 5 * MIN); }
  srv.down = true;
  const restored = copyOf(srv, laptop, backup);
  await restored.run();
  await restored.add("After");
  await restored.remove("Bank");
  await restored.run();
  srv.down = false;
  wait(srv, 5 * MIN);
  await restored.look();
  assert.deepEqual(srv.names().sort(), ["After", "Before", "Mail", "Since1", "Since2"]);
  assert.deepEqual(restored.names().sort(), srv.names().sort());
});

test("a clock set back does not hide this browser's next favorite", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const [phone, tablet] = [await synced(srv, PHONE), await synced(srv, LAPTOP)];
  for (const [i, d] of [phone, tablet].entries()) { await d.add("w" + i); await d.run(); wait(srv, 2 * MIN); }
  const laptop = await synced(srv, { ...LAPTOP, skew: 1440 * MIN });
  for (const d of [phone, tablet, laptop]) await d.look();
  await laptop.remove("Bank"); // both delete it, so the crossed edit has nothing to add
  await laptop.run();
  await tablet.look();
  wait(srv, 5000);
  await phone.remove("Bank");
  await phone.run();
  wait(srv, 5 * MIN);
  for (const d of [laptop, tablet, phone]) await d.look();
  laptop.tab.skew = 0;
  await laptop.add("Next");
  await laptop.run();
  wait(srv, 5 * MIN);
  await tablet.look();
  await tablet.add("Tablet");
  await tablet.run();
  for (const d of [laptop, phone, tablet]) { wait(srv, 2 * MIN); await d.look(); }
  assert.deepEqual(srv.names().sort(), ["Mail", "Next", "Tablet", "w0", "w1"]);
});

test("a server that went back to an older document gets the missing favorite from a device that looks", async () => {
  const srv = server();
  srv.doc = doc(["Mail", "Bank"], 1000);
  const laptop = await synced(srv, LAPTOP);
  const phone = await synced(srv, PHONE);
  for (const d of [laptop, phone]) { await d.add(d === laptop ? "L" : "P"); await d.run(); wait(srv, 5 * MIN); }
  await laptop.look();
  const older = srv.doc;
  await laptop.add("Recent");
  await laptop.run();
  wait(srv, 5 * MIN);
  await phone.look();
  wait(srv, 3 * MIN); // past the time a cache could be what is old
  // Something in the older document that these devices never saw is kept too.
  srv.doc = { ...older, shortcuts: [...older.shortcuts, ...doc(["Unseen"], 1).shortcuts] };
  await phone.look();
  assert.deepEqual(srv.names().sort(), ["Bank", "L", "Mail", "P", "Recent", "Unseen"]);
  assert.deepEqual(phone.names().sort(), srv.names().sort());
  const puts = srv.puts;
  for (const d of [phone, laptop, phone]) { wait(srv, 5 * MIN); await d.look(); }
  assert.equal(srv.puts, puts); // once is enough
});

test("an exported file holds the favorites and settings, and imports again", async () => {
  const srv = server();
  const laptop = await synced(srv, LAPTOP);
  await laptop.add("Mail");
  await laptop.run();
  await laptop.$("exportBtn").fire("click");
  const file = JSON.parse(await laptop.tab.saved.text());
  assert.deepEqual(Object.keys(file), ["shortcuts", "settings"]);
  const other = open(srv);
  await other.imports(JSON.stringify(file));
  assert.deepEqual(other.names(), ["Mail"]);
});

for (const typo of [false, true]) {
  test(`a tile deleted elsewhere stays deleted after ${typo ? "a mistyped key is put right" : "a new key for the same favorites"}`, async () => {
    const srv = server();
    srv.doc = doc(["Mail", "Bank"], 1000);
    srv.kv.set("token:" + createHash("sha256").update("KEY2").digest("hex"), "u1");
    const laptop = await synced(srv, LAPTOP);
    const phone = await synced(srv, PHONE);
    await laptop.add("Gone"); // so the laptop has written under its own label
    await laptop.run();
    wait(srv, 5 * MIN);
    await phone.look();
    await phone.remove("Gone");
    await phone.run();
    wait(srv, 5 * MIN);
    for (const setToken of typo ? ["WRONG", KEY] : ["KEY2"]) { await laptop.save({ setToken }); await laptop.run(); }
    assert.deepEqual(srv.names().sort(), ["Bank", "Mail"]);
    assert.deepEqual(laptop.names().sort(), ["Bank", "Mail"]);
    assert.equal(Object.keys(srv.doc.seen).length, 3); // "-", and one label for each device
  });
}

test("a browser's label is random and holds no time", async () => {
  const srv = server();
  srv.doc = doc(["Mail"], 1000);
  const laptop = await synced(srv, LAPTOP);
  await laptop.add("Old");
  await laptop.run();
  const copy = copyOf(srv, laptop);
  await copy.run();
  for (const [d, name] of [[laptop, "A"], [copy, "B"]]) { wait(srv, 5 * MIN); await d.add(name); await d.run(); }
  const labels = Object.keys(srv.doc.seen).filter((who) => who !== "-");
  assert.equal(labels.length, 2);
  const time = Date.now().toString(36).slice(0, 4); // the same for weeks
  for (const label of labels) {
    assert.match(label, /^[a-z0-9]{6,8}$/);
    assert.ok(!label.includes(time));
  }
});

// Three devices, two Cloudflare locations, wrong clocks, and edits seconds apart.
// Whatever the order, nothing that nobody deleted may be missing at the end.
// In some runs the first device's browser is copied, or breaks and comes back from a
// backup, offline and edited before it can read.
for (const [twist, runs] of [["", 40], [" with a copied browser", 20], [" with a restored browser", 20]]) for (let seed = 1; seed <= runs; seed++) {
  test(`random run ${seed}${twist}: no favorite is lost`, async (t) => {
    let n = seed * 7919;
    const rnd = () => (n = (n * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (list) => list[Math.floor(rnd() * list.length)];
    const srv = server();
    const day = 1440 * MIN;
    const devices = [];
    const [kept, deleted, named, log] = [new Set(), new Set(), new Map(), []];
    for (const [i, options] of [{ place: "A", skew: 0 }, { place: "B", skew: pick([0, -day, day]) }, { place: pick(["A", "B"]), skew: pick([0, 3 * 60 * MIN]) }].entries()) {
      const d = open(srv, undefined, options);
      for (const name of [`s${i}a`, `s${i}b`]) await d.add(name);
      await d.save({ setToken: KEY });
      await d.run();
      for (const sc of d.state().shortcuts) kept.add(sc.id);
      devices.push(d);
      wait(srv, rnd() * 30000);
    }
    let backup;
    for (let step = 0; step < 60; step++) {
      if (twist && step === 12) backup = new Map(devices[0].disk.data);
      if (twist && step === 30) {
        wait(srv, 2 * MIN); // copying a browser takes longer than a KV cache lasts
        if (twist.includes("copied")) devices.push(copyOf(srv, devices[0]));
        else {
          devices[0].close();
          const left = [srv.doc, devices[1].state(), devices[2].state()].flatMap((x) => x.shortcuts).map((x) => x.id);
          for (const id of kept) if (!left.includes(id)) kept.delete(id); // was only in the broken browser
          srv.down = true;
          devices[0] = copyOf(srv, devices[0], backup);
          await devices[0].add("offline");
          kept.add(devices[0].state().shortcuts.at(-1).id);
          await devices[0].run();
          srv.down = false;
        }
        log.push(twist);
      }
      const i = Math.floor(rnd() * devices.length);
      let d = devices[i];
      const list = d.state().shortcuts;
      const act = rnd();
      const sc = pick(list);
      if (act < 0.3 || list.length < 3) {
        await d.add("t" + step);
        kept.add(d.state().shortcuts.at(-1).id);
        log.push(`${i}+t${step}`);
      } else if (act < 0.45) {
        await d.remove(sc.name);
        deleted.add(sc.id);
        log.push(`${i}-${sc.name}`);
      } else if (act < 0.62) {
        await d.rename(sc.name, "r" + step);
        named.set(sc.id, "r" + step);
        log.push(`${i}:${sc.name}>r${step}`);
      } else if (act < 0.74) {
        d.reorder(list.map((x) => x.name).sort(() => rnd() - 0.5));
        log.push(`${i}drag`);
      } else if (act < 0.84) {
        d.tab.down = !d.tab.down;
        log.push(`${i}${d.tab.down ? "off" : "on"}`);
      } else if (act < 0.9) {
        const down = d.tab.down;
        d = devices[i] = d.reopen();
        d.tab.down = down;
        log.push(`${i}reopen`);
      }
      srv.loseAnswer = rnd() < 0.05;
      if (rnd() < 0.5) await d.look(); else await d.run();
      srv.loseAnswer = false;
      wait(srv, rnd() < 0.7 ? rnd() * 25000 : 60000 + rnd() * 9 * MIN);
    }
    for (const d of devices) d.tab.down = false;
    for (let round = 0; round < 3; round++) for (const d of devices) { wait(srv, 2 * MIN); await d.look(); }
    const end = srv.doc.shortcuts.map((sc) => sc.id);
    const lost = [...kept].filter((id) => !deleted.has(id) && !end.includes(id));
    assert.deepEqual(lost, [], log.join(" "));
    for (const d of devices) assert.deepEqual(d.state().shortcuts, srv.doc.shortcuts, "the devices disagree: " + log.join(" "));
    const back = end.filter((id) => deleted.has(id)).length;
    const names = srv.doc.shortcuts.filter((sc) => named.has(sc.id) && named.get(sc.id) !== sc.name).length;
    if (process.env.COUNT) console.log(`run ${seed}: ${kept.size} added, ${deleted.size} deleted, ${back} back, ${named.size} renamed, ${names} not the last name`);
  });
}
