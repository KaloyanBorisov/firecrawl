"""End-to-end test of the whole self-host stack (API, queue, browser, SearXNG).

Needs the images firecrawl-{api,playwright-service,nuq-postgres}:test. Run from
the repository root: python3 tests/selfhost/stack/test_stack.py
Uses its own compose project and port, so a running stack is not affected.
"""

import json
import os
import subprocess
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
PORT = os.environ.get("STACK_TEST_PORT", "13999")
API = f"http://127.0.0.1:{PORT}"
SITE = "http://site.example.com"
COMPOSE = [
    "docker", "compose", "-p", "fc-stack-test",
    "--env-file", os.devnull,
    "-f", "docker-compose.yaml", "-f", "tests/selfhost/stack/compose.yaml",
]
# The test website has a private address.
ENV = {**os.environ, "PORT": PORT, "ALLOW_LOCAL_WEBHOOKS": "true"}


def compose(*args, check=True, **env):
    run = subprocess.run(
        [*COMPOSE, *args], cwd=ROOT, env={**ENV, **env}, capture_output=True, text=True
    )
    if check and run.returncode:
        raise RuntimeError(f"docker compose {' '.join(args)} failed:\n{run.stderr[-3000:]}")
    return run.stdout


def call(path, body=None, **headers):
    data = None if body is None else json.dumps(body).encode()
    headers = {"Content-Type": "application/json", **headers}
    request = urllib.request.Request(API + path, data, headers)
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        with error:
            return error.code, json.load(error)


def wait_for(check, what, seconds=120):
    deadline = time.time() + seconds
    while True:
        try:
            result = check()
            if result:
                return result
        except (OSError, ValueError, RuntimeError):
            pass
        if time.time() > deadline:
            raise TimeoutError(f"timed out waiting for {what}")
        time.sleep(2)


def setUpModule():
    unittest.addModuleCleanup(compose, "down", "-v", "--remove-orphans", check=False)
    try:
        compose("up", "-d")
        wait_for(browser_ready, "the first scrape", 180)
    except Exception:
        print(compose("ps", "-a", check=False), compose("logs", "--tail", "80", check=False))
        raise


def scrape(page, **options):
    return call("/v2/scrape", {"url": SITE + page, **options})


def browser_ready():
    # Page actions need the browser; a plain scrape could fall back to fetch.
    return scrape("/whoami", actions=[{"type": "wait", "milliseconds": 1}])[0] == 200


def inspect(service, template):
    container = compose("ps", "-aq", service).strip()
    return subprocess.run(
        ["docker", "inspect", "-f", template, container], capture_output=True, text=True, check=True
    ).stdout.strip()


class StackTest(unittest.TestCase):
    def start_crawl(self, page, **options):
        status, body = call("/v2/crawl", {"url": SITE + page, "limit": 10, **options})
        self.assertEqual(status, 200, body)
        return body["id"]

    def finish_crawl(self, crawl_id, seconds=120):
        def finished():
            crawl = call(f"/v2/crawl/{crawl_id}")[1]
            return crawl if crawl.get("status") == "completed" else None

        crawl = wait_for(finished, "the crawl", seconds)
        return sorted(page["metadata"]["sourceURL"].removeprefix(SITE) for page in crawl["data"])

    def markdown(self, page, **options):
        status, body = scrape(page, **options)
        self.assertEqual(status, 200, body)
        return body["data"]["markdown"]

    def test_scrape_with_the_options_sdks_send(self):
        self.assertIn("Page /a", self.markdown("/a", maxAge=14400000, storeInCache=True))

    def test_web_pages_may_not_use_the_api(self):
        body = {"url": SITE + "/a"}
        status, answer = call("/v2/scrape", body, Origin="https://evil.example")
        self.assertEqual(status, 403, answer)
        self.assertEqual(call("/v2/scrape", body, Origin=API)[0], 200)

    def test_page_actions(self):
        status, body = scrape(
            "/a",
            actions=[
                {"type": "click", "selector": "#b"},
                {"type": "scroll", "direction": "down"},
                {"type": "executeJavascript", "script": "return document.title"},
            ],
        )
        self.assertEqual(status, 200, body)
        self.assertIn("CLICKED", body["data"]["markdown"])
        self.assertEqual(body["data"]["actions"]["javascriptReturns"][0]["value"], "Stack test")

    def test_screenshot_action_is_refused_clearly(self):
        _, body = scrape("/a", actions=[{"type": "screenshot"}])
        self.assertEqual(body["code"], "SCRAPE_ACTION_ERROR")

    def test_actions_on_a_file_are_refused_clearly(self):
        _, body = scrape("/file.pdf", actions=[{"type": "wait", "milliseconds": 1}])
        self.assertEqual(body["code"], "SCRAPE_ACTIONS_NOT_SUPPORTED")
        self.assertIn("cannot run on files", body["error"])
        self.assertNotIn("Fire Engine", body["error"])

    def test_login_profile_survives_a_restart_and_stays_private(self):
        profile = {"name": "stack"}
        self.markdown("/account", profile=profile)
        self.assertIn("sid=stack-token", self.markdown("/whoami", profile=profile))
        compose("restart", "playwright-service")
        wait_for(browser_ready, "the browser service")
        self.assertIn("sid=stack-token", self.markdown("/whoami", profile=profile))
        self.assertIn("none", self.markdown("/whoami"))

    def test_stopping_the_browser_lets_a_scrape_finish(self):
        answers = []
        # Actions need the browser, so no other engine can step in.
        options = {"actions": [{"type": "wait", "milliseconds": 7000}], "timeout": 60000}
        running = threading.Thread(target=lambda: answers.append(scrape("/a?stopping", **options)))
        running.start()
        wait_for(lambda: "Navigating to http://site.example.com/a?stopping" in compose("logs", "playwright-service"), "the scrape")
        try:
            compose("stop", "playwright-service")
            exit_code = inspect("playwright-service", "{{.State.ExitCode}}")
            logs = compose("logs", "--tail", "30", "playwright-service")
        finally:
            compose("start", "playwright-service")
            running.join()
            wait_for(browser_ready, "the browser service")
        self.assertEqual(exit_code, "0", logs)
        self.assertIn("Shut down", logs)
        self.assertNotIn("unfinished", logs)
        self.assertEqual(answers[0][0], 200, answers)
        self.assertIn("Page /a", answers[0][1]["data"]["markdown"])

    def test_search_as_the_mcp_server_sends_it(self):
        status, body = call(
            "/v2/search",
            {
                "query": "новини",
                "limit": 3,
                "tbs": "qdr:w",
                "sources": [{"type": "web"}, {"type": "alexandria"}],
                "domainTools": False,
                "toolDetail": "compact",
                "highlights": True,
            },
        )
        self.assertEqual(status, 200, body)
        asked = body["data"]["web"][0]["description"]
        self.assertIn("time_range=week", asked)
        self.assertIn("language=auto", asked)

    def test_search_refuses_retention_modes_it_cannot_honour(self):
        status, _ = call("/v2/search", {"query": "x", "enterprise": ["zdr"]})
        self.assertEqual(status, 400)

    def test_crawl_goes_through_the_queue(self):
        status, body = call("/v2/crawl", {"url": SITE + "/", "limit": 3})
        self.assertEqual(status, 200, body)

        def finished():
            crawl = call(f"/v2/crawl/{body['id']}")[1]
            return crawl if crawl["status"] == "completed" else None

        self.assertEqual(wait_for(finished, "the crawl")["completed"], 3)

    def test_crawl_stores_a_page_with_a_nul_character(self):
        status, body = call("/v2/crawl", {"url": SITE + "/nul", "limit": 1, "sitemap": "skip"})
        self.assertEqual(status, 200, body)

        def finished():
            crawl = call(f"/v2/crawl/{body['id']}")[1]
            return crawl if crawl["status"] == "completed" else None

        crawl = wait_for(finished, "the crawl")
        errors = call(f"/v2/crawl/{body['id']}/errors")[1]
        self.assertEqual(crawl["completed"], 1, errors)
        self.assertIn("beforeafter", crawl["data"][0]["markdown"])

    def test_crawl_stores_an_action_result_with_a_nul_character(self):
        # Only page text is cleaned while scraping; this reaches the database.
        script = "return 'a' + String.fromCharCode(0) + 'b'"
        status, body = call(
            "/v2/crawl",
            {
                "url": SITE + "/a",
                "limit": 1,
                "scrapeOptions": {"actions": [{"type": "executeJavascript", "script": script}]},
            },
        )
        self.assertEqual(status, 200, body)

        def finished():
            crawl = call(f"/v2/crawl/{body['id']}")[1]
            return crawl if crawl["status"] == "completed" else None

        crawl = wait_for(finished, "the crawl")
        errors = call(f"/v2/crawl/{body['id']}/errors")[1]
        self.assertEqual(crawl["completed"], 1, errors)
        self.assertEqual(crawl["data"][0]["actions"]["javascriptReturns"][0]["value"], "ab")

    def test_search_is_not_held_up_by_a_result_that_hangs(self):
        started = time.time()
        status, body = call(
            "/v2/search",
            {
                "query": "hang",
                "limit": 1,
                "timeout": 10000,
                "scrapeOptions": {"formats": ["markdown"]},
            },
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["data"]["web"][0]["url"], SITE + "/hang")
        self.assertLess(time.time() - started, 40)

    def test_broken_sitemap_entry_does_not_lose_the_others(self):
        pages = self.finish_crawl(self.start_crawl("/bad/"))
        self.assertEqual(pages, ["/bad/", "/bad/one", "/bad/two"])

    def test_compressed_sitemap_with_a_query_string(self):
        self.assertEqual(self.finish_crawl(self.start_crawl("/gz/")), ["/gz/", "/gz/one"])

    def test_article_inside_a_stripped_block_is_kept(self):
        markdown = self.markdown("/article")
        self.assertIn("The whole article", markdown)
        self.assertNotIn("Unrelated widget", markdown)

    def test_status_is_the_one_of_the_final_page(self):
        status, body = scrape("/jump", waitFor=2000)
        self.assertEqual(status, 200, body)
        self.assertIn("This page is gone", body["data"]["markdown"])
        self.assertEqual(body["data"]["metadata"]["statusCode"], 404)

    def test_status_ignores_a_response_the_page_never_shows(self):
        status, body = scrape("/stays", waitFor=2000)
        self.assertEqual(status, 200, body)
        self.assertIn("This page stays", body["data"]["markdown"])
        self.assertEqual(body["data"]["metadata"]["statusCode"], 200)

    def test_a_page_that_goes_blank_is_read_without_the_browser(self):
        status, body = scrape("/goes-blank", waitFor=2000)
        self.assertEqual(status, 200, body)
        self.assertIn("Readable without a browser", body["data"]["markdown"])
        self.assertIn("about:blank", compose("logs", "playwright-service"))

    def webdriver_flag(self):
        script = "return String(navigator.webdriver)"
        status, body = scrape("/a", actions=[{"type": "executeJavascript", "script": script}])
        self.assertEqual(status, 200, body)
        return body["data"]["actions"]["javascriptReturns"][0]["value"]

    def test_stealth_mode_is_opt_in(self):
        self.assertEqual(self.webdriver_flag(), "true")

        def restart_browser(mode):
            compose("up", "-d", "--no-deps", "playwright-service", STEALTH_MODE=mode)
            wait_for(browser_ready, "the browser service")

        self.addCleanup(restart_browser, "off")
        restart_browser("basic")
        self.assertEqual(self.webdriver_flag(), "false")

    def check_outage(self, stop, start):
        """An outage during a crawl: the crawl finishes and the API never restarts."""
        started = inspect("api", "{{.State.StartedAt}}")
        # Whatever happens, hand a working stack to the next test.
        self.addCleanup(wait_for, browser_ready, "the API", 180)
        crawl_id = self.start_crawl("/slow", limit=1)
        time.sleep(4)
        stop()
        time.sleep(15)
        start()
        pages = self.finish_crawl(crawl_id, 240)
        if inspect("api", "{{.State.StartedAt}}") != started:
            self.fail("the API restarted:\n" + compose("logs", "--tail", "400", "api"))
        self.assertEqual(pages, ["/slow"])
        self.assertEqual(self.finish_crawl(self.start_crawl("/a", limit=1), 180), ["/a"])

    # The outage tests are named to run last.
    def test_z_rabbitmq_outage_during_a_crawl(self):
        check = json.loads(inspect("rabbitmq", "{{json .Config.Healthcheck.Test}}"))[1:]

        def stop():
            compose("exec", "-T", "rabbitmq", "rabbitmqctl", "stop_app")
            with self.assertRaises(RuntimeError, msg="the health check missed the outage"):
                compose("exec", "-T", "rabbitmq", *check)

        def start():
            compose("exec", "-T", "rabbitmq", "rabbitmqctl", "start_app")
            compose("exec", "-T", "rabbitmq", *check)

        self.check_outage(stop, start)

    def test_z_postgres_outage_during_a_crawl(self):
        self.check_outage(
            lambda: compose("stop", "nuq-postgres"), lambda: compose("start", "nuq-postgres")
        )

    def test_z_crawls_work_again_after_a_rabbitmq_restart(self):
        compose("restart", "rabbitmq")

        def crawled():
            status, body = call("/v2/crawl", {"url": SITE + "/a", "limit": 1})
            if status != 200:
                return False
            for _ in range(15):
                crawl = call(f"/v2/crawl/{body['id']}")[1]
                if crawl.get("status") == "completed":
                    return crawl["completed"] == 1
                time.sleep(2)
            return False

        wait_for(crawled, "a crawl after the RabbitMQ restart", 240)

    def test_markdown_conversion(self):
        markdown = self.markdown("/rich")
        self.assertIn("```py\na_b = 1\n```", markdown)
        self.assertIn("kept text", markdown)
        self.assertNotIn("AAAA", markdown)

    def test_browser_sends_a_desktop_chrome_user_agent(self):
        markdown = self.markdown("/rich", waitFor=1)
        self.assertRegex(markdown, r"X11; Linux x86.{1,2}64.*Chrome/\d+\.0\.0\.0 Safari")

    def test_markdown_pages_are_not_escaped(self):
        self.assertIn("**Price** is in snake_case_name", self.markdown("/doc.md"))

    def test_a_temporary_server_error_gets_another_try(self):
        status, body = scrape("/flaky")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["data"]["metadata"]["statusCode"], 200)

    def test_a_blocked_page_is_requested_once(self):
        status, body = scrape("/blocked", proxy="auto")
        self.assertEqual(status, 200, body)
        self.assertEqual(body["data"]["metadata"]["statusCode"], 403)
        # The page shows how often it was requested. No stealth engine is
        # installed, so another try could not get a different answer.
        self.assertIn("Blocked request number 1", body["data"]["markdown"])

    def test_a_missing_selector_is_named_and_never_a_success(self):
        for options in ({"timeout": 8000}, {}):
            with self.subTest(options):
                started = time.time()
                _, body = scrape("/a", waitFor="#missing", **options)
                self.assertEqual(body.get("code"), "SCRAPE_ACTION_ERROR", body)
                self.assertIn("#missing", body["error"])
                self.assertLess(time.time() - started, options.get("timeout", 45000) / 1000)

    def test_a_slow_page_loads_without_a_timeout_option(self):
        # The action keeps the fetch engine from answering instead.
        markdown = self.markdown("/very-slow", actions=[{"type": "wait", "milliseconds": 1}])
        self.assertIn("Very slow page", markdown)

    def test_routine_work_stays_out_of_the_logs(self):
        self.markdown("/a")

        def cron_ran():
            query = "select count(*) from cron.job_run_details where status = 'succeeded'"
            return int(compose("exec", "-T", "nuq-postgres", "psql", "-U", "postgres", "-Atc", query))

        wait_for(cron_ran, "the first scheduled database job")
        self.assertNotIn("cron job", compose("logs", "nuq-postgres"))
        self.assertNotIn("IP address country data", compose("logs", "api"))

    def test_bundled_searxng_loads_our_engines(self):
        script = (
            "fetch('http://searxng:8080/config').then(r => r.json())"
            ".then(c => console.log(JSON.stringify(c.engines.filter(e => e.enabled).map(e => e.name))))"
        )
        engines = wait_for(
            lambda: json.loads(compose("exec", "-T", "api", "node", "-e", script)), "SearXNG"
        )
        for name in ("firecrawl", "mojeek", "yahoo", "duckduckgo"):
            self.assertIn(name, engines)
        self.assertNotIn("startpage", engines)


if __name__ == "__main__":
    unittest.main(verbosity=2)
