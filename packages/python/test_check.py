"""Offline CLI tests with pinned release terms and a synthetic symmetric pool."""

import io
import json
import runpy
import sys
import unittest
from contextlib import redirect_stdout, redirect_stderr
from copy import deepcopy
from email.message import Message
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from urllib.response import addinfourl

import oddsflock as px

SDK = Path(px.__file__).resolve()
DIGEST = sha256(SDK.read_bytes()).hexdigest()
NOW = px._PINS["btc-hour-a"]["firstCutoff"] - 600
ORIGIN = px._ORIGIN
TOP = {"schema", "sdkSha256", "chainId", "testnet", "stage", "elapsedMs", "firstQuoteMs",
       "quoted", "under300s", "ok", "error", "market"}
PUBLIC = {"series", "contract", "marketId", "asset", "targetE8", "closesAt", "action",
          "side", "shares", "amountMicro", "beforeYesBps", "deadline", "blockHeight",
          "blockTime", "blockHash"}


def samples(asset="BTC", now=NOW):
    after = now + 180
    strikes = [(close, {"marketId": i, "series": slug, "contract": px._PINS[slug]["contract"],
                        "targetE8": target})
               for slug, terms in px._TERMS.items()
               for i, (symbol, target, close) in enumerate(terms, 1)
               if symbol == asset and close > after]
    next_close = min((s[0] for s in strikes), default=None)
    choices = [s[1] for s in strikes if s[0] == next_close]
    discover = {
        "name": "OddsFlock", "version": px._RELEASE["version"], "chainId": 84538453,
        "testnet": True, "broadcast": False, "signing": "external-only",
        "v3": ORIGIN + "/api/v3/", "mcp": ORIGIN + "/api/mcp/", "docs": ORIGIN + "/docs/",
        "openapi": ORIGIN + "/openapi.json", "python": ORIGIN + "/sdk/oddsflock.py",
        "tools": [{"name": name, "url": ORIGIN + "/api/v31/" + key + "/"}
                  for key, name in px._HUB.items()],
    }
    upcoming = {
        "version": px._RELEASE["version"], "testnet": True,
        "marketCount": sum(p["count"] for p in px._DIRECTORY), "series": deepcopy(px._DIRECTORY),
        "next": {"asset": asset, "after": after, "closesAt": next_close,
                 "termsOnly": True, "markets": choices},
    }
    if not choices:
        return [discover, upcoming]
    pick = sorted(choices, key=lambda r: int(r["targetE8"]))[(len(choices) - 1) // 2]
    slug, market_id = pick["series"], pick["marketId"]
    pin = px._PINS[slug]
    head = {**px._RELEASE["identity"], "contract": pin["contract"]}
    first = {"height": str(int(pin["deploymentBlock"]) + 5), "hash": "0x" + "A1" * 32, "time": now}
    last = {"height": str(int(first["height"]) + 1), "hash": "0x" + "B2" * 32, "time": now + 1}
    term = px._term(slug, market_id)
    end = px._end(next_close)
    reserves = {"yesReserveMicro": "10000000000", "noReserveMicro": "10000000000"}
    row = {
        **term, **reserves, "yesBps": 5000, "noBps": 5000, "candleEndsAt": end,
        "submitBefore": next_close + 86400, "status": "open", "result": None,
        "observedAt": 0, "sourceMarketId": 0, "priceE8": "0", "proofHash": px._ZERO,
        "collateralMicro": "10000000000", "volumeMicro": "0", "question": px._question(term),
    }
    book = {**head, "block": first, "markets": [row], "count": pin["count"],
            "totalCollateralMicro": str(10_000_000_000 * pin["count"])}
    # ceil of the exact 1-share cost in a 10000/10000 pool.
    quote = {
        **head, **reserves, "block": last, "marketId": market_id, "amountMicro": "500013",
        "side": "YES", "shares": 1, "action": "buy", "beforeYesBps": 5000, "afterYesBps": 5000,
        "closesAt": next_close, "winningMicro": "1000000", "deadline": last["time"] + 90,
    }
    return [discover, upcoming, book, quote]


class Check(unittest.TestCase):
    def setUp(self):
        # A test must not hit the public service even if a transport assertion regresses.
        for target in ("socket.getaddrinfo", "socket.socket.connect"):
            blocker = patch(target, side_effect=AssertionError("Network disabled"))
            blocker.start()
            self.addCleanup(blocker.stop)

    def check(self, wire, args=("check", "BTC"), *, elapsed=122_123_456, now=NOW, script=False):
        requests = []
        stdout, stderr = io.StringIO(), io.StringIO()
        clock = [now]

        def respond(request, timeout):
            requests.append(request)
            data = wire[len(requests) - 1]
            if isinstance(data, Exception):
                raise data
            if callable(data):
                data = data(clock)
            status, data = data if isinstance(data, tuple) else (200, data)
            headers = Message()
            headers["Content-Type"] = "application/json"
            headers["Retry-After"] = "9"
            return addinfourl(io.BytesIO(json.dumps(data).encode()), headers, request.full_url, status)

        with patch("urllib.request.OpenerDirector.open", side_effect=respond), \
                patch("urllib.request.getproxies", return_value={"https": "http://proxy.invalid:443"}) as policy, \
                patch("time.monotonic_ns", side_effect=[4_000_000, 4_000_000 + elapsed]), \
                patch("time.time", side_effect=lambda: clock[0]), \
                redirect_stdout(stdout), redirect_stderr(stderr):
            if script:
                with patch.object(sys, "argv", [str(SDK), *args]), self.assertRaises(SystemExit) as exit_:
                    runpy.run_path(str(SDK), run_name="__main__")
                status = exit_.exception.code
            else:
                status = px._main(args)
        # Respect the host policy before opening a TLS connection. The
        # opener is stubbed here, so the proxy and the service are never used.
        self.assertEqual(policy.call_count, len(requests))
        self.assertEqual(stderr.getvalue(), "")
        self.assertEqual(len(stdout.getvalue().splitlines()), 1)
        self.assertNotIn("PRIVATE", stdout.getvalue())
        self.assertNotIn(str(SDK), stdout.getvalue())
        result = json.loads(stdout.getvalue())
        self.assertEqual(set(result), TOP)
        self.assertEqual(result["schema"], "oddsflock.first-quote.v1")
        self.assertEqual(result["sdkSha256"], DIGEST)
        self.assertEqual(result["chainId"], 84538453)
        self.assertIs(result["testnet"], True)
        self.assertEqual(result["elapsedMs"], elapsed // 1_000_000)
        self.assertEqual(result["firstQuoteMs"], result["elapsedMs"] if result["quoted"] else None)
        self.assertIs(result["under300s"], result["quoted"] and elapsed < 300_000_000_000)
        self.assertIs(result["ok"], result["under300s"] and result["quoted"])
        self.assertEqual(status, 0 if result["ok"] else 2 if result["quoted"] else 1)
        if result["quoted"]:
            self.assertEqual(result["stage"], "complete")
            self.assertEqual(set(result["market"]), PUBLIC)
            self.assertEqual(result["error"], None if result["ok"] else "TARGET_MISSED")
        else:
            self.assertIsNone(result["market"])
            self.assertIsNotNone(result["error"])
        for req in requests:
            self.assertEqual(req.get_method(), "GET")
            self.assertIsNone(req.data)
            self.assertTrue(req.full_url.startswith(ORIGIN + "/api/"))
            self.assertFalse({"cookie", "authorization", "proxy-authorization"}
                             & {key.lower() for key, _ in req.header_items()})
            self.assertNotIn("PRIVATE", req.full_url)
        self.assertEqual(len(requests), len(wire))
        return result, [req.full_url for req in requests]

    def test_real_entrypoint_clock_and_public_quote_block(self):
        wire = samples()
        for reply in wire:
            reply["traceId"] = "PRIVATE_ID"
        wire[-1]["block"]["other"] = "PRIVATE_LOCAL_PATH"
        report, urls = self.check(wire, script=True)
        self.assertTrue(report["ok"])
        self.assertEqual(report["market"], {
            "asset": "BTC", "series": "btc-hour-a", "marketId": 3,
            "contract": px._PINS["btc-hour-a"]["contract"], "targetE8": "4920370000000",
            "closesAt": NOW + 600, "deadline": NOW + 91, "shares": 1, "action": "buy", "side": "YES",
            "amountMicro": "500013", "beforeYesBps": 5000, "blockHeight": wire[-1]["block"]["height"],
            "blockTime": NOW + 1, "blockHash": "0x" + "b2" * 32,
        })
        self.assertEqual(urls, [
            ORIGIN + "/api/v31/", ORIGIN + "/api/v31/series/?asset=BTC&after=" + str(NOW + 180),
            ORIGIN + "/api/v31/series/btc-hour-a/markets/?marketId=3",
            ORIGIN + "/api/v31/series/btc-hour-a/quote/?marketId=3&side=YES&action=buy&shares=1",
        ])

    def test_other_assets_and_time_target(self):
        for asset, ns in (("ETH", 299_999_999_999), ("SOL", 300_000_000_000), ("LTC", 300_000_000_001)):
            with self.subTest(asset=asset):
                report, _ = self.check(samples(asset), ("check", asset), elapsed=ns)
                self.assertTrue(report["quoted"])
                self.assertEqual(report["market"]["asset"], asset)
                self.assertIs(report["ok"], asset == "ETH")

    def test_only_exact_asset_commands(self):
        for args in ([], ["check"], ["check", "btc"], ["check", "PRIVATE_TOKEN"], ["check", "BTC", "ETH"],
                     ["check", "https://invalid.invalid/"], ["sign", "BTC"], ["check", "BTC\n"],
                     ["check", "0x" + "1" * 40], ["--help"]):
            report, _ = self.check([], args)
            self.assertEqual((report["stage"], report["error"]), ("input", "USAGE"))

    def test_unavailable_and_redacted_errors_never_retry(self):
        for issue, expected in (
            (OSError("PRIVATE_LOCAL_PATH"), "NETWORK_UNAVAILABLE"),
            (RuntimeError("PRIVATE_RUN_ID"), "CHECK_FAILED"),
            ((302, {}), "REDIRECT_REJECTED"),
            ((503, {"error": {"code": "PRIVATE_REMOTE_ID"}}), "HTTP_ERROR"),
            ((200, {"error": {"code": "USAGE"}}), "HTTP_ERROR"),
        ):
            report, _ = self.check([issue])
            self.assertEqual((report["stage"], report["error"]), ("discover", expected))
        with patch("builtins.open", side_effect=OSError("PRIVATE_LOCAL_PATH")):
            report = px._trial(["check", "BTC"])
        self.assertIsNone(report["sdkSha256"])
        self.assertIsNone(report["market"])
        self.assertEqual(report["error"], "SDK_UNREADABLE")

    def test_no_future_cutoff(self):
        end = max(p["lastCutoff"] for p in px._DIRECTORY)
        report, _ = self.check(samples(now=end), now=end)
        self.assertEqual((report["stage"], report["error"]), ("upcoming", "NO_OPEN_MARKET"))

    def test_wrong_terms_market_and_amount_stop_at_failure(self):
        for index, values in (
            (0, {"python": "https://invalid.invalid/PRIVATE"}),
            (1, {"series": []}), (1, {"next": {"markets": []}}),
            (2, {"chainId": 1}), (2, {"contract": px._PINS["weekly"]["contract"]}),
            (2, {"markets": []}),
            (3, {"amountMicro": "500014"}), (3, {"action": "sell"}), (3, {"side": "NO"}),
            (3, {"shares": True}), (3, {"marketId": 4}), (3, {"closesAt": NOW + 601}),
            (3, {"beforeYesBps": 5001}), (3, {"deadline": NOW}),
        ):
            with self.subTest(index=index, fields=tuple(values)):
                wire = samples()[:index + 1]
                wire[index].update(values)
                report, _ = self.check(wire)
                self.assertFalse(report["quoted"])
                self.assertEqual(report["stage"], ("discover", "upcoming", "markets", "quote")[index])

    def test_mismatched_or_stale_block_and_reserves(self):
        for change in (
            {"hash": "0x" + "a1" * 32}, {"time": NOW - 45}, {"time": NOW + 6},
            {"time": NOW - 1}, {"height": "0"}, {"hash": px._ZERO},
            {"height": samples()[2]["block"]["height"]},
        ):
            with self.subTest(change=change):
                wire = samples()
                wire[-1]["block"].update(change)
                wire[-1]["deadline"] = wire[-1]["block"]["time"] + 90
                report, _ = self.check(wire)
                self.assertFalse(report["quoted"])
        wire = samples()
        wire[-1].update(yesReserveMicro="12000000000", noReserveMicro="12000000000", amountMicro="500011")
        report, _ = self.check(wire)
        self.assertEqual((report["stage"], report["error"]), ("validate", "QUOTE_CHANGED"))

    def test_recheck_time_after_network_delay(self):
        wire = samples()
        quote = wire[-1]

        def slow_quote(clock):
            clock[0] += 46
            quote["block"]["time"] = clock[0]
            quote["deadline"] = clock[0] + 90
            return quote

        wire[-1] = slow_quote
        report, _ = self.check(wire)
        self.assertEqual((report["stage"], report["error"]), ("validate", "STALE_BLOCK"))
        wire = samples()[:3]
        book = wire[-1]

        def slow_book(clock):
            clock[0] = NOW + 480
            book["block"]["time"] = clock[0]
            return book

        wire[-1] = slow_book
        report, _ = self.check(wire)
        self.assertEqual((report["stage"], report["error"]), ("markets", "QUOTE_EXPIRED"))


if __name__ == "__main__":
    unittest.main()
