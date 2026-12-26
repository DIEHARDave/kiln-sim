# limits.py, bridge.py and origins.py: who may use them, and what they take
#   python3 -m unittest discover server
#
# This file may be distributed under the terms of the GNU GPLv3 license.
import asyncio
import http.client
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import limits  # noqa: E402
import origins  # noqa: E402

try:
    import bridge
    import tornado.httpserver
    import tornado.testing
    import tornado.web
    import tornado.websocket
except ImportError:
    bridge = None


class Origins(unittest.TestCase):
    def test_the_page(self):
        for host in ("localhost:5173", "127.0.0.1:5173", "[::1]:5173",
                     "10.0.1.5:5173", "sim-host:5173", "sim.local:5173", "Sim.lan"):
            self.assertTrue(origins.allowed("http://" + host, host), host)
        self.assertTrue(origins.allowed("https://sim.lan", "sim.lan"))

    def test_no_page(self):
        self.assertTrue(origins.allowed(None, "127.0.0.1:7128"))

    def test_other_sites(self):
        for origin in ("https://example.com", "http://localhost:8080", "null", "",
                       "http://localhost:5173.example.com", "http://["):
            self.assertFalse(origins.allowed(origin, "localhost:5173"), origin)

    def test_a_site_that_points_its_name_here(self):
        self.assertFalse(origins.allowed("http://example.com:7128", "example.com:7128"))
        self.assertFalse(origins.allowed(None, "example.com:7128"))
        self.assertFalse(origins.allowed(None, None))

    def test_named_hosts(self):
        with mock.patch.dict(os.environ, KS_HOSTS="sim.example.com, b.example.com"):
            self.assertTrue(origins.allowed("http://b.example.com", "b.example.com"))
        self.assertFalse(origins.allowed("http://b.example.com", "b.example.com"))


CONTAINERS = [
    {"Names": ["/kiln-sim-moonraker"], "Labels": {limits.LABEL: limits.PROJECT}},
    {"Names": ["/kiln-sim-camera"], "Labels": {limits.LABEL: limits.PROJECT}},
    {"Names": ["/kiln-sim-limits"], "Labels": {limits.LABEL: limits.PROJECT}},
    {"Names": ["/kiln-sim-test-moonraker"], "Labels": {limits.LABEL: "kiln-sim-test"}},
    {"Names": ["/somebody-elses"], "Labels": {}},
]


class Limits(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def docker(method, path, body=None):
            if method == "POST":
                self.calls.append((path, body))
                return 200, {}
            if path.startswith("/containers/json"):
                return 200, CONTAINERS
            if path == "/info":
                return 200, {"NCPU": 8, "MemTotal": 32 << 30}
            return 200, {"HostConfig": {"Memory": 0}}
        for name, value in (("docker", docker), ("save_state", lambda: None),
                            ("_state", {"host": "off"})):
            p = mock.patch.object(limits, name, value)
            p.start()
            self.addCleanup(p.stop)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), limits.Handler)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)

    def ask(self, method, path, body=None, origin=None):
        c = http.client.HTTPConnection("127.0.0.1", self.httpd.server_port)
        self.addCleanup(c.close)
        c.request(method, path, body, {"Origin": origin} if origin else {})
        r = c.getresponse()
        return r.status, json.loads(r.read())

    def test_other_sites_are_refused(self):
        for method, path, body in (("GET", "/limits", None), ("GET", "/stats", None),
                                   ("POST", "/power", '{"on": false}'),
                                   ("POST", "/limits", '{"host": "t1"}')):
            self.assertEqual(self.ask(method, path, body, "https://example.com")[0], 403, path)
        self.assertEqual(self.calls, [])

    def test_the_page_is_not(self):
        page = "http://127.0.0.1:%d" % self.httpd.server_port
        self.assertEqual(self.ask("POST", "/power", '{"on": true}', page)[0], 200)

    def test_power_takes_a_boolean_only(self):
        for body in (None, "", "{}", "[]", "nonsense", '{"on": 0}', '{"on": "true"}', '{"on": null}'):
            self.assertEqual(self.ask("POST", "/power", body)[0], 400, body)
        self.assertEqual(self.calls, [])

    def test_power_is_for_this_stack_only(self):
        ours = ["kiln-sim-camera", "kiln-sim-moonraker"]
        for on, verb in ((False, "kill"), (True, "start")):
            self.calls.clear()
            self.assertEqual(self.ask("POST", "/power", json.dumps({"on": on}))[0], 200)
            self.assertEqual(sorted(p for p, _ in self.calls),
                             ["/containers/%s/%s" % (n, verb) for n in ours])

    def test_a_host(self):
        self.assertEqual(self.ask("POST", "/limits", '{"host": "pi"}')[0], 400)
        status, got = self.ask("POST", "/limits", '{"host": "t1"}')
        self.assertEqual((status, got["host"]), (200, "t1"))
        moonraker = dict(self.calls)["/containers/kiln-sim-moonraker/update"]
        self.assertEqual(moonraker["CpuQuota"], 1000)
        self.assertAlmostEqual(moonraker["CpuQuota"] / moonraker["CpuPeriod"], 0.138 + 2 / 2.8, 2)
        self.assertEqual(moonraker["Memory"], (871 + 50 + 30) << 20)
        self.assertEqual(limits._state["host"], "t1")


if bridge:
    class BridgeSocket(tornado.testing.AsyncHTTPTestCase):
        def get_app(self):
            return tornado.web.Application([(r"/kiln-bridge/?", bridge.PageSocket)])

        def tab(self, origin=None):
            request = tornado.httpclient.HTTPRequest(
                "ws://127.0.0.1:%d/kiln-bridge/" % self.get_http_port(),
                headers={"Origin": origin or "http://127.0.0.1:%d" % self.get_http_port()})
            return tornado.websocket.websocket_connect(request)

        @tornado.testing.gen_test
        async def test_other_sites_are_refused(self):
            with self.assertRaises(tornado.httpclient.HTTPClientError) as e:
                await self.tab("https://example.com")
            self.assertEqual(e.exception.code, 403)
            self.assertIsNone(bridge.bridge.page)

        @tornado.testing.gen_test
        async def test_bytes_both_ways_and_the_newest_tab_wins(self):
            with tempfile.TemporaryDirectory() as d:
                uds = os.path.join(d, "klippy_uds")
                server = await asyncio.start_unix_server(bridge.on_moonraker, uds)
                # no tab yet: Moonraker is turned away
                reader, writer = await asyncio.open_unix_connection(uds)
                self.assertEqual(await reader.read(), b"")
                writer.close()
                tab = await self.tab()
                await asyncio.sleep(0.05)
                reader, writer = await asyncio.open_unix_connection(uds)
                self.assertEqual(await tab.read_message(), "open")
                writer.write(b"{}\x03")
                self.assertEqual(await tab.read_message(), b"{}\x03")
                await tab.write_message(b"answer\x03", binary=True)
                self.assertEqual(await reader.readexactly(7), b"answer\x03")
                newer = await self.tab()
                self.assertIsNone(await tab.read_message())
                self.assertEqual(await reader.read(), b"")   # and connects again
                writer.close()
                newer.close()
                server.close()


if __name__ == "__main__":
    unittest.main()
