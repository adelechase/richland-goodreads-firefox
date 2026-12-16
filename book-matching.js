function normalizeBookText(value) {
  return String(value ?? "").normalize("NFKD").toLowerCase()
    .replace(/\p{M}/gu, "").replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function titleMatches(actual, expected) {
  function key(value) {
    return normalizeBookText(String(value ?? "")
      .replace(/\s*\[(?:sound recording|electronic resource|large print|text|ebook|audiobook)\]/gi, "")
      .replace(/\s*[:(]\s*a novel\)?\s*$/i, ""));
  }
  const wanted = key(expected);
  return Boolean(wanted) && key(actual) === wanted;
}

function authorMatches(actual, expected) {
  function key(value) {
    const [name, next] = String(value ?? "").split(",").map(part => part.trim());
    if (next && !/^(?:\d|(?:author|writer)\b)/i.test(next)) {
      if (/^(?:jr|sr|ii|iii|iv)\.?$/i.test(next)) return normalizeBookText(`${name} ${next}`);
      return normalizeBookText(`${next} ${name}`);
    }
    return normalizeBookText(name);
  }
  const wanted = key(expected);
  return Boolean(wanted) && key(actual) === wanted;
}

function isbnMatches(actual, expected) {
  function key(value) {
    const isbn = String(value ?? "").replace(/[\s-]/g, "").toUpperCase();
    if (/^\d{9}[\dX]$/.test(isbn)) {
      const check = [...isbn].reduce((sum, digit, i) => sum + (digit === "X" ? 10 : Number(digit)) * (10 - i), 0);
      return check % 11 === 0 ? "978" + isbn.slice(0, 9) : "";
    }
    if (/^97[89]\d{10}$/.test(isbn)) {
      const check = [...isbn].reduce((sum, digit, i) => sum + Number(digit) * (i % 2 ? 3 : 1), 0);
      return check % 10 === 0 ? isbn.slice(0, 12) : "";
    }
    return "";
  }
  const wanted = key(expected);
  return Boolean(wanted) && key(actual) === wanted;
}
