// Fake website and SearXNG for test_stack.py.
const http = require("node:http");

let flakyRequests = 0;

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
