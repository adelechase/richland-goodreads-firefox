(() => {
  const API = typeof browser !== "undefined" ? browser : chrome;

  function itemUrl(value) {
    if (typeof value !== "string" || !value) return null;
    try {
      const url = new URL(value, location.href);
      if (url.protocol !== "https:" || !/^(?:www\.)?hoopladigital\.com$/.test(url.hostname)) return null;
      if (!/^\/(?:audiobook|ebook|title)\//i.test(url.pathname)) return null;
      url.hash = "";
      url.search = "";
      return url;
    } catch (_) {
      return null;
    }
  }

  function itemKey(url) {
    const path = url.pathname.replace(/\/$/, "");
    return path.match(/\/(\d+)$/)?.[1] || path;
  }

  function formatFrom(text) {
    const key = normalizeBookText(text);
    if (/\baudio ?book\b/.test(key)) return "eAudiobook";
    if (/\be ?book\b/.test(key)) return "eBook";
    return "";
  }

  function authorsFrom(root) {
    const names = [...root.querySelectorAll('[itemprop="author"], [data-testid*="author" i], a[rel="author"], a[href*="/author/"]')]
      .map(el => el.textContent.trim()).filter(Boolean);
    const lines = (root.innerText || "").split(/\n+/).map(line => line.trim()).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(/^(?:written by\b|author\b:?|by\s+)\s*(.*)$/i);
      if (match) names.push((match[1] || lines[i + 1] || "").split(/\s+(?:narrated|read) by\b/i)[0]);
    }
    return names.filter(Boolean);
  }

  function identity(q, authors, isbns = []) {
    if (isbns.some(isbn => isbnMatches(isbn, q.isbn))) return "verified";
    if (!q.author || !authors.length) return "unknown";
    return authors.some(author => authorMatches(author, q.author)) ? "verified" : "different";
  }

  function groupFor(link, url, root) {
    let card = link;
    while (card.parentElement && card.parentElement !== root && !card.matches('article, li, [role="listitem"]')) {
      const parent = card.parentElement;
      if (containsOtherTitle(parent, url)) break;
      card = parent;
    }
    return card;
  }

  function containsOtherTitle(root, expected) {
    return [...root.querySelectorAll("a[href]")].some(link => {
      const url = itemUrl(link.href);
      return url && itemKey(url) !== itemKey(expected);
    });
  }

  function scanSearch(root, q, format) {
    const onSearch = /^\/search\/?$/i.test(location.pathname) &&
      titleMatches(new URL(location.href).searchParams.get("q"), q.title);
    if (!onSearch) return {ready: false};
    const candidates = new Set();
    const seenUrls = new Set();
    for (const link of root.querySelectorAll("a[href]")) {
      const url = itemUrl(link.href);
      if (!url) continue;
      const knownFormat = formatFrom(url.pathname.split("/")[1]);
      if (knownFormat && knownFormat !== format) {
        seenUrls.add(url.href);
        continue;
      }
      const titleSelector = 'h2, h3, h4, [itemprop="name"]';
      const linkTitle = link.querySelector(titleSelector);
      const card = linkTitle ? link : groupFor(link, url, root);
      const titles = [
        (linkTitle || card.querySelector(titleSelector))?.textContent,
        link.querySelector("img[alt]")?.alt?.replace(/\s+-\s+free (?:e ?book|audio ?book)$/i, ""),
        link.getAttribute("aria-label"),
        link.innerText?.split("\n")[0]
      ];
      if (!titles.some(title => titleMatches(title, q.title))) {
        if (titles.some(title => normalizeBookText(title))) seenUrls.add(url.href);
        continue;
      }
      seenUrls.add(url.href);
      const byline = link.querySelector("p.line-clamp-1")?.textContent?.trim();
      const match = identity(q, byline ? [byline] : authorsFrom(card));
      if (match === "different") continue;
      if (knownFormat === format && match === "verified") return {match: url.href, ready: true};
      candidates.add(url.href);
    }
    const empty = /\bno (?:search )?(?:results|titles|matches)\b|\b0 results\b|couldn['’]t find (?:any|a match)/i.test(root.innerText || "");
    return {ready: seenUrls.size > 0 || empty, empty, candidates: [...candidates]};
  }

  function scanDetail(root, q, format, requested) {
    const url = itemUrl(location.href);
    const expected = itemUrl(requested);
    if (!url || !expected || itemKey(url) !== itemKey(expected)) return {ready: false};
    const heading = root.querySelector("h1");
    if (!heading || !heading.textContent.trim()) return {ready: false};
    if (!titleMatches(heading.textContent, q.title)) return {ready: true};
    const pathFormat = formatFrom(url.pathname.split("/")[1]);
    if (pathFormat && pathFormat !== format) return {ready: true};

    let checked = false;
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data;
      try { data = JSON.parse(script.textContent); } catch (_) { continue; }
      for (const book of [data].flat().flatMap(node => node?.["@graph"] || node || [])) {
        const types = [book?.["@type"]].flat().map(type => String(type).split("/").pop());
        if (!types.some(type => type === "Book" || type === "Audiobook") || !titleMatches(book.name, q.title)) continue;
        const bookUrl = book.url ? itemUrl(book.url) : url;
        if (!bookUrl || itemKey(bookUrl) !== itemKey(url)) continue;
        const bookFormat = formatFrom(book.bookFormat || types.join(" ")) || pathFormat;
        if (bookFormat && bookFormat !== format) { checked = true; continue; }
        const creators = [book.author].flat().map(author => typeof author === "string" ? author : author?.name).filter(Boolean);
        const match = identity(q, creators, [book.isbn].flat());
        if (match === "verified" && bookFormat === format) return {ready: true, match: url.href};
        if (match === "different") checked = true;
      }
    }
    if (checked) return {ready: true};

    for (let node = heading; node && !containsOtherTitle(node, url); node = node.parentElement) {
      const label = (node.innerText || "").split("\n").find(line => /^(?:e ?book|audio ?book)$/i.test(line.trim()));
      const pageFormat = pathFormat || formatFrom(label);
      const authors = authorsFrom(node);
      const firstArtist = node.querySelector?.('a[href*="/artist/"]')?.textContent?.trim();
      if (!authors.length && firstArtist) authors.push(firstArtist);
      const match = identity(q, authors);
      if (pageFormat && pageFormat !== format || match === "different") return {ready: true};
      if (pageFormat === format && match === "verified") return {ready: true, match: url.href};
      if (node === root) break;
    }
    return {ready: false};
  }

  function submitSearch(title) {
    const input = [...document.querySelectorAll("input")].find(element =>
      /search/i.test([element.type, element.placeholder, element.getAttribute("aria-label")].join(" ")));
    if (!input) return false;
    input.focus();
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (set) set.call(input, title);
    else input.value = title;
    input.dispatchEvent(new Event("input", {bubbles: true}));
    input.dispatchEvent(new Event("change", {bubbles: true}));
    const form = input.closest("form");
    if (form) form.requestSubmit();
    else {
      const key = {key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true};
      input.dispatchEvent(new KeyboardEvent("keydown", key));
      input.dispatchEvent(new KeyboardEvent("keyup", key));
    }
    return true;
  }

  API.runtime.onMessage.addListener(message => {
    if (message?.type === "RL_HOOPLA_SUBMIT") return Promise.resolve(submitSearch(message.title));
    if (message?.type !== "RL_HOOPLA_SCAN") return;
    const root = document.querySelector("main") || document.body;
    const {book, format, detailUrl} = message;
    if (!root) return Promise.resolve({ready: false});
    return Promise.resolve(detailUrl ? scanDetail(root, book, format, detailUrl) : scanSearch(root, book, format));
  });
})();
