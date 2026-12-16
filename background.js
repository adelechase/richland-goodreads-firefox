/* Catalog, Libby, and Hoopla lookups for the Goodreads availability cards. */
const API = typeof browser !== "undefined" ? browser : chrome;
const BASES = [
  "https://rlcpac/polaris",
  "http://rlcpac/polaris",
  "https://catalog.richlandlibrary.com/polaris",
  "http://catalog.richlandlibrary.com/polaris"
];
const POLARIS_ORIGINS = new Set(BASES.map(base => new URL(base).origin));
const CTX = "1.1033.0.0.1";
const POLARIS_COPY_COUNT = /\bavailable(?:\s+copies?)?\s*[:\-]?\s*(?:\(\s*)?(\d+)\s*(?:\(\s*)?(?:\/|of)\s*(\d+)\s*\)?/i;
const cache = new Map();
const inFlight = new Map();
let polarisQueue = Promise.resolve();

API.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== "RL_LOOKUP") return;
  const q = {
    title: typeof msg.title === "string" ? msg.title.trim() : "",
    author: typeof msg.author === "string" ? msg.author.trim() : "",
    isbn: typeof msg.isbn === "string" ? msg.isbn.trim() : ""
  };
  const key = JSON.stringify([q.isbn, q.title, q.author].map(value => value.toLowerCase()));
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  if (inFlight.has(key)) return inFlight.get(key);

  const job = lookup(q).then(result => {
    if (result.providers.every(provider => provider.status !== "error")) {
      cache.set(key, result);
      setTimeout(() => cache.delete(key), 10 * 60 * 1000);
    }
    return result;
  }).catch(() => ({
    status: "error",
    formats: [],
    catalogUrl: makeSearchUrl(q)
  })).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
  return job;
});

function makeSearchUrl({isbn, title}, base = BASES[2], mode = "title") {
  // Polaris documents searchresults.aspx as a deep-link endpoint.  searchid is
  // session-specific, so hard-coding searchid=1 can resurrect the first search
  // performed in the session (the Lafayette bug).  Omit it entirely.
  const useIsbn = mode === "isbn" && !!isbn;
  const term = (useIsbn ? isbn : title || "").trim();
  const by = useIsbn ? "ISBN" : "TI";
  const u = new URL(`${base}/search/searchresults.aspx`);
  u.search = new URLSearchParams({ctx:CTX, type:"Keyword", term, by, sort:"RELEVANCE", limit:"TOM=*", page:"0"});
  return u.href;
}

function get(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", url, true);
    xhr.withCredentials = true;
    xhr.timeout = 20000;
    xhr.setRequestHeader("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 400) resolve(xhr.responseText || "");
      else reject(new Error(`HTTP ${xhr.status} at ${xhr.responseURL || url}`));
    };
    xhr.onerror = () => reject(new Error(`XHR network failure at ${xhr.responseURL || url}`));
    xhr.ontimeout = () => reject(new Error(`Timed out after 20s at ${url}`));
    xhr.onabort = () => reject(new Error(`Request aborted at ${url}`));
    try { xhr.send(); } catch (e) { reject(new Error(`XHR send failed: ${e.message || e}`)); }
  });
}

function getJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(options.method || "GET", url, true);
    xhr.withCredentials = false;
    xhr.timeout = options.timeout || 20000;
    xhr.setRequestHeader("Accept", "application/json");
    if (options.body != null) xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 400) {
        try { resolve(JSON.parse(xhr.responseText || "null")); }
        catch (e) { reject(new Error(`Invalid JSON from ${xhr.responseURL || url}`)); }
      } else reject(new Error(`HTTP ${xhr.status} at ${xhr.responseURL || url}`));
    };
    xhr.onerror = () => reject(new Error(`XHR network failure at ${xhr.responseURL || url}`));
    xhr.ontimeout = () => reject(new Error(`Timed out after ${Math.round((options.timeout || 20000)/1000)}s at ${url}`));
    xhr.onabort = () => reject(new Error(`Request aborted at ${url}`));
    try { xhr.send(options.body == null ? null : JSON.stringify(options.body)); }
    catch (e) { reject(new Error(`XHR send failed: ${e.message || e}`)); }
  });
}

async function lookupPolaris(q) {
  // Search by TITLE first. Goodreads often exposes the ISBN of one specific
  // edition, while Richland may own a different edition. ISBN-first searching
  // made perfectly ordinary owned titles look absent.
  let lastError;
  for (const base of BASES) {
    try {
      if (API.permissions?.contains) {
        const granted = await API.permissions.contains({origins: [new URL(base).origin + "/*"]});
        if (!granted) continue;
      }
      const catalogUrl = makeSearchUrl(q, base, "title");
      let html = await get(catalogUrl);
      try {
        // The results fragment relies on the search established by the deep link.
        const fragment = await get(`${base}/search/components/ajaxResults.aspx?page=1&hpp=10&_=${Date.now()}`);
        if (fragment && fragment.length > 100) html = fragment;
      } catch (_) {}

      let records = parsePolarisRecords(html, q, base);
      if (!records.length && q.isbn) {
        try {
          const isbnUrl = makeSearchUrl(q, base, "isbn");
          records = parsePolarisRecords(await get(isbnUrl), q, base);
        } catch (_) {}
      }

      for (const record of records) {
        if (record.available == null || record.total == null) {
          await enrichRecordAvailability(record, base);
        }
      }
      const formats = aggregateFormats(records).filter(f => !/^e(?:Book|Audiobook)$/i.test(f.format));
      return {formats, catalogUrl};
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Firefox catalog permission is unavailable");
}

function searchPolaris(q) {
  // Only Polaris's deep link, AJAX fragment, and record requests share search state.
  const job = polarisQueue.then(() => lookupPolaris(q));
  polarisQueue = job.catch(() => undefined);
  return job;
}

async function lookup(q) {
  const names = ["Richland Library catalog", "Libby", "Hoopla eBook", "Hoopla eAudiobook"];
  const [physical, ...digital] = await Promise.allSettled([
    searchPolaris(q),
    searchLibby(q),
    searchHooplaFormat(q, "eBook"),
    searchHooplaFormat(q, "eAudiobook")
  ]);
  const physicalFormats = physical.status === "fulfilled" ? physical.value.formats : [];
  const knownPhysical = physicalFormats.filter(format => format.available != null && format.total != null);
  const formats = [
    ...physicalFormats,
    ...digital.flatMap(result => result.status === "fulfilled" ? result.value.formats.map(digitalToFormatRow) : [])
  ];
  const providers = [physical, ...digital].map((result, index) => {
    if (result.status === "rejected" || result.value.complete === false) return {name: names[index], status: "error"};
    return {name: names[index], status: result.value.formats.length ? "found" : "no_match"};
  });
  let status = "not_owned";
  if (formats.length) status = "owned";
  else if (providers.some(provider => provider.status === "error")) status = "error";
  return {
    status, formats, providers,
    available: knownPhysical.length ? knownPhysical.reduce((sum, format) => sum + format.available, 0) : null,
    total: knownPhysical.length ? knownPhysical.reduce((sum, format) => sum + format.total, 0) : null,
    catalogUrl: physical.status === "fulfilled" ? physical.value.catalogUrl : makeSearchUrl(q)
  };
}

function decodeEntities(s) {
  return (s || "").replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&#39;|&apos;/gi,"'")
    .replace(/&quot;/gi,'"').replace(/&lt;/gi,"<").replace(/&gt;/gi,">");
}
function stripTags(s) {
  return decodeEntities((s || "").replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ")
    .replace(/<[^>]+>/g," ")).replace(/\s+/g," ").trim();
}

function attributeText(html) {
  const attributes = /\b(?:alt|title|src|class|aria-label)\s*=\s*["']([^"']+)["']/gi;
  return [...html.matchAll(attributes)].map(match => decodeEntities(match[1])).join(" ");
}

function elementMeta(el) {
  if (!el) return "";
  const bits = [el.textContent || "", el.id || "", el.className || ""];
  try {
    for (const node of el.querySelectorAll("img, input, a, span, div")) {
      for (const name of ["alt", "title", "src", "class", "id", "aria-label", "data-original-title"]) {
        const v = node.getAttribute && node.getAttribute(name);
        if (v) bits.push(v);
      }
    }
  } catch (_) {}
  return bits.join(" ");
}

function cleanText(s) {
  return decodeEntities(s || "").replace(/\s+/g, " ").trim();
}

function polarisTitleCore(value) {
  return (value || "").toLowerCase().normalize("NFKD").replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ").replace(/\b(a|an|the)\b/g, " ").replace(/\s+/g, " ").trim();
}

function polarisTitleMatches(actual, expected) {
  const title = polarisTitleCore(actual);
  const wanted = polarisTitleCore(expected);
  return Boolean(title && wanted) && (title.includes(wanted) || wanted.includes(title));
}

function polarisRecordMatches(text, book) {
  const isbn = (book.isbn || "").replace(/[^0-9X]/gi, "").toUpperCase();
  if (isbn && text.replace(/[^0-9X]/gi, "").toUpperCase().includes(isbn)) return true;
  const wanted = polarisTitleCore(book.title);
  return Boolean(wanted) && polarisTitleCore(text).includes(wanted);
}

function parseAvailability(text) {
  const t = cleanText(text);
  const patterns = [
    // Polaris search results: "Available copies: 2 (of 5)"
    // Other records:          "Available (0 of 3)" / "Available copies (0 of 5)"
    POLARIS_COPY_COUNT,
    /\b(\d+)\s+(?:copies?|items?)\s+available\s+(?:of|out of)\s+(\d+)/i,
    /\b(\d+)\s+(?:of|out of)\s+(\d+)\s+(?:copies?|items?)\s+available/i,
    /\b(\d+)\s+available\s*(?:\/|of)\s*(\d+)/i
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) return {available:+m[1], total:+m[2]};
  }
  return {available:null, total:null};
}

function parseHolds(text) {
  // Polaris uses several labels for the same title-level demand count.
  // Return null when the page does not expose a count so we do not turn
  // "unknown" into a misleading zero.
  const t = cleanText(text || "");
  const patterns = [
    /\bowner\s+holds?\s*[:\-]?\s*(\d+)/i,
    /\bcurrent\s+holds?\s*[:\-]?\s*(\d+)/i,
    /\bno\.?\s*(?:of\s+)?requests?\s*[:\-]?\s*(\d+)/i,
    /\brequests?\s*[:\-]?\s*(\d+)/i,
    /\bholds?\s*[:\-]?\s*(\d+)/i
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (m) return +m[1];
  }
  return null;
}

function detectFormat(result, text) {
  const attributes = typeof result === "string" ? attributeText(result) : elementMeta(result);
  const meta = cleanText(text + " " + attributes).toLowerCase();

  if (/\blarge\s*print\b|thorndike\s+press/.test(meta)) return "Large Print";
  if (/\beaudiobook\b|e-audiobook|electronic audiobook|downloadable audiobook|digital audiobook/.test(meta)) return "eAudiobook";
  if (/\baudio\s*books?\b|\baudiobook\b|compact disc|sound recording|simon\s*&\s*schuster\s+audio|blackstone\s+audio|recorded\s+books/.test(meta)) return "Audiobook";
  if (/\boverdrive\b|\bebook\b|e-book|electronic book|downloadable book/.test(meta)) return "eBook";
  return "Book";
}

function aggregateFormats(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = e.format || "Book";
    if (!groups.has(key)) groups.set(key, {format:key, available:0, total:0, holds:0, availabilityKnown:true, records:0});
    const g = groups.get(key);
    g.records++;
    g.holds = g.holds == null || e.holds == null ? null : g.holds + e.holds;
    if (e.available == null || e.total == null) {
      g.availabilityKnown = false;
    } else {
      g.available += e.available;
      g.total += e.total;
    }
  }
  return [...groups.values()].map(g => ({
    format:g.format,
    available:g.availabilityKnown ? g.available : null,
    total:g.availabilityKnown ? g.total : null,
    holds:g.holds,
    records:g.records
  }));
}

function absolutePolarisUrl(value, base) {
  if (!value) return null;
  let v = decodeEntities(String(value)).trim();
  // Pull a URL out of common javascript handlers such as window.location='...'
  // or OpenWindow('...').
  const quoted = v.match(/["']([^"']*(?:title|availability|holdings|item|display|bib)[^"']*)["']/i);
  if (!/^https?:/i.test(v) && quoted) v = quoted[1];
  if (/^javascript:/i.test(v)) return null;
  try {
    const url = new URL(v, base.endsWith("/") ? base : base + "/");
    if (!POLARIS_ORIGINS.has(url.origin)) return null;
    return url.pathname.toLowerCase().startsWith("/polaris/") ? url.href : null;
  } catch (_) {
    return null;
  }
}

function actionUrlsFromElement(el, base) {
  const urls = [];
  if (!el || !el.querySelectorAll) return urls;
  const nodes = [el, ...el.querySelectorAll('a,button,input,[onclick],[data-href],[data-url]')];
  for (const node of nodes) {
    const label = cleanText([
      node.textContent || '',
      node.getAttribute?.('title') || '',
      node.getAttribute?.('aria-label') || '',
      node.getAttribute?.('value') || '',
      node.getAttribute?.('class') || ''
    ].join(' '));
    const attrs = ['href','data-href','data-url','onclick','formaction'];
    for (const attr of attrs) {
      const raw = node.getAttribute?.(attr);
      if (!raw) continue;
      const u = absolutePolarisUrl(raw, base);
      if (!u) continue;
      const kind = /avail|holding|item/i.test(label + ' ' + raw) ? 'availability' : /full\s*display|title\.aspx|bib/i.test(label + ' ' + raw) ? 'detail' : 'other';
      urls.push({url:u, kind});
    }
  }
  const seen = new Set();
  return urls.filter(x => !seen.has(x.url) && seen.add(x.url));
}

function extractPolarisResultElements(html, book) {
  if (typeof DOMParser === "undefined") return [];
  let doc;
  try {
    doc = new DOMParser().parseFromString(html || "", "text/html");
  } catch (_) {
    return [];
  }
  const candidates = new Set();
  const titleGroups = [...doc.querySelectorAll(".nsm-brief-primary-title-group")];
  const seeds = titleGroups.length ? titleGroups : [...doc.querySelectorAll("a")];
  for (const seed of seeds) {
    const anchor = seed.matches("a") ? seed : seed.querySelector("a.nsm-brief-action-link, a");
    if (!polarisTitleMatches(cleanText(anchor?.textContent || seed.textContent), book.title)) continue;

    let best = null;
    let el = seed;
    for (let depth = 0; el && depth < 14; depth++, el = el.parentElement) {
      const groups = el.querySelectorAll(".nsm-brief-primary-title-group");
      const titles = groups.length ? groups : el.querySelectorAll("a");
      const matching = [...titles].filter(title => polarisTitleMatches(title.textContent, book.title));
      if (matching.length > 1) break;
      const text = cleanText(el.textContent);
      if (text.length >= 12000) continue;
      if (/full\s+display|place\s+hold|publishing|published|owner\s+holds?|requests?|availability/i.test(text)) best = el;
      if (POLARIS_COPY_COUNT.test(text)) {
        best = el;
        break;
      }
    }
    if (best) candidates.add(best);
  }
  const elements = [...candidates];
  return elements.filter(el => !elements.some(other => other !== el && el.contains(other)));
}

function splitPolarisResultChunks(html) {
  // Older result fragments sometimes lack a recognizable title group.
  const hasRecordFields = chunk => /available|requests|owner holds|full display|place hold/i.test(chunk);
  const chunks = html.split(/(?=<(?:div|li|tr)[^>]+(?:class|id)=["'][^"']*(?:nsm-brief|brief-primary|brief|searchresult|search-result|result-item|bib-result)[^"']*["'])/i)
    .filter(hasRecordFields);
  if (chunks.length > 1) return chunks;
  const numbered = html.split(/(?=(?:^|>)\s*(?:<[^>]+>\s*)*\d+\.\s*(?:<[^>]+>\s*)*<a\b)/i).filter(hasRecordFields);
  return numbered.length ? numbered : [html];
}

function parsePolarisRecords(html, book, base) {
  const empty = /\bno (?:titles|results|matches|records) (?:were )?found\b|\b0 (?:results|matches)\b|\byour search.*no results\b/i;
  if (empty.test(stripTags(html))) return [];

  const records = [];
  for (const el of extractPolarisResultElements(html, book)) {
    const text = cleanText(el.textContent);
    if (!polarisRecordMatches(text, book)) continue;
    records.push({
      format: detectFormat(el, text),
      ...parseAvailability(text),
      holds: parseHolds(text),
      urls: actionUrlsFromElement(el, base)
    });
  }
  if (records.length) return records;

  for (const chunk of splitPolarisResultChunks(html)) {
    const text = stripTags(chunk);
    if (!polarisRecordMatches(text, book)) continue;
    const urls = [];
    for (const [, value] of chunk.matchAll(/(?:href|data-href|data-url)\s*=\s*["']([^"']+)["']/gi)) {
      const url = absolutePolarisUrl(value, base);
      if (!url) continue;
      const kind = /avail|holding|item/i.test(value) ? "availability" : /title|display|bib/i.test(value) ? "detail" : "other";
      urls.push({url, kind});
    }
    records.push({
      format: detectFormat(chunk, text),
      ...parseAvailability(text),
      holds: parseHolds(text),
      urls
    });
  }
  return records;
}

function availabilityFromAnyHtml(html) {
  // Prefer Polaris's title-level aggregate.  A previous version counted DOM
  // nodes in the Availability panel and could turn one copy into several
  // because nested containers repeated the word "Available".  Wrong numbers
  // are worse than no numbers, so this parser intentionally accepts only an
  // explicit aggregate supplied by Polaris.
  const text = stripTags(html);
  const a = parseAvailability(text);
  if (a.available != null && a.total != null) return a;

  // Some Polaris title pages render the fields as:
  //   AVAILABLE COPIES: 3    # System items in: 5
  // instead of "3 (of 5)".  Use that pair only when both values are present.
  const availableOnly = text.match(/\bavailable\s+copies?\s*[:\-]?\s*(\d+)\b/i);
  const systemTotal = text.match(/#?\s*system\s+items?\s+in\s*[:\-]?\s*(\d+)\b/i);
  if (availableOnly && systemTotal) {
    return {available:+availableOnly[1], total:+systemTotal[1]};
  }
  return {available:null,total:null};
}

async function enrichRecordAvailability(record, base) {
  // Full Display / title.aspx is the authoritative source for the aggregate
  // "Available Copies: x (of y)" field.  The expandable Availability panel is
  // useful to humans but its nested markup caused v2.0 to over-count copies.
  // Therefore try detail pages first and only then other action URLs.
  const rank = action => {
    const u = action?.url || "";
    if (/\/search\/title\.aspx/i.test(u)) return 0;
    if (action?.kind === "detail") return 1;
    if (action?.kind === "availability") return 2;
    return 3;
  };
  const ordered = record.urls.filter(action => rank(action) < 3).sort((a,b) => rank(a) - rank(b));
  const tried = new Set();

  for (const action of ordered) {
    if (!action?.url || tried.has(action.url)) continue;
    tried.add(action.url);
    try {
      const html = await get(action.url);
      const found = availabilityFromAnyHtml(html);
      const pageHolds = parseHolds(stripTags(html));
      if (pageHolds != null) record.holds = pageHolds;
      if (found.available != null && found.total != null) {
        record.available = found.available;
        record.total = found.total;
        return;
      }

      // A Full Display page may expose another title/detail URL after the first
      // request. Follow only exact detail pages here. We deliberately do not
      // infer totals by counting rows in an Availability widget.
      if (typeof DOMParser !== "undefined") {
        try {
          const doc = new DOMParser().parseFromString(html || "", "text/html");
          const extra = actionUrlsFromElement(doc.body, base)
            .filter(x => x.kind === "detail" || /\/search\/title\.aspx/i.test(x.url || ""));
          for (const x of extra.slice(0,4)) {
            if (!x.url || tried.has(x.url)) continue;
            tried.add(x.url);
            try {
              const h2 = await get(x.url);
              const f2 = availabilityFromAnyHtml(h2);
              const h2Holds = parseHolds(stripTags(h2));
              if (h2Holds != null) record.holds = h2Holds;
              if (f2.available != null && f2.total != null) {
                record.available = f2.available;
                record.total = f2.total;
                return;
              }
            } catch (_) {}
          }
        } catch (_) {}
      }
    } catch (_) {}
  }
}

// ---------- Digital providers: Libby / OverDrive and hoopla ----------
const LIBBY_BASE = "https://myrl.overdrive.com";
const THUNDER_BASE = "https://thunder.api.overdrive.com/v2";
const HOOPLA_BASE = "https://www.hoopladigital.com";
const HOOPLA_FORMAT_FILTERS = {eBook: "5", eAudiobook: "8"};
let libbyLibraryIdPromise = null;
const libbyQueues = Array.from({length: 4}, () => Promise.resolve());
let nextLibbyQueue = 0;
let hooplaEbookTabQueue = Promise.resolve();
let hooplaAudiobookTabQueue = Promise.resolve();

function libbyMediaList(payload) {
  if (Array.isArray(payload)) return payload;
  for (const key of ["items","media","results","titles","data"]) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  throw new Error("Could not read the Libby search results");
}
function libbyAuthors(item) {
  const creators = Array.isArray(item?.creators) ? item.creators : [];
  const authors = creators.filter(creator => /author|writer/i.test(creator?.role?.name || creator?.role || ""))
    .map(creator => creator?.name || creator?.creatorName).filter(Boolean);
  if (authors.length) return authors;
  return [item?.firstCreatorName, item?.primaryCreator?.name].filter(Boolean);
}
function libbyFormat(item) {
  const formats = Array.isArray(item?.formats) ? item.formats : [];
  const t = `${item?.type?.id || ""} ${item?.type?.name || ""} ${formats.map(f => `${f?.id || ""} ${f?.name || ""}`).join(" ")}`.toLowerCase();
  if (/audio/.test(t)) return "eAudiobook";
  if (/ebook|kindle|epub|overdrive read/.test(t)) return "eBook";
  return null;
}
function libbyMediaUrl(item) {
  const id = item?.reserveId || item?.id;
  if (id) return `${LIBBY_BASE}/media/${encodeURIComponent(id)}`;
  return `${LIBBY_BASE}/search?query=${encodeURIComponent(item?.title || "")}`;
}
function libbyStatus(item) {
  const always = String(item?.availabilityType || "").toLowerCase() === "always";
  const available = Number.isFinite(item?.availableCopies) ? item.availableCopies : null;
  const total = Number.isFinite(item?.ownedCopies) ? item.ownedCopies : null;
  const holds = Number.isFinite(item?.holdsCount) ? item.holdsCount : null;
  let statusText = "Found in collection";
  if (always) statusText = "Always available";
  else if (item?.isAvailable === true || available > 0) statusText = "Available now";
  else if (item?.isAvailable === false || available === 0) statusText = "Wait list";
  return {statusText, available: always ? null : available, total: always ? null : total, holds, always};
}

async function resolveLibbyLibraryId() {
  if (libbyLibraryIdPromise) return libbyLibraryIdPromise;
  libbyLibraryIdPromise = (async () => {
    // Richland's OverDrive hostname is myrl.overdrive.com, and OverDrive library
    // IDs are commonly the same slug. Try that first, then discover by name.
    try {
      const direct = await getJson(`${THUNDER_BASE}/libraries/myrl`);
      if (direct?.id) return direct.id;
    } catch (_) {}
    for (let page=1; page<=6; page++) {
      try {
        const data = await getJson(`${THUNDER_BASE}/libraries?page=${page}&perPage=100`);
        const list = Array.isArray(data) ? data : (data?.items || data?.libraries || data?.results || []);
        const match = list.find(x => normalizeBookText(x?.name) === "richland library" ||
          (normalizeBookText(x?.name).includes("richland library") &&
           /south carolina|\bsc\b/.test(normalizeBookText(`${x?.name || ""} ${x?.city || ""} ${x?.state || ""}`))));
        if (match?.id) return match.id;
      } catch (_) {}
    }
    // Keep the likely slug as a last attempt. The media request will fail cleanly
    // if OverDrive changes it.
    return null;
  })().then(id => {
    // Retry discovery on a later lookup if we could only guess the library ID.
    if (!id) libbyLibraryIdPromise = null;
    return id || "myrl";
  });
  return libbyLibraryIdPromise;
}

function searchLibby(q) {
  // Limit the requests started when a long Goodreads list opens at once.
  const index = nextLibbyQueue;
  nextLibbyQueue = (nextLibbyQueue + 1) % libbyQueues.length;
  const job = libbyQueues[index].then(() => lookupLibby(q));
  libbyQueues[index] = job.catch(() => undefined);
  return job;
}

async function lookupLibby(q) {
  const libraryId = await resolveLibbyLibraryId();
  const last = normalizeBookText(q.author).split(" ").pop();
  const terms = [];
  if (q.title && last) terms.push(`${q.title} ${last}`);
  if (q.title) terms.push(q.title);
  const matches = new Map();
  const unverified = new Set();
  let completed = false;
  for (const term of terms) {
    let candidates;
    try {
      const data = await getJson(`${THUNDER_BASE}/libraries/${encodeURIComponent(libraryId)}/media?query=${encodeURIComponent(term)}&perPage=25`);
      candidates = libbyMediaList(data);
    } catch (_) {
      continue;
    }
    for (const item of candidates) {
      if (!titleMatches(item?.title || item?.sortTitle, q.title)) continue;
      const format = libbyFormat(item);
      if (!format || matches.has(format)) continue;
      const authors = libbyAuthors(item);
      if (q.author && !isbnMatches(item?.isbn, q.isbn)) {
        if (!authors.length) unverified.add(format);
        if (!authors.some(author => authorMatches(author, q.author))) continue;
      }
      matches.set(format, {provider: "Libby", format, url: libbyMediaUrl(item), ...libbyStatus(item)});
      unverified.delete(format);
    }
    if (term === q.title || matches.size === 2) {
      completed = true;
      break;
    }
  }
  return {formats: [...matches.values()], complete: completed && unverified.size === 0};
}

function hooplaSearchUrl(q, format) {
  // Use the same format filters as Hoopla's search page.
  const u = new URL(`${HOOPLA_BASE}/search`);
  u.search = new URLSearchParams({
    q: q.title.trim(), scope: "everything", type: "direct", kindId: HOOPLA_FORMAT_FILTERS[format]
  });
  return u.href;
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function waitForTabComplete(tabId, timeout=18000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err) => {
      if (done) return; done = true;
      clearTimeout(timer);
      API.tabs.onUpdated.removeListener(listener);
      err ? reject(err) : resolve();
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    const timer = setTimeout(() => finish(new Error("hoopla tab load timeout")), timeout);
    API.tabs.onUpdated.addListener(listener);
    API.tabs.get(tabId).then(t => {
      if (t?.status === "complete") finish();
    }, finish);
  });
}
function scanHoopla(tabId, book, format, detailUrl) {
  return API.tabs.sendMessage(tabId, {type: "RL_HOOPLA_SCAN", book, format, detailUrl}, {frameId: 0}).catch(() => null);
}

async function searchHooplaFormatInTab(q, format) {
  const tab = await API.tabs.create({url: hooplaSearchUrl(q, format), active: false});
  try {
    await waitForTabComplete(tab.id);
    const found = url => ({formats: [{provider: "Hoopla", format, statusText: "Found on Hoopla", url}]});
    const candidates = new Set();
    const started = Date.now();
    const deadline = started + 12000;
    let ready = false;
    let submitted = false;
    while (Date.now() < deadline) {
      const page = await scanHoopla(tab.id, q, format);
      if (page?.match) return found(page.match);
      for (const url of page?.candidates || []) candidates.add(url);
      if (page?.ready) ready = true;
      if (page?.empty && !candidates.size && Date.now() - started > 1500) return {formats: []};
      if (!submitted && page && !ready && Date.now() - started > 1500) {
        submitted = true;
        await API.tabs.sendMessage(tab.id, {type: "RL_HOOPLA_SUBMIT", title: q.title}, {frameId: 0}).catch(() => {});
      }
      await delay(900);
    }

    const maxDetails = 4;
    let complete = ready && candidates.size <= maxDetails;
    for (const url of [...candidates].slice(0, maxDetails)) {
      try {
        await API.tabs.update(tab.id, {url});
        await waitForTabComplete(tab.id, 4500);
        let checked = false;
        for (let attempt = 0; attempt < 4; attempt++) {
          const page = await scanHoopla(tab.id, q, format, url);
          if (page?.match) return found(page.match);
          if (page?.ready) checked = true;
          await delay(400);
        }
        if (!checked) complete = false;
      } catch (_) {
        complete = false;
      }
    }
    return {formats: [], complete};
  } finally {
    try { await API.tabs.remove(tab.id); } catch (_) {}
  }
}

function searchHooplaFormat(q, format) {
  const run = () => searchHooplaFormatInTab(q, format);
  if (format === "eAudiobook") {
    const job = hooplaAudiobookTabQueue.then(run);
    hooplaAudiobookTabQueue = job.catch(() => undefined);
    return job;
  }
  const job = hooplaEbookTabQueue.then(run);
  hooplaEbookTabQueue = job.catch(() => undefined);
  return job;
}

function digitalToFormatRow(d) {
  return {
    format: `${d.provider} ${d.format}`,
    provider:d.provider,
    digital:true,
    statusText:d.statusText || "Found in collection",
    holds:Number.isFinite(d.holds) ? d.holds : null,
    available:Number.isFinite(d.available) ? d.available : null,
    total:Number.isFinite(d.total) ? d.total : null,
    always:!!d.always,
    url:d.url
  };
}
