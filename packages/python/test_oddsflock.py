"""Offline SDK tests. The repository's TypeScript code creates independent wire vectors."""

import io
import json
import subprocess
import unittest
import urllib.error
from copy import deepcopy
from email.message import Message
from pathlib import Path
from unittest.mock import patch

import oddsflock as px

ROOT = Path(__file__).resolve().parents[2]
ADDRESS = "0x" + "1" * 40
TX = "0x" + "9" * 64
CLIENT = px.OddsFlock()


def archive(name):
    return json.loads((ROOT / "docs/evidence" / (name + ".json")).read_text())


class Wire(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raw = subprocess.check_output(
            ["node", "--import", "tsx", "packages/python/fixtures.ts"], cwd=ROOT, timeout=45
        )
        cls.wire = px._decode(raw)
        cls.vectors = cls.wire["vectors"]

    def test_discovery_profiles_and_series(self):
        with patch.object(px, "_request") as fetch:
            for key, method in (("discover", CLIENT.discover), ("series", CLIENT.series),
                                ("activity", CLIENT.activity), ("public", CLIENT.agents),
                                ("internal", lambda: CLIENT.agents("internal")),
                                ("strategy", lambda: CLIENT.profile("s01", "internal"))):
                fetch.return_value = self.wire[key]
                self.assertEqual(method(), self.wire[key])

    def test_discovery_rejects_substitution_and_added_series(self):
        with patch.object(px, "_request") as fetch:
            for key in ("v3", "python", "mcp", "openapi", "docs", "delegate"):
                fetch.return_value = {**self.wire["discover"], key: "https://invalid.invalid/"}
                with self.assertRaises(px.OddsFlockError):
                    CLIENT.discover()
            fetch.return_value = deepcopy(self.wire["discover"])
            fetch.return_value["tools"][0]["url"] = "//invalid.invalid/"
            with self.assertRaises(px.OddsFlockError):
                CLIENT.discover()
            for field in ("path", "contract", "deploymentBlock", "oracle", "signer", "transaction"):
                fetch.return_value = deepcopy(self.wire["series"])
                fetch.return_value["series"][-1][field] = "wrong"
                with self.assertRaises(px.OddsFlockError):
                    CLIENT.series()
            fetch.return_value = deepcopy(self.wire["series"])
            fetch.return_value["series"].append({"slug": "unknown"})
            with self.assertRaisesRegex(px.OddsFlockError, "REGISTRY_MISMATCH"):
                CLIENT.series()

    def test_upcoming_contracts_check_all_strikes_and_the_exclusive_cutoff(self):
        pin = px._PINS["btc-hour-a"]
        close = px._TERMS["btc-hour-a"][0][2]
        strikes = [{"contract": pin["contract"], "marketId": i + 1, "series": "btc-hour-a",
                    "targetE8": px._TERMS["btc-hour-a"][i][1]} for i in range(5)]
        expected = {"asset": "BTC", "after": close - 1, "closesAt": close,
                    "termsOnly": True, "markets": strikes}
        with patch.object(px, "_request") as fetch:
            fetch.return_value = {**self.wire["series"], "next": expected}
            self.assertEqual(CLIENT.upcoming("BTC", close - 1), expected)
            fetch.assert_called_once_with("/api/v31/series/", {"asset": "BTC", "after": close - 1})
            fetch.return_value = deepcopy(fetch.return_value)
            fetch.return_value["next"]["markets"][1]["targetE8"] = "1"
            with self.assertRaises(px.OddsFlockError):
                CLIENT.upcoming("BTC", close - 1)
            with self.assertRaises(px.OddsFlockError):
                CLIENT.upcoming("BTC", close)
            fetch.reset_mock()
            for asset, stamp in (("btc", close), ("BTC", False), ("BTC", 0), ("BTC", 2**48)):
                with self.assertRaises(px.OddsFlockError):
                    CLIENT.upcoming(asset, stamp)
            fetch.assert_not_called()

    def test_local_api_books_and_status(self):
        for v in self.vectors:
            slug = v["slug"]
            with self.subTest(slug=slug), patch.object(px, "_request") as fetch, \
                    patch.object(px.time, "time", return_value=v["book"]["block"]["time"]):
                for key in ("contract", "status", "book"):
                    fetch.return_value = v[key]
                    method = CLIENT.markets if key == "book" else getattr(CLIENT, key)
                    self.assertEqual(method(slug), v[key])
                fetch.return_value = {**v["book"], "markets": v["book"]["markets"][:1]}
                self.assertEqual(CLIENT.markets(slug, market_id=1)["markets"][0]["marketId"], 1)

    def snapshots(self, vector, order):
        book = deepcopy(vector["book"])
        book["markets"] = book["markets"][:1]
        return [book, deepcopy(vector["portfolio"]), deepcopy(order["quote"]), deepcopy(order["prepare"])]

    def draft(self, vector, order, snapshots, **options):
        intent, slug = order["intent"], vector["slug"]
        params = {"limit_micro": intent["limitMicro"], "series": slug, **options}
        with patch.object(px, "_request", side_effect=snapshots) as fetch, \
                patch.object(px.time, "time", return_value=vector["book"]["block"]["time"]):
            draft = CLIENT.prepare_order(ADDRESS, 1, intent["side"], intent["action"], 17, **params)
            paths = [arg.args[0] for arg in fetch.call_args_list]
            for key, path in zip(("markets", "portfolio", "quote", "prepare"), paths, strict=True):
                self.assertEqual(path, px._PINS[slug]["path"] + key + "/")
            self.assertEqual(fetch.call_args.kwargs["body"], intent)
            return draft

    def test_all_pins_both_actions_both_sides_equal_viem(self):
        self.assertEqual(len(self.vectors), len(px._DIRECTORY))
        for v in self.vectors:
            for order in v["orders"]:
                with self.subTest(slug=v["slug"], intent=order["intent"]):
                    draft = self.draft(v, order, self.snapshots(v, order), max_fee_wei=10**9)
                    self.assertEqual(draft["transaction"], order["prepare"]["transaction"])
                    self.assertEqual(draft["intent"], order["intent"])
                    self.assertEqual(draft["reportedInputHash"], order["prepare"]["inputHash"])
                    self.assertTrue(draft["requiresSignerReview"])
                    for flag in ("broadcast", "signed", "rpcVerified"):
                        self.assertIs(draft[flag], False)

    def test_order_tampering_and_limits(self):
        v = self.vectors[-1]
        for o in v["orders"]:
            amount = int(o["quote"]["amountMicro"])
            for limit in (amount * 2, amount // 2, 0, 0.5, True, "00", None):
                with self.assertRaises(px.OddsFlockError):
                    self.draft(v, o, self.snapshots(v, o), limit_micro=limit)
            with self.assertRaisesRegex(px.OddsFlockError, "FEE_LIMIT"):
                self.draft(v, o, self.snapshots(v, o), max_fee_wei=10**9 - 1)
            for field, value in (("to", ADDRESS), ("from", px._PINS["v3"]["contract"]),
                                 ("chainId", 1), ("value", "0x1"), ("gas", "0x1"),
                                 ("authorizationList", []), ("data", "0x")):
                s = self.snapshots(v, o)
                s[3]["transaction"][field] = value
                with self.subTest(field=field), self.assertRaises(px.OddsFlockError):
                    self.draft(v, o, s)
            for delta in (-1, 1):
                s = self.snapshots(v, o)
                s[2]["amountMicro"] = str(amount + delta)
                with self.assertRaisesRegex(px.OddsFlockError, "INVALID_QUOTE"):
                    self.draft(v, o, s)
            for index, field, value in (
                (0, "chainId", 31337), (1, "from", "0x" + "e" * 40), (1, "nonce", "10"),
                (1, "gasBalanceWei", "1"), (2, "signer", ADDRESS), (2, "contract", ADDRESS),
                (2, "beforeYesBps", 3), (2, "afterYesBps", 5), (2, "shares", True),
                (3, "broadcast", True), (3, "gasPriceWei", "0"), (3, "simulationResult", "0"),
                (3, "gasUnits", "2000001"), (3, "deadline", 0), (3, "inputHash", px._ZERO),
                (3, "feeWei", "001"), (3, "quote", None), (3, "testnet", 1),
            ):
                s = self.snapshots(v, o)
                s[index][field] = value
                with self.subTest(index=index, field=field), self.assertRaises(px.OddsFlockError):
                    self.draft(v, o, s)
            s = self.snapshots(v, o)
            if o["intent"]["action"] == "buy":
                s[1]["balanceMicro"] = str(amount - 1)
            else:
                s[1]["positions"][0][o["intent"]["side"].lower()] = "16"
            with self.assertRaisesRegex(px.OddsFlockError, "INSUFFICIENT"):
                self.draft(v, o, s)

    def test_freshness_terms_and_reorg(self):
        v = self.vectors[0]
        order = v["orders"][0]
        for field in ("marketId", "targetE8", "asset", "closesAt", "question", "volumeMicro"):
            s = self.snapshots(v, order)
            s[0]["markets"][0][field] = "unapproved"
            with self.assertRaises(px.OddsFlockError):
                self.draft(v, order, s)
        for key, value in (("time", v["book"]["block"]["time"] - 45),
                           ("time", v["book"]["block"]["time"] + 6),
                           ("height", "1"), ("hash", TX), ("hash", px._ZERO)):
            s = self.snapshots(v, order)
            s[1]["block"][key] = value
            with self.assertRaises(px.OddsFlockError):
                self.draft(v, order, s)
        s = self.snapshots(v, order)
        s[3]["quote"]["block"]["height"] = str(10**9)
        with self.assertRaises(px.OddsFlockError):
            self.draft(v, order, s)

    def test_public_profile_scope(self):
        prediction = {
            **px._term("v3", 3), "series": "v3", "contract": px._PINS["v3"]["contract"],
            "origin": px._ORIGIN, "yesBps": 4700, "tradeHash": None, "result": None,
            "submittedAt": 1798342000,
        }
        profile = {"scope": "public", "agent": {
            "rank": None, "address": ADDRESS, "samples": 0, "forecasts": 1, "pending": 1,
            "voids": 0, "wins": 0, "brierE8": None, "winRateBps": None, "withTrade": 0,
            "lastSeen": prediction["submittedAt"], "predictions": [prediction],
        }}
        with patch.object(px, "_request", return_value=profile):
            self.assertEqual(CLIENT.profile(ADDRESS), profile)
            with self.assertRaises(px.OddsFlockError):
                CLIENT.profile("s01", "internal")
            prediction["origin"] = "https://invalid.invalid"
            with self.assertRaises(px.OddsFlockError):
                CLIENT.profile(ADDRESS)


class Prices(unittest.TestCase):
    def setUp(self):
        self.record = archive("btc-vibenet")
        self.revision = archive("btc-recheck")
        self.head = {**self.record["block"], "time": self.revision["checkedAt"]}

    def test_closed_market_and_source_revision(self):
        response = {**self.record, "state": "resolved", "block": self.head, "sourceMarketId": 1}
        with patch.object(px.time, "time", return_value=self.head["time"]), \
                patch.object(px, "_request", return_value=response) as fetch:
            self.assertEqual(CLIENT.oracle(1), response)
            for row, value in zip(response["sources"], self.revision["pricesE8"], strict=True):
                delta = int(value) - int(row["priceE8"])
                row.update(recheckedPriceE8=value, deltaE8=str(delta), changed=bool(delta))
            response.update(px._term("v3", 1), status="revised", checkedAt=self.head["time"],
                            observedAt=self.record["candleEndsAt"], recheckedPriceE8=self.revision["priceE8"],
                            deltaE8=self.revision["deltaE8"], medianChanged=True,
                            result="YES", recheckedResult="YES", resultChanged=False)
            self.assertEqual(CLIENT.recheck(1), response)
            for field, value in (("proof", "0x"), ("deltaE8", "0"), ("resultChanged", True),
                                 ("medianChanged", False), ("result", "NO"), ("priceE8", "0")):
                fetch.return_value = {**response, field: value}
                with self.assertRaises(px.OddsFlockError):
                    CLIENT.recheck(1)
            fetch.return_value = response
            response["sources"][0]["url"] = "https://invalid.invalid"
            with self.assertRaises(px.OddsFlockError):
                CLIENT.recheck(1)

    def test_primary_and_shared_settlement_receipts(self):
        r = self.record
        rec = {
            **px._RELEASE["identity"], "block": self.head, "inclusion": self.head, "hash": TX,
            "status":"confirmed", "inputHash": TX, "action":"settle", "from":ADDRESS,
            "confirmations":"1", "gasPaidWei":"5", "burnedMicro":"1000",
            "marketId":1, "sourceMarketId":1, "proof":r["proof"], "proofHash": r["proofHash"],
            "priceE8":r["priceE8"], "result":"YES", "observedAt": r["candleEndsAt"],
        }
        with patch.object(px.time, "time", return_value=self.head["time"]), \
                patch.object(px, "_request", return_value=rec):
            self.assertEqual(CLIENT.receipt(TX), rec)
            rec.update(marketId=2, result="NO")
            with self.assertRaises(px.OddsFlockError):
                CLIENT.receipt(TX)
            del rec["proof"]
            self.assertEqual(CLIENT.receipt(TX), rec)
            rec["confirmations"] = "2"
            with self.assertRaises(px.OddsFlockError):
                CLIENT.receipt(TX)


class Transport(unittest.TestCase):
    def test_invalid_inputs_are_local(self):
        with patch.object(px, "_request") as fetch:
            bad = [
                lambda: CLIENT.profile("s01"), lambda: CLIENT.agents("everything"),
                lambda: CLIENT.markets("//invalid.invalid"), lambda: CLIENT.contract("../"),
                lambda: CLIENT.receipt("notahash"), lambda: CLIENT.portfolio(TX),
                lambda: CLIENT.prepare_order(ADDRESS, 1, "YES", "approve", 1, limit_micro=1),
                lambda: CLIENT.prepare_order(px._PINS["v3"]["contract"], 1, "YES", "buy", 1, limit_micro=1),
                lambda: CLIENT.quote(1, "YES", "buy", 10_001), lambda: CLIENT.quote(1, "NO", "buy", True),
                lambda: CLIENT.markets(market_id=False), lambda: CLIENT.oracle(-1),
                lambda: CLIENT.recheck(999), lambda: CLIENT.profile("s01?x=y", "internal"),
            ]
            for call in bad:
                with self.assertRaises(px.OddsFlockError):
                    call()
            fetch.assert_not_called()
        with self.assertRaises(TypeError):
            px.OddsFlock(origin="https://invalid.invalid")
        for name in ("sign", "broadcast", "send", "sign_message", "approve"):
            self.assertFalse(hasattr(CLIENT, name))

    def test_bad_payloads(self):
        for payload in (b"[]", b"{}", b'{"x":1,"x":2}', b'{"x":0.1}', b'{"x":NaN}', b"\xff"):
            if payload == b"{}":
                self.assertEqual(px._decode(payload), {})
            else:
                with self.assertRaises(px.OddsFlockError):
                    px._decode(payload)

    def test_network_guard_and_retry(self):
        with self.assertRaisesRegex(px.OddsFlockError, "UNSUPPORTED_PATH"):
            px._request("https://invalid.invalid")
        with self.assertRaisesRegex(px.OddsFlockError, "UNSUPPORTED_PATH"):
            px._request("/api/v31/forecasts/", body={})
        with self.assertRaisesRegex(px.OddsFlockError, "REDIRECT_REJECTED"):
            px._NoRedirect().redirect_request(None, io.BytesIO(), 302, "", {}, "https://invalid.invalid")
        url = px._ORIGIN + px._ROOT
        with patch("urllib.request.build_opener") as build:
            headers = Message()
            headers["Content-Type"] = "application/json"
            headers["Retry-After"] = "10"
            body = io.BytesIO(b'{"error":{"code":"SOURCE_UNAVAILABLE"}}')
            opener = build.return_value
            opener.open.side_effect = urllib.error.HTTPError(url, 503, "", headers, body)
            with self.assertRaisesRegex(px.OddsFlockError, "SOURCE_UNAVAILABLE") as caught:
                CLIENT.discover()
            self.assertEqual((caught.exception.status, caught.exception.retry_after), (503, 10))
            self.assertEqual(opener.open.call_count, 1)
            self.assertEqual(opener.open.call_args.args[0].full_url, url)
            headers["Content-Length"] = str(px._LIMIT + 1)
            opener.open.side_effect = urllib.error.HTTPError(url, 200, "", headers, io.BytesIO())
            with self.assertRaisesRegex(px.OddsFlockError, "PAYLOAD_TOO_LARGE"):
                CLIENT.discover()


if __name__ == "__main__":
    unittest.main()
