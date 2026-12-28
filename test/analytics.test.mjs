// Plausible must never learn what a person saved here. Every tile is one of
// their own favorites, and ?p= names one of their own pages.
//
// Runs the page's own analytics <script> as app.favoritespage.us, then the real
// Plausible script (test/fixtures), against a stand-in document, and reads what
// would be sent. Nothing is sent. No dependencies: `node --test`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../favorites/public/index.html");
const tracker = read("./fixtures/plausible-script.manual.js");
const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];

function open(hostname) {
  const tags = [];
  const sent = [];
  const listening = [];
  const listen = (type) => listening.push(type);
  const document = {
    visibilityState: "visible",
    referrer: "https://intranet.example.test/private-4471",
    title: "Favorites — Private-4471",
    hasFocus: () => true,
    addEventListener: listen,
    createElement: () => {
      const tag = { dataset: {}, getAttribute: (n) => (n === "data-domain" ? tag.dataset.domain : null) };
      return tag;
    },
    head: { append: (tag) => tags.push(tag) },
  };
  const page = vm.createContext({
    document,
    URL,
    console,
    location: new URL(`https://${hostname}/?p=private-4471#private-4471`),
    navigator: {},
    localStorage: {},
    addEventListener: listen,
    fetch: (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return Promise.resolve({ status: 202 }); },
  });
  page.window = page;
  vm.runInContext(inline, page);
  for (const tag of tags) {
    document.currentScript = tag;
    vm.runInContext(tracker, page);
    tag.onload?.();
  }
  return { tags, sent, listening };
}

test("the hosted page loads only the manual version of Plausible", () => {
  assert.deepEqual(open("app.favoritespage.us").tags.map((t) => new URL(t.src).pathname), ["/js/script.manual.js"]);
  assert.equal(html.match(/\/js\/script[\w.-]*/g).length, 1, "another Plausible script is named in index.html");
});

test("a page view carries no page name, hash, referrer, or title", () => {
  const { sent } = open("app.favoritespage.us");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, {
    n: "pageview", v: 33, u: "https://app.favoritespage.us/", d: "app.favoritespage.us", r: null,
  });
});

test("nothing for Plausible listens for clicks", () => {
  const { listening } = open("app.favoritespage.us");
  assert.ok(listening.length > 0);
  assert.deepEqual(listening.filter((type) => /click|key|submit/.test(type)), []);
});

test("a self-hosted copy loads no analytics", () => {
  assert.deepEqual(open("favorites.example.test").tags, []);
});
