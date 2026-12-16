const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadScripts(files, globals = {}) {
  let message;
  const context = vm.createContext({
    browser: {runtime: {onMessage: {addListener(listener) { message = listener; }}}},
    URL, URLSearchParams,
    setTimeout() {},
    clearTimeout() {},
    requestAnimationFrame() {},
    ...globals
  });
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, {filename: file});
  }
  return {context, message, run: code => vm.runInContext(code, context)};
}

function loadBackground(globals) {
  return loadScripts(["book-matching.js", "background.js"], globals);
}

const book = {title: "Home", author: "Toni Morrison", isbn: "9780307740915"};

test("book matching distinguishes similar titles and recognizes authority headings and equivalent ISBNs", () => {
  const {run} = loadBackground();
  assert.equal(run('titleMatches("Little Fires Everywhere", "It")'), false);
  assert.equal(run('titleMatches("Home : a novel", "Home")'), true);
  assert.equal(run('authorMatches("Morrison, Toni, 1931-2019", "Toni Morrison")'), true);
  assert.equal(run('authorMatches("Marilynne Robinson", "Toni Morrison")'), false);
  assert.equal(run('isbnMatches("0307740919", "978-0-307-74091-5")'), true);
});

test("Polaris reads physical formats from the legacy results fragment", async () => {
  const requests = [];
  const fragment = `<div>10 results</div><div class="brief-result">
    <div>Home : a large print edition</div><div>Morrison, Toni.</div>
    <div>Available copies: 2 (of 3)</div></div>`;
  const {run} = loadBackground({
    book,
    mockGet: async url => {
      const request = new URL(url);
      requests.push(request);
      if (request.pathname.endsWith("/searchresults.aspx")) return "<main>Loading results</main>";
      if (request.pathname.endsWith("/ajaxResults.aspx")) return fragment;
      throw new Error("Unexpected Polaris request");
    }
  });
  run("get = mockGet");
  const result = await run("searchPolaris(book)");
  assert.equal(result.formats.length, 1);
  const [row] = result.formats;
  assert.equal(row.format, "Large Print");
  assert.equal(row.available, 2);
  assert.equal(row.total, 3);
  assert.equal(row.holds, null);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].searchParams.get("by"), "TI");
  assert.ok(requests[1].pathname.endsWith("/ajaxResults.aspx"));
  assert.equal(run('aggregateFormats([{format: "Book", holds: 2}, {format: "Book", holds: null}])[0].holds'), null);
});

test("Polaris falls back to an ISBN while keeping the title search link", async () => {
  const requests = [];
  const {run} = loadBackground({
    book,
    mockGet: async url => {
      const request = new URL(url);
      requests.push(request.searchParams.get("by") || "fragment");
      if (request.searchParams.get("by") === "ISBN") {
        return `<div class="brief-result">A different display title
          <span>ISBN 9780307740915</span><span>Available (0 of 4)</span>
          <span>Owner holds: 0</span></div>`;
      }
      return "<main>No titles found</main>";
    }
  });
  run("get = mockGet");
  const result = await run("searchPolaris(book)");
  assert.deepEqual(requests, ["TI", "fragment", "ISBN"]);
  assert.equal(new URL(result.catalogUrl).searchParams.get("term"), book.title);
  assert.equal(result.formats.length, 1);
  assert.equal(result.formats[0].total, 4);
  assert.equal(result.formats[0].available, 0);
  assert.equal(result.formats[0].holds, 0);
});

test("Libby retries the title when the first query gets a different author", async () => {
  const queries = [];
  const {run} = loadBackground({
    book,
    mockJson: async value => {
      const term = new URL(value).searchParams.get("query");
      if (!term) return {id: "myrl"};
      queries.push(term);
      if (term === "Home morrison") {
        return {items: [{title: "Home", firstCreatorName: "Marilynne Robinson", type: {id: "ebook"}}]};
      }
      return {items: [
        {title: "Home", id: "ebook", firstCreatorName: "Toni Morrison", type: {id: "ebook"}},
        {title: "Home", id: "audio", firstCreatorName: "Toni Morrison", type: {id: "audiobook"}}
      ]};
    }
  });
  run("getJson = mockJson");
  const result = await run("searchLibby(book)");
  assert.deepEqual(queries, ["Home morrison", "Home"]);
  assert.deepEqual(Array.from(result.formats, row => row.format), ["eBook", "eAudiobook"]);
  assert.equal(result.formats[0].holds, null);
});

test("Hoopla rejects the wrong author, then verifies a missing author on the title page", async () => {
  const href = "https://www.hoopladigital.com/ebook/home/12345";
  let author = "Marilynne Robinson";
  const card = {
    matches: () => true,
    innerText: "",
    querySelector: () => ({textContent: "Home"}),
    querySelectorAll: () => author ? [{textContent: author}] : []
  };
  const link = {
    href, innerText: "Home", parentElement: card,
    matches: () => false, querySelector: () => null, getAttribute: () => null
  };
  const root = {
    querySelector: () => heading,
    querySelectorAll: () => [link],
    innerText: "Search results for Home"
  };
  const heading = {textContent: "Home", querySelectorAll: () => [], parentElement: card};
  const location = {href: "https://www.hoopladigital.com/search?q=Home", pathname: "/search"};
  const document = {querySelector: () => root, querySelectorAll: () => []};
  const {message} = loadScripts(["book-matching.js", "hoopla.js"], {location, document});
  const scan = {type: "RL_HOOPLA_SCAN", book, format: "eBook"};
  const wrongResult = await message(scan);
  assert.equal(wrongResult.match, undefined);
  assert.equal(wrongResult.candidates.length, 0);

  author = "";
  assert.deepEqual(Array.from((await message(scan)).candidates), [href]);
  author = "Toni Morrison";
  location.href = href;
  location.pathname = new URL(href).pathname;
  assert.equal((await message({...scan, detailUrl: href})).match, href);
});

test("a partial provider failure preserves verified formats and remains retryable", async () => {
  let calls = 0;
  const {message, run} = loadBackground({
    mockPolaris: async () => {
      calls++;
      if (calls === 1) throw Error("Temporary catalog failure");
      return {formats: []};
    },
    mockLibby: async () => ({formats: [{
      provider: "Libby", format: "eBook", url: "https://myrl.overdrive.com/media/42"
    }]}),
    mockHoopla: async () => ({formats: []})
  });
  run("lookupPolaris = mockPolaris; searchLibby = mockLibby; searchHooplaFormat = mockHoopla;");
  const request = {type: "RL_LOOKUP", ...book};
  const first = message(request);
  assert.strictEqual(message(request), first);
  const result = await first;
  assert.equal(result.status, "owned");
  assert.equal(result.formats[0].format, "Libby eBook");
  assert.equal(result.providers[0].status, "error");
  assert.equal(calls, 1);
  assert.equal((await message(request)).providers[0].status, "no_match");
  assert.equal((await message(request)).providers[0].status, "no_match");
  assert.equal(calls, 2);
});

test("a provider failure with zero verified rows displays an incomplete result", async () => {
  const {run} = loadBackground({book});
  run(`
    lookupPolaris = async () => ({formats: []});
    searchLibby = async () => ({formats: []});
    searchHooplaFormat = async (_, format) => ({formats: [], complete: format === "eBook"});
  `);
  const result = await run("lookup(book)");
  assert.equal(result.status, "error");
  assert.equal(result.providers[2].status, "no_match");
  assert.equal(result.providers[3].status, "error");
});

test("a slow Polaris search and slow Hoopla eBook do not block Libby or the audiobook queue", async () => {
  const calls = [];
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const {run, message} = loadBackground({
    mockPolaris: async ({title}) => {
      calls.push("Polaris " + title);
      if (title === "Home") await wait;
      return {formats: []};
    },
    mockLibby: async ({title}) => {
      calls.push("Libby " + title);
      return {formats: []};
    },
    mockHooplaTab: async ({title}, format) => {
      calls.push(format + " " + title);
      if (title === "Home" && format === "eBook") await wait;
      return {formats: []};
    }
  });
  assert.equal(new URL(run('hooplaSearchUrl({title: "Home"}, "eBook")')).searchParams.get("kindId"), "5");
  assert.equal(new URL(run('hooplaSearchUrl({title: "Home"}, "eAudiobook")')).searchParams.get("kindId"), "8");
  run("lookupPolaris = mockPolaris; searchLibby = mockLibby; searchHooplaFormatInTab = mockHooplaTab;");
  const first = message({type: "RL_LOOKUP", title: "Home"});
  const second = message({type: "RL_LOOKUP", title: "It"});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.includes("Libby It"));
  assert.ok(calls.includes("eAudiobook It"));
  assert.ok(!calls.includes("Polaris It"));
  assert.ok(!calls.includes("eBook It"));
  release();
  assert.equal((await first).status, "not_owned");
  assert.equal((await second).status, "not_owned");
});

test("a Goodreads row is retried after its title appears", async () => {
  let title = "";
  let calls = 0;
  const row = {
    tagName: "TR",
    append() {},
    querySelectorAll(selector) {
      return selector.includes("bookTitle") ? [{textContent: title, querySelector: () => null}] : [];
    }
  };
  const {run} = loadScripts(["content.js"], {
    row,
    location: {pathname: "/list/show/1"},
    MutationObserver: class { observe() {} },
    document: {
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({append() {}, replaceChildren() {}})
    },
    mockLookup: async () => { calls++; return {status: "owned"}; }
  });
  run("lookup = mockLookup; makeCard = () => ({});");
  await run("enhanceRow(row)");
  title = "Home";
  await run("enhanceRow(row)");
  await run("enhanceRow(row)");
  assert.equal(calls, 1);
  assert.equal(run('formatLine({available: 2, total: 3, holds: null})'), "2 of 3 available");
  assert.equal(run('formatLine({available: 2, total: 3, holds: 0})'), "2 of 3 available · 0 holds");
});
