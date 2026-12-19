// Fake website and SearXNG for test_stack.py.
const http = require("node:http");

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
              url: "https://result.example.com/",
              title: "Result",
              content: url.search,
            },
          ],
        }),
      );
    }
    const pages = ["/", "/a", "/b", "/account", "/whoami"];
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
