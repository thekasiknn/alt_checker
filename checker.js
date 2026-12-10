(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.AltChecker = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const SIZE_LIMIT = 250 * 1024;
  const HTML_LIMIT = 5 * 1024 * 1024;
  const BODY_READ_LIMIT = 8 * 1024 * 1024;
  const PAGE_TOO_BIG = "That page is larger than 5 MB, so it was not checked. Paste the HTML instead.";
  const PAGE_TIMEOUT = "The request timed out. Try again, or paste the HTML instead.";
  const PAGE_BLOCKED = "Could not fetch that page. The site blocked the browser from reading it, and the backup fetch failed too. Check the address, or paste the page HTML instead.";

  const WEAK = ["image", "img", "photo", "picture", "pic", "alt", "banner", "icon", "logo", "untitled", "null", "undefined", "картинка", "фото", "изображение", "зображення"];
  const LAZY_SRC = ["data-src", "data-lazy-src", "data-original", "data-lazy"];

  function lineOf(src, idx) {
    let n = 1;
    for (let i = 0; i < idx; i++) if (src.charCodeAt(i) === 10) n++;
    return n;
  }

  function isWeak(a) {
    return WEAK.includes(a.toLowerCase()) || /\.(jpe?g|png|gif|webp|svg|avif)$/i.test(a) || /^(img|image|dsc|photo)[-_ ]?\d+/i.test(a);
  }

  function getAlt(tag) {
    const m = tag.match(/\salt\s*=\s*(\{\s*["'`]([^"'`]*)["'`]\s*\}|\{([^}]*)\}|"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!m) return /\salt(\s|\/?>|$)/i.test(tag) ? "" : null;
    if (m[2] !== undefined) return m[2];
    if (m[3] !== undefined) return "{" + m[3] + "}";
    if (m[4] !== undefined) return m[4];
    if (m[5] !== undefined) return m[5];
    return m[6] || "";
  }

  function isAltKey(k) {
    return k.toLowerCase() === "alt" || /(^|[_-])alt([_-]|$)/i.test(k) || /^alt[A-Z]/.test(k) || /[a-z]Alt([A-Z]|$)/.test(k);
  }

  function enclosing(src, idx) {
    let d = 0, s = -1, e = -1;
    for (let i = idx; i >= 0; i--) {
      const c = src[i];
      if (c === "}") d++;
      else if (c === "{") {
        if (d === 0) { s = i; break; }
        d--;
      }
    }
    if (s < 0) return "";
    d = 0;
    for (let i = s + 1; i < src.length; i++) {
      const c = src[i];
      if (c === "{") d++;
      else if (c === "}") {
        if (d === 0) { e = i; break; }
        d--;
      }
    }
    return e < 0 ? "" : src.slice(s, e + 1);
  }

  function jsonUnescape(s) {
    try { return JSON.parse('"' + s + '"'); }
    catch { return s.replace(/\\\//g, "/"); }
  }

  function eachImageField(obj, fn) {
    const re = /"(mobile|desktop|retina|tablet|src|url|image|image_url|imageUrl|imageSrc|img|href)"\s*:\s*"((?:[^"\\]|\\.)*)"/gi;
    let m;
    while ((m = re.exec(obj)) !== null) fn(m[1], m[2]);
  }

  function imageState(obj) {
    let found = false, filled = false;
    eachImageField(obj, function (_key, raw) {
      found = true;
      if (raw.trim() !== "") filled = true;
    });
    return !found ? "unknown" : (filled ? "has" : "none");
  }

  function looksLikeImagePath(value) {
    return /\.(?:avif|bmp|gif|jpe?g|png|svg|tiff?|webp)(?:$|[?#])/i.test(value) || /^data:image\//i.test(value);
  }

  function imageUrlsIn(obj) {
    const urls = [];
    eachImageField(obj, function (key, raw) {
      const value = jsonUnescape(raw).trim();
      if (!value) return;
      if (key.toLowerCase() === "href" && !looksLikeImagePath(value)) return;
      urls.push({ attr: key, raw: value });
    });
    return urls;
  }

  function getAttr(tag, name) {
    const re = new RegExp("\\s" + name + "\\s*=\\s*(\\{\\s*(['\"`])([\\s\\S]*?)\\2\\s*\\}|\\{([\\s\\S]*?)\\}|\"([^\"]*)\"|'([^']*)'|([^\\s\"'<>`]+))", "i");
    const m = tag.match(re);
    if (!m) return null;
    if (m[3] !== undefined && m[2]) {
      if (m[2] === "`" && m[3].includes("${")) return { dynamic: true, raw: m[3] };
      return { value: m[3] };
    }
    if (m[4] !== undefined) return { dynamic: true, raw: m[4] };
    if (m[5] !== undefined) return { value: m[5] };
    if (m[6] !== undefined) return { value: m[6] };
    if (m[7] !== undefined) return { value: m[7] };
    return null;
  }

  function parseSrcset(value) {
    if (!value) return [];
    const v = String(value).trim();
    if (!v || v.startsWith("{")) return [];
    const parts = [];
    let buf = "";
    let inData = false;
    for (let i = 0; i < v.length; i++) {
      const c = v[i];
      if (c === "," && !inData) {
        if (buf.trim()) parts.push(buf);
        buf = "";
        continue;
      }
      buf += c;
      if (!inData && /^\s*data:/i.test(buf)) inData = true;
      if (inData && /\s/.test(c) && buf.includes(",")) inData = false;
    }
    if (buf.trim()) parts.push(buf);
    return parts.map(function (part) { return part.trim().split(/\s+/)[0]; }).filter(Boolean);
  }

  function extractTagUrls(tag) {
    const urls = [];
    function push(attr, raw) {
      if (raw == null) return;
      const value = String(raw).trim();
      if (!value) return;
      urls.push({ attr: attr, raw: value });
    }
    const src = getAttr(tag, "src");
    if (src) {
      if (src.dynamic) urls.push({ attr: "src", raw: src.raw, dynamic: true });
      else push("src", src.value);
    }
    for (let i = 0; i < LAZY_SRC.length; i++) {
      const name = LAZY_SRC[i];
      const attr = getAttr(tag, name);
      if (!attr) continue;
      if (attr.dynamic) urls.push({ attr: name, raw: attr.raw, dynamic: true });
      else push(name, attr.value);
    }
    const setNames = ["srcset", "data-srcset"];
    for (let i = 0; i < setNames.length; i++) {
      const name = setNames[i];
      const attr = getAttr(tag, name);
      if (!attr) continue;
      if (attr.dynamic) {
        urls.push({ attr: name, raw: attr.raw, dynamic: true });
        continue;
      }
      const list = parseSrcset(attr.value);
      for (let j = 0; j < list.length; j++) push(name, list[j]);
    }
    return urls;
  }

  function attachPictureSources(src, images) {
    const re = /<picture\b[^>]*>([\s\S]*?)<\/picture>/gi;
    let m;
    while ((m = re.exec(src)) !== null) {
      const block = m[1];
      const innerStart = m.index + m[0].indexOf(block);
      const extras = [];
      const sourceRe = /<source\b[^>]*>/gi;
      let s;
      while ((s = sourceRe.exec(block)) !== null) {
        const found = extractTagUrls(s[0]);
        for (let i = 0; i < found.length; i++) extras.push(found[i]);
      }
      if (!extras.length) continue;
      const imgRe = /<(img|Image)\b[^>]*>/gi;
      let im;
      while ((im = imgRe.exec(block)) !== null) {
        const abs = innerStart + im.index;
        for (let i = 0; i < images.length; i++) {
          if (images[i].index === abs) images[i].urls.push.apply(images[i].urls, extras);
        }
      }
    }
  }

  function check(src) {
    src = String(src || "");
    const issues = [], unused = [], images = [];
    let total = 0, m;
    const re = /<(img|Image|area)\b[^>]*>|<input\b[^>]*type\s*=\s*["']?image["']?[^>]*>/gi;
    while ((m = re.exec(src)) !== null) {
      total++;
      const tag = m[0], line = lineOf(src, m.index), alt = getAlt(tag);
      let altKind, altText = "";
      if (alt === null) {
        altKind = "missing";
        issues.push({ line: line, kind: "missing", tag: tag, alt: "", index: m.index });
      } else {
        const a = alt.trim();
        altText = a;
        if (a === "") {
          altKind = "empty";
          issues.push({ line: line, kind: "empty", tag: tag, alt: "", index: m.index });
        } else if (isWeak(a)) {
          altKind = "weak";
          issues.push({ line: line, kind: "weak", tag: tag, alt: a, index: m.index });
        } else altKind = "ok";
      }
      images.push({ index: m.index, line: line, tag: tag, alt: altText, altKind: altKind, urls: extractTagUrls(tag) });
    }
    attachPictureSources(src, images);
    const re2 = /"([A-Za-z0-9_\-]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
    while ((m = re2.exec(src)) !== null) {
      if (!isAltKey(m[1])) continue;
      total++;
      const line = lineOf(src, m.index), tag = m[0], a = m[2].trim();
      const block = enclosing(src, m.index);
      const urls = imageUrlsIn(block);
      if (a !== "" && !isWeak(a)) {
        images.push({ index: m.index, line: line, tag: tag, alt: a, altKind: "ok", urls: urls });
        continue;
      }
      const st = imageState(block);
      if (a === "") {
        if (st === "none") {
          unused.push({ line: line, kind: "unused", tag: tag, alt: "", index: m.index });
          images.push({ index: m.index, line: line, tag: tag, alt: "", altKind: "unused", urls: urls, skipSize: true });
        } else {
          issues.push({ line: line, kind: "empty", tag: tag, alt: "", index: m.index });
          images.push({ index: m.index, line: line, tag: tag, alt: "", altKind: "empty", urls: urls });
        }
      } else {
        issues.push({ line: line, kind: "weak", tag: tag, alt: a, index: m.index });
        images.push({ index: m.index, line: line, tag: tag, alt: a, altKind: "weak", urls: urls });
      }
    }
    issues.sort(function (x, y) { return x.line - y.line; });
    unused.sort(function (x, y) { return x.line - y.line; });
    images.sort(function (x, y) { return x.line - y.line || x.index - y.index; });
    return { issues: issues, unused: unused, total: total, images: images };
  }

  function isPlaceholder(raw) {
    if (!raw) return true;
    const v = String(raw).trim();
    if (!v || v === "#" || /^about:blank$/i.test(v)) return true;
    if (/^data:image\//i.test(v) && v.length < 512) return true;
    if (/\/(?:blank|pixel|placeholder|spacer|transparent)(?:[^/]*)\.(?:gif|png|svg|jpe?g|webp)(?:$|[?#])/i.test(v)) return true;
    return false;
  }

  function resolveUrl(raw, baseUrl) {
    if (raw == null) return { kind: "empty" };
    const v = String(raw).trim();
    if (!v) return { kind: "empty" };
    if (v.startsWith("{") || v.includes("${")) return { kind: "dynamic", raw: v };
    if (/^data:/i.test(v)) return { kind: "data", url: v, raw: v };
    if (/^blob:/i.test(v)) return { kind: "blob", raw: v };
    if (/^(?:javascript|vbscript):/i.test(v)) return { kind: "invalid", raw: v };
    try {
      if (/^https?:\/\//i.test(v)) return { kind: "absolute", url: new URL(v).href, raw: v };
      if (v.startsWith("//")) {
        const proto = baseUrl ? new URL(baseUrl).protocol : "https:";
        return { kind: "absolute", url: new URL(proto + v).href, raw: v };
      }
      if (!baseUrl) return { kind: "relative", raw: v };
      return { kind: "absolute", url: new URL(v, baseUrl).href, raw: v };
    } catch (e) {
      return { kind: "invalid", raw: v };
    }
  }

  function findBaseHref(html, documentUrl) {
    const m = String(html || "").match(/<base\b[^>]*>/i);
    if (!m || !documentUrl) return documentUrl || "";
    const href = getAttr(m[0], "href");
    if (!href || href.dynamic || !href.value) return documentUrl;
    try { return new URL(href.value, documentUrl).href; }
    catch (e) { return documentUrl; }
  }

  function targetReason(target) {
    if (!target) return "No image address";
    if (target.kind === "relative") return "Relative address. Use Page URL to resolve it.";
    if (target.kind === "dynamic") return "Dynamic source (not a fixed link).";
    if (target.kind === "blob") return "Temporary browser address.";
    if (target.kind === "invalid") return "Not a usable address.";
    return "No image address";
  }

  function targetsForImage(image, baseUrl) {
    if (!image || image.skipSize || image.altKind === "unused") return { skip: true, targets: [], fallback: null, preview: null };
    const all = [];
    const urls = image.urls || [];
    for (let i = 0; i < urls.length; i++) {
      const item = urls[i];
      if (item.dynamic) {
        all.push({ kind: "dynamic", attr: item.attr, raw: item.raw });
        continue;
      }
      const resolved = resolveUrl(item.raw, baseUrl);
      resolved.attr = item.attr;
      all.push(resolved);
    }
    const measurable = all.filter(function (t) { return (t.kind === "absolute" || t.kind === "data") && t.url; });
    const real = measurable.filter(function (t) { return !isPlaceholder(t.raw || t.url); });
    const chosen = real.length ? real : measurable;
    const seen = new Set();
    const targets = [];
    for (let i = 0; i < chosen.length; i++) {
      if (seen.has(chosen[i].url)) continue;
      seen.add(chosen[i].url);
      targets.push(chosen[i]);
    }
    const preview = pickPreview(targets) || pickPreview(measurable);
    const fallback = targets.length ? null : (all.find(function (t) { return t.kind === "relative"; })
      || all.find(function (t) { return t.kind === "dynamic"; })
      || all.find(function (t) { return t.kind === "blob" || t.kind === "invalid"; })
      || null);
    return { skip: false, targets: targets, fallback: fallback, preview: preview };
  }

  function pickPreview(list) {
    if (!list || !list.length) return null;
    const prefer = ["data-src", "data-lazy-src", "data-original", "data-lazy", "src", "srcset", "data-srcset"];
    for (let i = 0; i < prefer.length; i++) {
      for (let j = 0; j < list.length; j++) if (list[j].attr === prefer[i]) return list[j];
    }
    return list[0];
  }

  function isDisplayUrl(url) {
    if (!url) return false;
    if (/^data:image\//i.test(url)) return true;
    try {
      const u = new URL(url);
      return u.protocol === "http:" || u.protocol === "https:";
    } catch (e) {
      return false;
    }
  }

  function dataUrlSize(url) {
    const comma = String(url).indexOf(",");
    if (comma < 5) return null;
    const meta = url.slice(0, comma);
    const data = url.slice(comma + 1);
    if (/;base64/i.test(meta)) {
      const clean = data.replace(/\s/g, "");
      if (!clean) return 0;
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
      const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
      return Math.floor((clean.length * 3) / 4) - pad;
    }
    try { return new TextEncoder().encode(decodeURIComponent(data)).length; }
    catch (e) { return new TextEncoder().encode(data).length; }
  }

  function formatSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024) return bytes + " B";
    const kb = bytes / 1024;
    if (bytes > SIZE_LIMIT && kb < 251) {
      const one = kb.toFixed(1);
      if (Number(one) * 1024 > SIZE_LIMIT) return one + " KB";
      return bytes.toLocaleString("en-US") + " bytes";
    }
    if (kb < 1024) {
      if (kb < 10) return kb.toFixed(1) + " KB";
      return Math.round(kb) + " KB";
    }
    const mb = kb / 1024;
    if (mb < 10) return mb.toFixed(1) + " MB";
    return Math.round(mb) + " MB";
  }

  function classifyBytes(bytes) {
    if (bytes == null || !Number.isFinite(bytes)) return "unknown";
    return bytes > SIZE_LIMIT ? "over" : "ok";
  }

  function parsePageUrl(input) {
    const s = String(input || "").trim();
    if (!s) return { error: "Enter a page address, like https://example.com/about." };
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(s);
    const knownScheme = scheme && /^(https?|ftp|file|javascript|data|mailto|blob|ws|wss)$/i.test(scheme[1]);
    let u = null;
    try {
      if (knownScheme) u = new URL(s);
      else {
        const local = /^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(s);
        u = new URL((local ? "http://" : "https://") + s);
      }
    } catch (e) {
      return { error: "That does not look like a page address." };
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "Use an http or https address." };
    if (!u.hostname || (!u.hostname.includes(".") && u.hostname !== "localhost")) {
      return { error: "Enter a full page address, like https://example.com/about." };
    }
    return { url: u.href };
  }

  function proxyUrl(url) {
    return "https://proxy.cors.dev/raw?url=" + encodeURIComponent(url);
  }

  function hexletUrl(url) {
    return "https://allorigins.hexlet.app/get?url=" + encodeURIComponent(url);
  }

  function headerGet(headers, name) {
    if (!headers) return null;
    if (typeof headers.get === "function") return headers.get(name);
    const key = name.toLowerCase();
    if (headers[key] != null) return headers[key];
    if (headers[name] != null) return headers[name];
    return null;
  }

  function parseLen(value) {
    if (value == null || value === "") return null;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return n;
  }

  function combineSignals(signal, ms) {
    const timeout = AbortSignal.timeout(ms);
    if (!signal) return timeout;
    return AbortSignal.any([signal, timeout]);
  }

  async function request(fetchImpl, url, options) {
    const opts = options || {};
    const method = opts.method || "GET";
    const outer = opts.signal;
    if (outer && outer.aborted) return { ok: false, status: 0, threw: true, aborted: true };
    try {
      const res = await fetchImpl(url, {
        method: method,
        redirect: "follow",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-cache",
        signal: combineSignals(outer, opts.timeout || 20000),
        headers: { Accept: "*/*" }
      });
      return {
        ok: !!res.ok,
        status: res.status || 0,
        finalUrl: res.url || url,
        contentType: headerGet(res.headers, "content-type") || "",
        contentLength: parseLen(headerGet(res.headers, "content-length")),
        corsError: headerGet(res.headers, "x-cors-error") || "",
        corsSource: headerGet(res.headers, "x-cors-source") || "",
        res: res
      };
    } catch (e) {
      const aborted = !!(outer && outer.aborted);
      const timedOut = !!(e && (e.name === "AbortError" || e.name === "TimeoutError") && !aborted);
      return { ok: false, status: 0, threw: true, aborted: aborted, timeout: timedOut };
    }
  }

  async function cancelBody(res) {
    try {
      if (res && res.body && typeof res.body.cancel === "function") await res.body.cancel();
    } catch (e) { /* ignore */ }
  }

  async function readBodySize(res, limit) {
    const cap = limit || BODY_READ_LIMIT;
    if (!res || !res.body || typeof res.body.getReader !== "function") {
      if (res && typeof res.blob === "function") {
        const blob = await res.blob();
        return { bytes: blob.size, error: null };
      }
      if (res && typeof res.text === "function") {
        const text = await res.text();
        return { bytes: new TextEncoder().encode(text).length, error: null };
      }
      return null;
    }
    const reader = res.body.getReader();
    let total = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value ? step.value.byteLength : 0;
      if (total > cap) {
        try { await reader.cancel(); } catch (e) { /* ignore */ }
        return { bytes: null, error: "Larger than 8 MB", overLimit: true };
      }
    }
    return { bytes: total, error: null };
  }

  async function sizeFromGet(info) {
    if (!info || !info.ok || !info.res) return null;
    if (info.corsError === "response_too_large" || info.status === 413) {
      return { bytes: null, error: "Larger than 6 MB", overLimit: true };
    }
    if (info.contentLength != null) {
      await cancelBody(info.res);
      return { bytes: info.contentLength, error: null };
    }
    try { return await readBodySize(info.res, BODY_READ_LIMIT); }
    catch (e) {
      if (e && (e.name === "AbortError" || e.name === "TimeoutError")) return { bytes: null, error: "Timed out", timeout: true };
      return null;
    }
  }

  function statusError(status) {
    if (status === 404 || status === 410) return "Not found (404)";
    if (status === 403) return "Blocked (403)";
    if (status === 401) return "Blocked (401)";
    return "HTTP " + status;
  }

  function pageStatusError(status) {
    if (status === 404 || status === 410) return "That page returned 404 Not Found.";
    if (status === 403) return "That page returned 403 Forbidden.";
    if (status === 401) return "That page returned 401 Unauthorized. The check can only read public pages.";
    return "That page returned HTTP " + status + ".";
  }

  function isHtmlType(type) {
    const t = String(type || "").toLowerCase();
    return t.includes("text/html") || t.includes("application/xhtml");
  }

  function looksLikeHtml(text) {
    const s = String(text || "").slice(0, 4000).trim().toLowerCase();
    return s.startsWith("<!doctype") || s.startsWith("<html") || s.startsWith("<head") || s.startsWith("<body") || /<img[\s>]/.test(s) || /<title[\s>]/.test(s);
  }

  async function readHtml(info) {
    const type = String(info.contentType || "").toLowerCase();
    if (info.contentLength != null && info.contentLength > HTML_LIMIT) return { error: PAGE_TOO_BIG };
    const obviousOther = type && !isHtmlType(type) && !type.startsWith("text/plain") && !type.includes("octet-stream") && !type.includes("xml");
    if (obviousOther && (type.includes("image/") || type.includes("json") || type.includes("pdf") || type.includes("javascript") || type.includes("css"))) {
      return { error: "That address did not return a web page (" + type.split(";")[0] + "). Paste the HTML instead." };
    }
    let html = "";
    try { html = await info.res.text(); }
    catch (e) { return { error: "The page could not be read." }; }
    if (html.length > HTML_LIMIT) return { error: PAGE_TOO_BIG };
    if (isHtmlType(type) || looksLikeHtml(html)) return { html: html };
    const label = type ? type.split(";")[0] : "";
    return { error: "That address did not return a web page" + (label ? " (" + label + ")" : "") + ". Paste the HTML instead." };
  }

  async function measureOrigin(fetchImpl, url, signal, getOnNetworkError) {
    const head = await request(fetchImpl, url, { method: "HEAD", signal: signal, timeout: 12000 });
    if (head.aborted) return { done: true, result: { bytes: null, aborted: true, error: "Cancelled" } };
    if (head.ok && head.contentLength > 0) return { done: true, result: { bytes: head.contentLength, error: null } };
    if (head.status === 404 || head.status === 410) return { done: true, result: { bytes: null, error: statusError(head.status) } };
    if (head.timeout) return { done: false, result: { bytes: null, error: "Timed out", timeout: true } };
    if (head.threw && !getOnNetworkError) return { done: false, result: { bytes: null, error: "Could not fetch" } };

    const get = await request(fetchImpl, url, { method: "GET", signal: signal, timeout: 20000 });
    if (get.aborted) return { done: true, result: { bytes: null, aborted: true, error: "Cancelled" } };
    if (get.corsError === "response_too_large" || get.status === 413) {
      return { done: true, result: { bytes: null, error: "Larger than 6 MB", overLimit: true } };
    }
    if (get.ok) {
      const sized = await sizeFromGet(get);
      if (sized && (sized.bytes != null || sized.overLimit)) return { done: true, result: sized };
    }
    if (get.status === 404 || get.status === 410) return { done: true, result: { bytes: null, error: statusError(get.status) } };
    if (get.timeout) return { done: false, result: { bytes: null, error: "Timed out", timeout: true } };
    if (get.threw) return { done: false, result: { bytes: null, error: "Could not fetch" } };
    if (get.corsError === "owner_opted_out") return { done: true, result: { bytes: null, error: "The host blocks proxy fetches." } };
    return { done: false, result: { bytes: null, error: get.status ? statusError(get.status) : "Could not fetch" } };
  }

  async function measureUrl(url, fetchImpl, signal) {
    if (signal && signal.aborted) return { bytes: null, aborted: true, error: "Cancelled" };
    if (typeof url === "string" && /^data:/i.test(url)) {
      const bytes = dataUrlSize(url);
      if (bytes == null) return { bytes: null, error: "Could not read that inline image" };
      return { bytes: bytes, error: null };
    }
    const direct = await measureOrigin(fetchImpl || fetch, url, signal, false);
    if (direct.done) return direct.result;
    const proxied = await measureOrigin(fetchImpl || fetch, proxyUrl(url), signal, true);
    if (proxied.done) return proxied.result;
    if (proxied.result && proxied.result.timeout) return proxied.result;
    if (direct.result && direct.result.timeout) return direct.result;
    return proxied.result || direct.result || { bytes: null, error: "Could not fetch" };
  }

  async function fetchPage(pageUrl, fetchImpl, signal) {
    const fetchFn = fetchImpl || fetch;
    const direct = await request(fetchFn, pageUrl, { method: "GET", signal: signal, timeout: 20000 });
    if (direct.aborted) return { aborted: true };
    if (direct.ok) {
      const parsed = await readHtml(direct);
      if (parsed.html != null) return { html: parsed.html, finalUrl: direct.finalUrl || pageUrl, via: "direct" };
      if (parsed.error) return { error: parsed.error };
    } else if (direct.status >= 400 && !direct.threw) {
      return { error: pageStatusError(direct.status) };
    }

    const proxied = await request(fetchFn, proxyUrl(pageUrl), { method: "GET", signal: signal, timeout: 20000 });
    if (proxied.aborted) return { aborted: true };
    if (proxied.corsError === "response_too_large" || (proxied.contentLength != null && proxied.contentLength > HTML_LIMIT)) {
      return { error: PAGE_TOO_BIG };
    }
    if (proxied.ok) {
      const parsed = await readHtml(proxied);
      if (parsed.html != null) return { html: parsed.html, finalUrl: pageUrl, via: "proxy" };
      if (parsed.error && proxied.corsSource === "upstream") return { error: parsed.error };
    } else if ((proxied.status === 404 || proxied.status === 410 || proxied.status === 401 || proxied.status === 403) && (proxied.corsSource === "upstream" || proxied.corsSource === "")) {
      if (proxied.corsSource === "upstream" || proxied.status === 404 || proxied.status === 401) {
        return { error: pageStatusError(proxied.status) };
      }
    }
    if (proxied.corsError === "owner_opted_out") {
      return { error: "That site blocks proxy fetches. Paste the page HTML instead." };
    }
    if (proxied.corsError === "upstream_timeout" || proxied.timeout) {
      /* try the second proxy before giving up */
    }

    const hexlet = await request(fetchFn, hexletUrl(pageUrl), { method: "GET", signal: signal, timeout: 20000 });
    if (hexlet.aborted) return { aborted: true };
    if (hexlet.ok && hexlet.res && typeof hexlet.res.text === "function") {
      try {
        const data = JSON.parse(await hexlet.res.text());
        if (data && typeof data.contents === "string") {
          if (data.contents.length > HTML_LIMIT) return { error: PAGE_TOO_BIG };
          if (looksLikeHtml(data.contents)) return { html: data.contents, finalUrl: pageUrl, via: "proxy" };
        }
      } catch (e) { /* try the message below */ }
    }

    if (direct.timeout || proxied.timeout || hexlet.timeout || proxied.corsError === "upstream_timeout") return { error: PAGE_TIMEOUT };
    if (proxied.status >= 400 && proxied.corsSource === "upstream") return { error: pageStatusError(proxied.status) };
    return { error: PAGE_BLOCKED };
  }

  return {
    SIZE_LIMIT: SIZE_LIMIT,
    HTML_LIMIT: HTML_LIMIT,
    check: check,
    parsePageUrl: parsePageUrl,
    findBaseHref: findBaseHref,
    targetsForImage: targetsForImage,
    targetReason: targetReason,
    formatSize: formatSize,
    classifyBytes: classifyBytes,
    dataUrlSize: dataUrlSize,
    fetchPage: fetchPage,
    measureUrl: measureUrl,
    proxyUrl: proxyUrl,
    isDisplayUrl: isDisplayUrl,
    resolveUrl: resolveUrl,
    parseSrcset: parseSrcset
  };
});
