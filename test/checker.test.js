const test = require("node:test");
const assert = require("node:assert/strict");
const {
  SIZE_LIMIT,
  check,
  parsePageUrl,
  findBaseHref,
  targetsForImage,
  targetReason,
  formatSize,
  classifyBytes,
  dataUrlSize,
  fetchPage,
  measureUrl,
  parseSrcset
} = require("../checker.js");

const SAMPLE = `<img src="hero.jpg">
<img src="logo.png" alt="">
<img src="team.jpg" alt="photo">
<img src="cat.jpg" alt="Ginger cat sleeping on a windowsill">
{"background": {"background_image_alt": "", "desktop": "/img/bg.jpg"}}`;

function fake(options) {
  const opts = options || {};
  const status = opts.status == null ? 200 : opts.status;
  const headers = {};
  for (const key of Object.keys(opts.headers || {})) headers[key.toLowerCase()] = String(opts.headers[key]);
  const text = opts.text == null ? "" : opts.text;
  const bytes = new TextEncoder().encode(text);
  return {
    ok: opts.ok != null ? opts.ok : status >= 200 && status < 300,
    status: status,
    url: opts.url || "",
    headers: { get: function (name) { return headers[String(name).toLowerCase()] || null; } },
    text: async function () { return text; },
    blob: async function () { return { size: bytes.length }; },
    body: {
      cancel: async function () {},
      getReader: function () {
        let sent = false;
        return {
          read: async function () {
            if (sent || !bytes.length) return { done: true };
            sent = true;
            return { done: false, value: bytes };
          },
          cancel: async function () {}
        };
      }
    }
  };
}

test("sample code keeps the original alt results", function () {
  const result = check(SAMPLE);
  assert.equal(result.total, 5);
  assert.equal(result.unused.length, 0);
  assert.deepEqual(result.issues.map(function (issue) { return issue.line + ":" + issue.kind; }), [
    "1:missing",
    "2:empty",
    "3:weak",
    "5:empty"
  ]);
  assert.equal(result.issues[2].alt, "photo");
  assert.equal(result.images.length, 5);
  assert.equal(result.images[3].altKind, "ok");
  assert.equal(result.images[3].alt, "Ginger cat sleeping on a windowsill");
});

test("empty image slots stay out of the problem list", function () {
  const result = check('{"alt_text":"","mobile":"","desktop":""}');
  assert.equal(result.issues.length, 0);
  assert.equal(result.unused.length, 1);
  assert.equal(result.unused[0].kind, "unused");
  assert.equal(result.images[0].skipSize, true);
});

test("a proper JSON alt is not a problem and keeps its image URL", function () {
  const result = check('{"alt":"A closed bookstore on a rainy street","src":"https:\\/\\/cdn.example.com\\/shop.jpg"}');
  assert.equal(result.issues.length, 0);
  assert.equal(result.total, 1);
  const targets = targetsForImage(result.images[0], null);
  assert.equal(targets.targets[0].url, "https://cdn.example.com/shop.jpg");
});

test("src, srcset, and lazy attributes are read without mixing them up", function () {
  const result = check('<img alt="A hill" src="keep.jpg" srcset="small.jpg 480w, large.jpg 800w" data-src="lazy.jpg" data-srcset="lazy-small.jpg 1x, lazy-large.jpg 2x">');
  assert.deepEqual(result.images[0].urls.map(function (item) { return item.attr + ":" + item.raw; }), [
    "src:keep.jpg",
    "data-src:lazy.jpg",
    "srcset:small.jpg",
    "srcset:large.jpg",
    "data-srcset:lazy-small.jpg",
    "data-srcset:lazy-large.jpg"
  ]);
});

test("JSX string sources are read and expressions stay dynamic", function () {
  const result = check('<Image src={"https://cdn.example.com/a.jpg"} alt={"A barn"} /><img src={photo} alt="A barn door" />');
  assert.equal(result.images[0].urls[0].raw, "https://cdn.example.com/a.jpg");
  assert.equal(result.images[1].urls[0].dynamic, true);
  const dynamic = targetsForImage(result.images[1], "https://ex.com/");
  assert.equal(dynamic.targets.length, 0);
  assert.match(targetReason(dynamic.fallback), /Dynamic source/);
});

test("relative image URLs resolve against the page and its base href", function () {
  const html = '<base href="/img/"><picture><source srcset="wide.jpg 800w, narrow.jpg 400w"><img src="fallback.jpg" alt="A red barn in snow"></picture>';
  const base = findBaseHref(html, "https://ex.com/blog/post");
  assert.equal(base, "https://ex.com/img/");
  const result = check(html);
  const urls = targetsForImage(result.images[0], base).targets.map(function (item) { return item.url; }).sort();
  assert.deepEqual(urls, [
    "https://ex.com/img/fallback.jpg",
    "https://ex.com/img/narrow.jpg",
    "https://ex.com/img/wide.jpg"
  ]);
});

test("lazy data-src replaces a tiny placeholder", function () {
  const html = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="photos/cat.jpg" alt="A striped cat">';
  const targets = targetsForImage(check(html).images[0], "https://ex.com/gallery/");
  assert.deepEqual(targets.targets.map(function (item) { return item.url; }), ["https://ex.com/gallery/photos/cat.jpg"]);
});

test("code mode leaves relative URLs unresolved and still accepts absolute ones", function () {
  const relative = targetsForImage(check('<img src="/img/a.jpg" alt="A door">').images[0], null);
  assert.equal(relative.targets.length, 0);
  assert.match(targetReason(relative.fallback), /Relative address/);
  const absolute = targetsForImage(check('<img src="//cdn.example.com/a.jpg" alt="A door">').images[0], null);
  assert.equal(absolute.targets[0].url, "https://cdn.example.com/a.jpg");
});

test("page addresses", function () {
  assert.equal(parsePageUrl("example.com/about").url, "https://example.com/about");
  assert.equal(parsePageUrl("https://example.com/a").url, "https://example.com/a");
  assert.equal(parsePageUrl("localhost:8080/fixtures/page.html").url, "http://localhost:8080/fixtures/page.html");
  assert.equal(parsePageUrl("http://127.0.0.1:9/a").url, "http://127.0.0.1:9/a");
  assert.match(parsePageUrl("").error, /page address/);
  assert.match(parsePageUrl("javascript:alert(1)").error, /http or https/);
  assert.match(parsePageUrl("ftp://example.com/a").error, /http or https/);
});

test("size limit is 250 × 1024 bytes and the label stays clear at the boundary", function () {
  assert.equal(SIZE_LIMIT, 250 * 1024);
  assert.equal(classifyBytes(SIZE_LIMIT), "ok");
  assert.equal(classifyBytes(SIZE_LIMIT + 1), "over");
  assert.equal(classifyBytes(0), "ok");
  assert.equal(classifyBytes(null), "unknown");
  assert.equal(formatSize(SIZE_LIMIT), "250 KB");
  assert.equal(formatSize(SIZE_LIMIT + 1), "256,001 bytes");
  assert.equal(formatSize(260 * 1024), "260 KB");
  assert.equal(formatSize(900), "900 B");
  assert.equal(formatSize(1536), "1.5 KB");
  assert.equal(formatSize(1024 * 1024), "1.0 MB");
});

test("data URL size is the decoded byte length", function () {
  const b64 = Buffer.from("hello").toString("base64");
  assert.equal(dataUrlSize("data:image/gif;base64," + b64), 5);
  assert.equal(dataUrlSize("data:image/svg+xml,hi%20there"), 8);
});

test("srcset splits candidates and keeps data URLs intact", function () {
  assert.deepEqual(parseSrcset("a.jpg 480w, b.jpg 800w"), ["a.jpg", "b.jpg"]);
  assert.deepEqual(parseSrcset("data:image/gif;base64,R0lGODlhAQABAAAAACw="), ["data:image/gif;base64,R0lGODlhAQABAAAAACw="]);
});

test("measureUrl uses Content-Length from HEAD and does not download", async function () {
  const calls = [];
  const fetchImpl = async function (url, init) {
    calls.push(init.method + " " + url);
    if (String(url).includes("proxy.cors.dev")) throw new Error("proxy should not be called");
    if (init.method !== "HEAD") throw new Error("GET should not be called");
    return fake({ status: 200, headers: { "content-length": "35588", "content-type": "image/jpeg" } });
  };
  const result = await measureUrl("https://cdn.example.com/a.jpg", fetchImpl);
  assert.equal(result.bytes, 35588);
  assert.equal(calls.length, 1);
});

test("measureUrl falls back to GET when HEAD is not allowed", async function () {
  const fetchImpl = async function (url, init) {
    if (String(url).includes("proxy.cors.dev")) throw new Error("proxy should not be called");
    if (init.method === "HEAD") return fake({ status: 405 });
    return fake({ status: 200, headers: { "content-type": "image/jpeg" }, text: "0123456789" });
  };
  const result = await measureUrl("https://cdn.example.com/a.jpg", fetchImpl);
  assert.equal(result.bytes, 10);
});

test("measureUrl uses the proxy when the browser is blocked", async function () {
  const fetchImpl = async function (url, init) {
    if (!String(url).includes("proxy.cors.dev")) throw new TypeError("Failed to fetch");
    assert.match(url, /cdn\.example\.com%2Fa\.jpg/);
    if (init.method === "HEAD") return fake({ status: 200, headers: { "content-length": "577" } });
    throw new Error("GET should not be called");
  };
  const result = await measureUrl("https://cdn.example.com/a.jpg", fetchImpl);
  assert.equal(result.bytes, 577);
});

test("a real 404 is reported and not sent to the proxy", async function () {
  const fetchImpl = async function (url) {
    if (String(url).includes("proxy.cors.dev")) throw new Error("proxy should not be called");
    return fake({ status: 404 });
  };
  const result = await measureUrl("https://cdn.example.com/missing.jpg", fetchImpl);
  assert.equal(result.error, "Not found (404)");
});

test("measureUrl reports a clean failure when every read is blocked", async function () {
  const fetchImpl = async function () { throw new TypeError("Failed to fetch"); };
  const result = await measureUrl("https://cdn.example.com/a.jpg", fetchImpl);
  assert.equal(result.bytes, null);
  assert.equal(result.error, "Could not fetch");
});

test("a too-large proxy response is flagged as over the limit", async function () {
  const fetchImpl = async function (url, init) {
    if (!String(url).includes("proxy.cors.dev")) throw new TypeError("Failed to fetch");
    if (init.method === "HEAD") return fake({ status: 405 });
    return fake({ status: 413, headers: { "x-cors-error": "response_too_large" } });
  };
  const result = await measureUrl("https://cdn.example.com/huge.jpg", fetchImpl);
  assert.equal(result.overLimit, true);
  assert.equal(result.error, "Larger than 6 MB");
});

test("fetchPage uses a direct response when the site allows it", async function () {
  const calls = [];
  const fetchImpl = async function (url) {
    calls.push(url);
    return fake({
      status: 200,
      url: "https://example.com/final",
      headers: { "content-type": "text/html" },
      text: "<!doctype html><img src='a.jpg' alt='A long descriptive alt'>"
    });
  };
  const page = await fetchPage("https://example.com/", fetchImpl);
  assert.equal(page.via, "direct");
  assert.equal(page.finalUrl, "https://example.com/final");
  assert.match(page.html, /a\.jpg/);
  assert.equal(calls.length, 1);
});

test("fetchPage retries through the proxy when the browser is blocked", async function () {
  const fetchImpl = async function (url) {
    if (!String(url).includes("proxy.cors.dev")) throw new TypeError("Failed to fetch");
    return fake({
      status: 200,
      headers: { "content-type": "text/html", "x-cors-source": "upstream" },
      text: "<html><body><img src='/a.jpg' alt='A cat'></body></html>"
    });
  };
  const page = await fetchPage("https://example.com/cats", fetchImpl);
  assert.equal(page.via, "proxy");
  assert.equal(page.finalUrl, "https://example.com/cats");
  assert.match(page.html, /<img/);
});

test("fetchPage uses the second proxy when the first is down", async function () {
  const fetchImpl = async function (url) {
    if (String(url).includes("allorigins.hexlet.app")) {
      return fake({
        status: 200,
        headers: { "content-type": "application/json" },
        text: JSON.stringify({ contents: "<html><title>Hi</title><img src='a.jpg' alt='A cat on a chair'>" })
      });
    }
    throw new TypeError("Failed to fetch");
  };
  const page = await fetchPage("https://example.com/cats", fetchImpl);
  assert.equal(page.via, "proxy");
  assert.match(page.html, /<img/);
});

test("fetchPage reports HTTP errors and non-pages without pretending they were checked", async function () {
  const missing = await fetchPage("https://example.com/missing", async function (url) {
    if (String(url).includes("proxy") || String(url).includes("allorigins")) throw new Error("should not proxy a real 404");
    return fake({ status: 404, headers: { "content-type": "text/html" }, text: "missing" });
  });
  assert.match(missing.error, /404/);

  const image = await fetchPage("https://example.com/a.png", async function () {
    return fake({ status: 200, headers: { "content-type": "image/png" }, text: "PNG" });
  });
  assert.match(image.error, /web page/);

  const blocked = await fetchPage("https://example.com/", async function () { throw new TypeError("Failed to fetch"); });
  assert.match(blocked.error, /blocked/i);
});

test("area and input type=image are still checked", function () {
  const result = check('<input type="image" src="go.jpg" alt=""><area alt="photo" href="harbor.jpg">');
  assert.equal(result.total, 2);
  assert.equal(result.issues[0].kind, "empty");
  assert.equal(result.issues[1].kind, "weak");
});
