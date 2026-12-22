// Fake website and SearXNG for test_stack.py.
const http = require("node:http");
const { gzipSync } = require("node:zlib");

let flakyRequests = 0;
let blockedRequests = 0;

const SITE = "http://site.example.com";
const sitemap = (...urls) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
    .map(url => `<url><loc>${url}</loc></url>`)
    .join("")}</urlset>`;
const sitemapIndex = (...urls) =>
  `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls
    .map(url => `<sitemap><loc>${url}</loc></sitemap>`)
    .join("")}</sitemapindex>`;
const files = {
  // The first entry is not a full address.
  "/bad/sitemap.xml": [
    "application/xml",
    sitemapIndex("bad/broken.xml", `${SITE}/bad/pages.xml`),
  ],
  "/bad/pages.xml": [
    "application/xml",
    sitemap(`${SITE}/bad/one`, "bad/broken", `${SITE}/bad/two`),
  ],
  "/gz/sitemap.xml": [
    "application/xml",
    sitemapIndex(`${SITE}/gz/pages.xml.gz?v=1`),
  ],
  "/gz/pages.xml.gz": ["application/gzip", gzipSync(sitemap(`${SITE}/gz/one`))],
  "/article": [
    "text/html",
    `<title>Article</title><body><p>Intro outside</p><div class="widget">
      <div itemprop="articleBody"><p>The whole article</p></div></div>
      <div class="widget">Unrelated widget</div></body>`,
  ],
  "/jump": [
    "text/html",
    "<title>Jump</title><script>setTimeout(() => { location.href = '/gone'; }, 200)</script>",
  ],
  "/stays": [
    "text/html",
    "<title>Stays</title><h1>This page stays</h1><script>setTimeout(() => { location.href = '/no-content'; }, 200)</script>",
  ],
  "/goes-blank": [
    "text/html",
    "<title>Goes blank</title><h1>Readable without a browser</h1><script>setTimeout(() => { location.href = 'about:blank'; }, 200)</script>",
  ],
};
for (const page of ["/bad/", "/bad/one", "/bad/two", "/gz/", "/gz/one"]) {
  files[page] = ["text/html", `<title>${page}</title><h1>Page ${page}</h1>`];
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://site.example.com");
    if (url.pathname === "/search") {
      // Echoes the query back so the test can see what SearXNG was asked.
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          results: [
            {
              url:
                url.searchParams.get("q") === "hang"
                  ? "http://site.example.com/hang"
                  : "https://result.example.com/",
              title: "Result",
              content: url.search,
            },
          ],
        }),
      );
    }
    const file = files[url.pathname];
    if (file) {
      res.writeHead(200, { "Content-Type": file[0] });
      return res.end(file[1]);
    }
    if (url.pathname === "/gone") {
      res.writeHead(404, { "Content-Type": "text/html" });
      return res.end("<title>Gone</title><h1>This page is gone</h1>");
    }
    if (url.pathname === "/no-content") {
      return res.writeHead(204).end();
    }
    if (url.pathname === "/blocked") {
      res.writeHead(403, { "Content-Type": "text/html" });
      return res.end(
        `<title>Blocked</title><h1>Blocked request number ${++blockedRequests}</h1>`,
      );
    }
    if (url.pathname === "/slow") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<title>Slow</title><h1>Slow page</h1>");
      }, 12_000);
      return;
    }
    if (url.pathname === "/very-slow") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<title>Very slow</title><h1>Very slow page</h1>");
      }, 18_000);
      return;
    }
    if (url.pathname === "/hang") {
      return; // Accepts the request and never answers.
    }
    if (url.pathname === "/nul") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("before\u0000after");
    }
    if (url.pathname === "/doc.md") {
      res.writeHead(200, { "Content-Type": "text/markdown" });
      return res.end("# Plans\n\n**Price** is in snake_case_name");
    }
    if (url.pathname === "/flaky" && flakyRequests++ === 0) {
      return res.writeHead(503, { "Content-Type": "text/html" }).end("down");
    }
    if (url.pathname === "/rich") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(`<title>Rich</title><main><h1>Rich</h1>
        <p>UA [${req.headers["user-agent"]}]</p>
        <pre><code class="language-py">a_b = 1</code></pre>
        <p><img alt="i" src="data:image/svg+xml,%3Csvg%3E"> kept text
        <img alt="p" src="data:image/png;base64,AAAA"></p></main>`);
    }
    const pages = ["/", "/a", "/b", "/account", "/whoami", "/flaky"];
    if (!pages.includes(url.pathname)) {
      return res.writeHead(404).end();
    }
    const headers = { "Content-Type": "text/html" };
    if (url.pathname === "/account") {
      headers["Set-Cookie"] = "sid=stack-token; Path=/; Max-Age=3600";
    }
    res.writeHead(200, headers);
    res.end(`<title>Stack test</title><main><h1>Page ${url.pathname}</h1>
      <p>The cookie is [${req.headers.cookie ?? "none"}] on this page.</p>
      <button id="b" onclick="document.getElementById('o').textContent='CLICKED'">b</button>
      <p id="o"></p><a href="/a">a</a> <a href="/b">b</a></main>`);
  })
  .listen(80);
