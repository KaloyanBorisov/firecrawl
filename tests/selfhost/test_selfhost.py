"""Tests for this fork's self-host files outside the Node apps.

Run from the repository root: python3 -m unittest discover -s tests/selfhost
Needs PyYAML for the config checks; everything else is the standard library.
"""

import importlib.util
import json
import os
import stat
import subprocess
import sys
import tempfile
import tomllib
import types
import unittest
from pathlib import Path
from unittest import mock

import yaml

ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class AccessDenied(Exception):
    pass


class ApiError(Exception):
    pass


class TooMany(Exception):
    pass


class EngineResults(list):
    types = types.SimpleNamespace(MainResult=lambda **kw: kw)
    add = list.append


def load_engine():
    exceptions = types.ModuleType("searx.exceptions")
    exceptions.SearxEngineAccessDeniedException = AccessDenied
    exceptions.SearxEngineAPIException = ApiError
    exceptions.SearxEngineTooManyRequestsException = TooMany
    result_types = types.ModuleType("searx.result_types")
    result_types.EngineResults = EngineResults
    stubs = {
        "searx": types.ModuleType("searx"),
        "searx.exceptions": exceptions,
        "searx.result_types": result_types,
    }
    with mock.patch.dict(sys.modules, stubs):
        return load("firecrawl_hosted", ROOT / "searxng/engines/firecrawl_hosted.py")


class HostedEngineTest(unittest.TestCase):
    def setUp(self):
        self.engine = load_engine()

    def request(self, query, key="", **params):
        params = {"headers": {}, **params}
        with mock.patch.dict(os.environ, {"FIRECRAWL_HOSTED_KEY": key}):
            self.engine.request(query, params)
        return params

    def response(self, status, body=None):
        return self.engine.response(
            types.SimpleNamespace(status_code=status, json=lambda: body)
        )

    def test_query_is_json_escaped(self):
        query = 'say "hi" \\ новини'
        params = self.request(query)
        self.assertEqual(json.loads(params["data"]), {"query": query, "limit": 10})
        self.assertEqual(params["method"], "POST")

    def test_time_range_and_key(self):
        params = self.request("x", key=" fc-1 ", time_range="week")
        self.assertEqual(json.loads(params["data"])["tbs"], "qdr:w")
        self.assertEqual(params["headers"]["Authorization"], "Bearer fc-1")
        self.assertNotIn("Authorization", self.request("x")["headers"])

    def test_results_become_plain_snippets(self):
        web = [
            {
                "url": "https://a.example",
                "title": "A",
                "description": "# Head ![i](x.png) [link](https://b.example) **bold**",
            },
            {"title": "no url"},
            {"url": "https://c.example", "description": "word " * 200},
        ]
        results = self.response(200, {"success": True, "data": {"web": web}})
        self.assertEqual(len(results), 2)
        self.assertEqual(results[0]["content"], "Head link bold")
        self.assertEqual(results[1]["title"], "https://c.example")
        self.assertLessEqual(len(results[1]["content"]), 401)

    def test_errors_map_to_searxng_exceptions(self):
        for status, error in ((429, TooMany), (401, AccessDenied), (402, AccessDenied), (403, AccessDenied), (500, ApiError)):
            with self.subTest(status=status), self.assertRaises(error):
                self.response(status)
        with self.assertRaises(ApiError):
            self.response(200, {"success": False, "error": "no"})


class CookieScriptTest(unittest.TestCase):
    script = ROOT / "scripts/cookies_to_storage_state.py"

    def run_script(self, name, exports):
        with tempfile.TemporaryDirectory() as tmp:
            files = []
            for i, data in enumerate(exports):
                path = Path(tmp, f"{i}.json")
                path.write_text(json.dumps(data), encoding="utf-8")
                files.append(str(path))
            out = Path(tmp, "out")
            run = subprocess.run(
                [sys.executable, str(self.script), "--name", name, "--out-dir", str(out), *files],
                capture_output=True,
                text=True,
            )
            target = out / f"{name}.json"
            if not target.is_file():
                return run, None, None
            return run, json.loads(target.read_text()), stat.S_IMODE(target.stat().st_mode)

    def test_converts_and_merges_exports(self):
        base = {"domain": ".e.com", "path": "/", "expirationDate": 2000000000.5}
        run, state, mode = self.run_script(
            "site",
            [
                [
                    {**base, "name": "a", "value": "old-secret"},
                    {"name": "s", "value": "v", "domain": "e.com", "session": True, "sameSite": "no_restriction"},
                    {"name": "broken"},
                ],
                {"cookies": [{**base, "name": "a", "value": "new-secret", "secure": True, "sameSite": "no_restriction"}]},
            ],
        )
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(mode, 0o600)
        cookies = {c["name"]: c for c in state["cookies"]}
        self.assertEqual(set(cookies), {"a", "s"})
        self.assertEqual(cookies["a"]["value"], "new-secret")
        self.assertEqual(cookies["a"]["sameSite"], "None")
        self.assertEqual(cookies["s"]["expires"], -1)
        # Chromium rejects SameSite=None without Secure.
        self.assertEqual(cookies["s"]["sameSite"], "Lax")
        self.assertNotIn("secret", run.stdout + run.stderr)

    def test_rejects_bad_names_and_empty_exports(self):
        cookie = [{"name": "a", "value": "b", "domain": "e.com"}]
        for name, export in (("..", cookie), ("Upper", cookie), ("ok", [])):
            with self.subTest(name=name):
                run, state, _ = self.run_script(name, [export])
                self.assertNotEqual(run.returncode, 0)
                self.assertIsNone(state)


class ComposeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        compose = yaml.safe_load((ROOT / "docker-compose.yaml").read_text())
        cls.compose, cls.services = compose, compose["services"]

    def test_uses_this_forks_images(self):
        for service, image in (
            ("api", "firecrawl-api"),
            ("playwright-service", "firecrawl-playwright-service"),
            ("nuq-postgres", "firecrawl-nuq-postgres"),
        ):
            self.assertEqual(self.services[service]["image"], f"ghcr.io/kaloyanborisov/{image}:latest")
            self.assertNotIn("build", self.services[service])

    def test_long_running_services_restart(self):
        for name in ("api", "playwright-service", "searxng", "redis", "rabbitmq", "nuq-postgres", "foundationdb"):
            self.assertEqual(self.services[name]["restart"], "unless-stopped", name)

    def test_api_is_loopback_only(self):
        self.assertEqual(self.services["api"]["ports"], ["127.0.0.1:${PORT:-3002}:${INTERNAL_PORT:-3002}"])
        self.assertNotIn("ports", self.services["searxng"])
        self.assertNotIn("ports", self.services["playwright-service"])

    def test_search_goes_to_bundled_searxng(self):
        env = self.services["api"]["environment"]
        self.assertEqual(env["SEARXNG_ENDPOINT"], "${SEARXNG_ENDPOINT-http://searxng:8080}")
        self.assertIn("mojeek", env["SEARXNG_ENGINES"])
        self.assertNotIn("qwant", env["SEARXNG_ENGINES"])
        self.assertIn("max-http-header-size", env["NODE_OPTIONS"])
        self.assertEqual(env["USE_GO_MARKDOWN_PARSER"], "${USE_GO_MARKDOWN_PARSER:-true}")
        self.assertIn("./searxng:/etc/searxng:ro", self.services["searxng"]["volumes"])

    def test_profiles_are_persistent_and_private_to_playwright(self):
        mounts = {
            name: service.get("volumes") or [] for name, service in self.services.items()
        }
        self.assertIn("playwright_profiles:/data/profiles", mounts.pop("playwright-service"))
        self.assertFalse(any("playwright_profiles" in str(m) for m in mounts.values()))
        self.assertIn("playwright_profiles", self.compose["volumes"])
        env = self.services["playwright-service"]["environment"]
        self.assertEqual(env["PROFILES_DIR"], "/data/profiles")
        self.assertEqual(env["BLOCK_MEDIA"], "${BLOCK_MEDIA:-true}")
        self.assertEqual(env["PAGE_WAIT_UNTIL"], "${PAGE_WAIT_UNTIL:-domcontentloaded}")

    def test_the_api_does_not_wait_long_for_healthy_services(self):
        for name in ("rabbitmq", "nuq-postgres"):
            check = self.services[name]["healthcheck"]
            self.assertEqual((check["start_interval"], check["start_period"]), ("1s", "30s"), name)

    def test_foundationdb_is_opt_in(self):
        for name in ("foundationdb", "foundationdb-init"):
            self.assertEqual(self.services[name]["profiles"], ["fdb"])


class SearxngConfigTest(unittest.TestCase):
    def test_settings(self):
        settings = yaml.safe_load((ROOT / "searxng/settings.yml").read_text())
        self.assertIn("json", settings["search"]["formats"])
        self.assertFalse(settings["server"]["limiter"])
        self.assertNotIn("secret_key", settings["server"])
        engines = {e["name"]: e for e in settings["engines"]}
        self.assertEqual(engines["firecrawl"]["engine"], "firecrawl_hosted")
        self.assertTrue(engines["startpage"]["inactive"])
        for name in ("mojeek", "yahoo"):
            self.assertFalse(engines[name]["disabled"])
        tomllib.loads((ROOT / "searxng/limiter.toml").read_text())


class GitignoreTest(unittest.TestCase):
    def test_login_tokens_and_secrets_are_ignored(self):
        for path in (".env.bak-1", "profiles/x.json", "site.storage-state.json", "searxng/settings.yml.bak-20261102-174018"):
            run = subprocess.run(["git", "check-ignore", "-q", path], cwd=ROOT)
            self.assertEqual(run.returncode, 0, path)


if __name__ == "__main__":
    unittest.main()
