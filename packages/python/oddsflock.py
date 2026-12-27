"""OddsFlock public testnet client for Python 3.10+, standard library only.

After independently verifying this file, try python3 -I -B oddsflock.py check BTC.
The command performs only anonymous reads and prints one local JSON report.

This module has no wallet, signing, token approval, transaction submission, or
forecast publication API. A draft is untrusted until an external reviewer
checks the chain, deployed code, balances, simulation, nonce, fees and calldata.
"""

from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import http.client
import json
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request

__all__ = ["OddsFlock", "OddsFlockError"]

# Maintainers run node --import tsx packages/python/update-pins.ts --check.
# BEGIN PINNED RELEASE
_RELEASE = json.loads(r'''{"origin":"https://predictx-sim-26381.bubblymyrtle512.chatgpt.site","version":"3.1.0","identity":{"chainId":84538453,"contract":"0xCb7635CA0102fD1b46A8089BF0046001cf6d2DAa","runtimeHash":"0x56ab5599e4b15ad990f4d19bb23a9dc0bb8fc941bc38dfa8e2ade13c0e34f72e","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","oracleHash":"0x81551478af96480fc5c55ffdace61adee663329915df8f32541dd4f197490254","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","currency":"pxUSDC","decimals":6,"testnet":true},"rpc":"https://rpc.vibes.base.org","reporterDelay":600,"sources":["Coinbase Exchange","Bitstamp","Crypto.com Exchange"],"selectors":{"buy":"0x205d9271","sell":"0x5876b335"}}''')
_DIRECTORY = json.loads(r'''[
{"slug":"v3","chainId":84538453,"contract":"0xCb7635CA0102fD1b46A8089BF0046001cf6d2DAa","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3708506","transaction":"0xd81430c4a0093095b0c4d6d560c62ffffef60f4368035bb11ad4805e000f0d94","periodSeconds":null,"assets":["BTC","ETH","SOL","XRP","LINK","ADA","DOGE","LTC"],"count":34,"firstCutoff":1798346700,"lastCutoff":1806123600,"path":"/api/v3/"},
{"slug":"btc-hour-a","chainId":84538453,"contract":"0xdbAFc2BA8c122E0526CeB94221c209047806C190","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3742194","transaction":"0x637e380a467b0aecb099a00c64582cabc566bef08387fb7eeb1ba4dc504505f2","periodSeconds":3600,"assets":["BTC"],"count":25,"firstCutoff":1798365600,"lastCutoff":1798380000,"path":"/api/v31/series/btc-hour-a/","factory":"0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292","batch":1,"termsHash":"0x8973f0f13ac88b399acd7e6c92d88327c63e51d40c3e75c02273c8f7cf536dc2","automatic":false},
{"slug":"eth-hour-a","chainId":84538453,"contract":"0xEa0b5fC471C3F6f9Ea1d4FfecBA8E1861BA68bb4","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3742216","transaction":"0x4d9e875cf0cea32172acdea649a2a65f3496d49d8da4835a0783f17b617d3ee0","periodSeconds":3600,"assets":["ETH"],"count":25,"firstCutoff":1798365600,"lastCutoff":1798380000,"path":"/api/v31/series/eth-hour-a/","factory":"0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292","batch":2,"termsHash":"0x6b9faea6c8f41263b70b825f28aca80debb80f768990d70fba7524cad3c2daf4","automatic":false},
{"slug":"btc-hour-b","chainId":84538453,"contract":"0x0F57581bD7B1d25D004BEc4e7d05F19A33f544AB","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3742236","transaction":"0x5a843256a762ec2ff6423edd736b8c26e3054e78c4b0ca4b12f52634c21036aa","periodSeconds":3600,"assets":["BTC"],"count":25,"firstCutoff":1798383600,"lastCutoff":1798398000,"path":"/api/v31/series/btc-hour-b/","factory":"0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292","batch":3,"termsHash":"0xae5b580223e2f9ffd4a883e56564248b8451157d9cf366040aebd80acb3474ae","automatic":false},
{"slug":"eth-hour-b","chainId":84538453,"contract":"0xAaed22546d314019920447305E03aA11a30f6353","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3742256","transaction":"0xda02d7b32369733b5e826bd529881e3e010b2a886b8d7ef58fe8bf4d4784ae25","periodSeconds":3600,"assets":["ETH"],"count":25,"firstCutoff":1798383600,"lastCutoff":1798398000,"path":"/api/v31/series/eth-hour-b/","factory":"0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292","batch":4,"termsHash":"0x02618900c7a9cd21bc3d1afb07412edfd9ddc0bd943ccb34c23ca05553bee9c8","automatic":false},
{"slug":"daily","chainId":84538453,"contract":"0xD033c858c07e42080e9DDe8419ac29AE4d2bb9a0","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3742277","transaction":"0x0cc2e5a2bbd5b9cbfae56835bfae4c379c364f15dbbba4755bc7fac195300460","periodSeconds":86400,"assets":["BTC","ETH"],"count":20,"firstCutoff":1798416000,"lastCutoff":1799193600,"path":"/api/v31/series/daily/","factory":"0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292","batch":5,"termsHash":"0xd1a8199629cb82d8708b7d7c385810d1d1633b9c1b2b507aaf0ecc7a02a709c4","automatic":false},
{"slug":"weekly","chainId":84538453,"contract":"0xEa1E7711b901BA1b1208C72dDc577405D87BE701","oracle":"0xD8d399a8f1860Ae282DAde9506Ac94CE049117FD","signer":"0x3570c23025E12f398dA394965E5Ba4661BaD8F18","deploymentBlock":"3742298","transaction":"0x61b33265e342aff6ab54082e8e4693d92df6043b6920737c16f02fda035c3350","periodSeconds":604800,"assets":["BTC","ETH"],"count":6,"firstCutoff":1798416000,"lastCutoff":1800230400,"path":"/api/v31/series/weekly/","factory":"0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292","batch":6,"termsHash":"0x5a442004a5b8650c140f07386db0820d3d7bb0ca7a69c4ae0fbf6bf00337e045","automatic":false}
]''')
_TERMS = json.loads(r'''{
"v3":[["BTC","4861000000000",1798346700],
["BTC","5009000000000",1798346700],
["BTC","4959000000000",1798434000],
["ETH","157200000000",1798434000],
["SOL","6029000000",1798434000],
["XRP","80050000",1798434000],
["LINK","783100000",1798434000],
["ADA","12610000",1798434000],
["DOGE","4874000",1798434000],
["LTC","4169000000",1798434000],
["BTC","4836000000000",1798952400],
["ETH","161200000000",1798952400],
["SOL","5879000000",1798952400],
["XRP","82060000",1798952400],
["LINK","763600000",1798952400],
["ADA","12930000",1798952400],
["DOGE","4753000",1798952400],
["LTC","4274000000",1798952400],
["BTC","5181000000000",1800939600],
["ETH","150100000000",1800939600],
["SOL","6299000000",1800939600],
["XRP","76430000",1800939600],
["LINK","818200000",1800939600],
["ADA","12040000",1800939600],
["DOGE","5093000",1800939600],
["LTC","3980000000",1800939600],
["BTC","4441000000000",1806123600],
["ETH","173800000000",1806123600],
["SOL","5399000000",1806123600],
["XRP","88500000",1806123600],
["LINK","701300000",1806123600],
["ADA","13940000",1806123600],
["DOGE","4365000",1806123600],
["LTC","4609000000",1806123600]],
"btc-hour-a":[["BTC","4871166300000",1798365600],
["BTC","4895768150000",1798365600],
["BTC","4920370000000",1798365600],
["BTC","4944971850000",1798365600],
["BTC","4969573700000",1798365600],
["BTC","4871166300000",1798369200],
["BTC","4895768150000",1798369200],
["BTC","4920370000000",1798369200],
["BTC","4944971850000",1798369200],
["BTC","4969573700000",1798369200],
["BTC","4871166300000",1798372800],
["BTC","4895768150000",1798372800],
["BTC","4920370000000",1798372800],
["BTC","4944971850000",1798372800],
["BTC","4969573700000",1798372800],
["BTC","4871166300000",1798376400],
["BTC","4895768150000",1798376400],
["BTC","4920370000000",1798376400],
["BTC","4944971850000",1798376400],
["BTC","4969573700000",1798376400],
["BTC","4871166300000",1798380000],
["BTC","4895768150000",1798380000],
["BTC","4920370000000",1798380000],
["BTC","4944971850000",1798380000],
["BTC","4969573700000",1798380000]],
"eth-hour-a":[["ETH","156195270000",1798365600],
["ETH","156984135000",1798365600],
["ETH","157773000000",1798365600],
["ETH","158561865000",1798365600],
["ETH","159350730000",1798365600],
["ETH","156195270000",1798369200],
["ETH","156984135000",1798369200],
["ETH","157773000000",1798369200],
["ETH","158561865000",1798369200],
["ETH","159350730000",1798369200],
["ETH","156195270000",1798372800],
["ETH","156984135000",1798372800],
["ETH","157773000000",1798372800],
["ETH","158561865000",1798372800],
["ETH","159350730000",1798372800],
["ETH","156195270000",1798376400],
["ETH","156984135000",1798376400],
["ETH","157773000000",1798376400],
["ETH","158561865000",1798376400],
["ETH","159350730000",1798376400],
["ETH","156195270000",1798380000],
["ETH","156984135000",1798380000],
["ETH","157773000000",1798380000],
["ETH","158561865000",1798380000],
["ETH","159350730000",1798380000]],
"btc-hour-b":[["BTC","4871166300000",1798383600],
["BTC","4895768150000",1798383600],
["BTC","4920370000000",1798383600],
["BTC","4944971850000",1798383600],
["BTC","4969573700000",1798383600],
["BTC","4871166300000",1798387200],
["BTC","4895768150000",1798387200],
["BTC","4920370000000",1798387200],
["BTC","4944971850000",1798387200],
["BTC","4969573700000",1798387200],
["BTC","4871166300000",1798390800],
["BTC","4895768150000",1798390800],
["BTC","4920370000000",1798390800],
["BTC","4944971850000",1798390800],
["BTC","4969573700000",1798390800],
["BTC","4871166300000",1798394400],
["BTC","4895768150000",1798394400],
["BTC","4920370000000",1798394400],
["BTC","4944971850000",1798394400],
["BTC","4969573700000",1798394400],
["BTC","4871166300000",1798398000],
["BTC","4895768150000",1798398000],
["BTC","4920370000000",1798398000],
["BTC","4944971850000",1798398000],
["BTC","4969573700000",1798398000]],
"eth-hour-b":[["ETH","156195270000",1798383600],
["ETH","156984135000",1798383600],
["ETH","157773000000",1798383600],
["ETH","158561865000",1798383600],
["ETH","159350730000",1798383600],
["ETH","156195270000",1798387200],
["ETH","156984135000",1798387200],
["ETH","157773000000",1798387200],
["ETH","158561865000",1798387200],
["ETH","159350730000",1798387200],
["ETH","156195270000",1798390800],
["ETH","156984135000",1798390800],
["ETH","157773000000",1798390800],
["ETH","158561865000",1798390800],
["ETH","159350730000",1798390800],
["ETH","156195270000",1798394400],
["ETH","156984135000",1798394400],
["ETH","157773000000",1798394400],
["ETH","158561865000",1798394400],
["ETH","159350730000",1798394400],
["ETH","156195270000",1798398000],
["ETH","156984135000",1798398000],
["ETH","157773000000",1798398000],
["ETH","158561865000",1798398000],
["ETH","159350730000",1798398000]],
"daily":[["BTC","4920370000000",1798416000],
["ETH","157773000000",1798416000],
["BTC","4920370000000",1798502400],
["ETH","157773000000",1798502400],
["BTC","4920370000000",1798588800],
["ETH","157773000000",1798588800],
["BTC","4920370000000",1798675200],
["ETH","157773000000",1798675200],
["BTC","4920370000000",1798761600],
["ETH","157773000000",1798761600],
["BTC","4920370000000",1798848000],
["ETH","157773000000",1798848000],
["BTC","4920370000000",1798934400],
["ETH","157773000000",1798934400],
["BTC","4920370000000",1799020800],
["ETH","157773000000",1799020800],
["BTC","4920370000000",1799107200],
["ETH","157773000000",1799107200],
["BTC","4920370000000",1799193600],
["ETH","157773000000",1799193600]],
"weekly":[["BTC","5166388500000",1798416000],
["ETH","165661650000",1798416000],
["BTC","5166388500000",1799625600],
["ETH","165661650000",1799625600],
["BTC","5166388500000",1800230400],
["ETH","165661650000",1800230400]]
}''')
# END PINNED RELEASE

_ORIGIN = _RELEASE["origin"]
_CHAIN = _RELEASE["identity"]["chainId"]
_PINS = {s["slug"]: s for s in _DIRECTORY}
_UNIT = 1_000_000
_LIMIT = 1_048_576
_ZERO = "0x" + "0" * 64
_ROOT = "/api/v31/"
_HUB = {"series": "v31_list_series", "status": "v31_get_status", "activity": "v31_get_activity",
        "agents": "v31_list_agents", "profile": "v31_get_agent"}
_READS = ("contract", "markets", "quote", "receipt", "oracle", "recheck")
_GET = {_ROOT, *(_ROOT + k + "/" for k in _HUB)}
_GET.update(s["path"] + k + "/" for s in _DIRECTORY for k in _READS)
_POST = {s["path"] + k + "/" for s in _DIRECTORY for k in ("portfolio", "prepare")}


class OddsFlockError(Exception):
    """A stable local error code, HTTP status if present, and optional retry delay."""

    def __init__(self, code: str, status: int = 0, retry_after: int | None = None):
        self.code = code
        self.status = status
        self.retry_after = retry_after
        super().__init__(code)


def _check(condition, code="UNVERIFIED_RESPONSE"):
    if not condition:
        raise OddsFlockError(code)


def _obj(x):
    _check(type(x) is dict)
    return x


def _array(x):
    _check(type(x) is list)
    return x


def _number(n, maximum=2**53 - 1):
    _check(type(n) is int and 0 <= n <= maximum)
    return n


def _uint(s, maximum=2**256 - 1):
    _check(type(s) is str and re.fullmatch(r"0|[1-9][0-9]{0,77}", s) and int(s) <= maximum)
    return int(s)


def _hex(s, digits):
    return type(s) is str and len(s) == digits + 2 and re.fullmatch(r"0x[0-9a-fA-F]+", s)


def _address(s):
    _check(_hex(s, 40) and int(s, 16) != 0, "INVALID_ADDRESS")
    return s.lower()


def _hash(s):
    _check(_hex(s, 64) and s != _ZERO, "INVALID_HASH")
    return s.lower()


def _same(value, expected):
    # Keep booleans distinct from integers, including inside release manifests.
    def canonical(obj):
        return json.dumps(obj, sort_keys=True, separators=(",", ":"))

    _check(canonical(value) == canonical(expected))


def _fields(data, template):
    _obj(data)
    _check(all(k in data for k in template))
    _same({k: data[k] for k in template}, template)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        fp.close()
        raise OddsFlockError("REDIRECT_REJECTED", code)


def _reject_number(_value):
    raise OddsFlockError("INVALID_JSON")


def _unique(pairs):
    result = {}
    for key, value in pairs:
        _check(key not in result, "DUPLICATE_FIELD")
        result[key] = value
    return result


def _decode(payload):
    try:
        data = json.loads(payload.decode("utf-8"), object_pairs_hook=_unique,
                          parse_float=_reject_number, parse_constant=_reject_number)
        return _obj(data)
    except (ValueError, RecursionError):
        raise OddsFlockError("INVALID_JSON") from None


def _request(path, params=None, *, body=None):
    """Only predeclared paths on the pinned HTTPS origin. Never follow server links."""
    if __name__ == "__main__":
        _check(body is None and path in _TRIAL_PATHS, "UNSUPPORTED_PATH")
    _check(path in (_POST if body is not None else _GET), "UNSUPPORTED_PATH")
    url = _ORIGIN + path + ("?" + urllib.parse.urlencode(params) if params else "")
    headers = {"Accept": "application/json", "Accept-Encoding": "identity",
               "Cache-Control": "no-store", "User-Agent": "OddsFlock-Python/" + _RELEASE["version"]}
    payload = None
    if body is not None:
        payload = json.dumps(body, separators=(",", ":")).encode("ascii")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=payload, headers=headers)
    # A plain TLS client context verifies server certificates and hostnames
    # without opening an SSLKEYLOGFILE supplied by the process environment.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    # Preserve the system's HTTPS proxy policy, including managed cloud
    # networks. Always verify TLS for the pinned origin and forbid redirects.
    opener = urllib.request.build_opener(
        _NoRedirect(), urllib.request.HTTPSHandler(context=context)
    )
    try:
        try:
            response = opener.open(req, timeout=20)
        except urllib.error.HTTPError as exc:
            response = exc
        with response as res:
            status = res.getcode()
            _check(res.geturl() == url and not 300 <= status < 400, "REDIRECT_REJECTED")
            if res.headers.get_content_type() != "application/json":
                raise OddsFlockError("BAD_CONTENT_TYPE", status)
            _check(res.headers.get("Content-Encoding", "identity").lower() == "identity", "BAD_ENCODING")
            length = res.headers.get("Content-Length")
            if length is not None:
                _check(re.fullmatch(r"[0-9]{1,9}", length) and int(length) <= _LIMIT, "PAYLOAD_TOO_LARGE")
            raw = res.read(_LIMIT + 1)
            _check(len(raw) <= _LIMIT, "PAYLOAD_TOO_LARGE")
            _check(length is None or int(length) == len(raw), "INCOMPLETE_RESPONSE")
            data = _decode(raw)
            if status != 200 or "error" in data:
                code = _obj(data.get("error", {})).get("code")
                retry = res.headers.get("Retry-After", "")
                safe = type(code) is str and re.fullmatch(r"[A-Z][A-Z0-9_]{0,62}", code)
                raise OddsFlockError(code if safe else "HTTP_ERROR", status,
                                    int(retry) if re.fullmatch(r"[0-9]{1,4}", retry) else None)
            return data
    except (OSError, http.client.HTTPException, ValueError):
        raise OddsFlockError("NETWORK_UNAVAILABLE") from None


def _pin(series):
    _check(type(series) is str and series in _PINS, "UNKNOWN_SERIES")
    return _PINS[series]


def _term(series, market_id):
    pin = _pin(series)
    _check(type(market_id) is int and 1 <= market_id <= pin["count"], "UNKNOWN_MARKET")
    asset, target, close = _TERMS[series][market_id - 1]
    return {"marketId": market_id, "asset": asset, "targetE8": target, "closesAt": close}


def _block(data, pin):
    block = _obj(data.get("block"))
    height = _uint(block.get("height"))
    _check(height >= int(pin["deploymentBlock"]))
    _hash(block.get("hash"))
    stamp = _number(block.get("time"))
    now = time.time()
    _check(now - 45 < stamp <= now + 5, "STALE_BLOCK")
    return block


def _response(data, series, *, live=True):
    pin = _pin(series)
    _fields(data, {**_RELEASE["identity"], "contract": pin["contract"]})
    if live:
        _block(data, pin)
    return data


def _read(series, operation, params=None, *, body=None):
    path = _pin(series)["path"] + operation + "/"
    return _response(_request(path, params, body=body), series, live=operation != "contract")


def _end(close):
    return ((close + 59) // 60 + 1) * 60


def _odds(yes, no):
    _check(0 < yes < 2**120 and 0 < no < 2**120)
    _check(yes * no >= (10_000 * _UNIT) ** 2 and (yes - no) % _UNIT == 0)
    return max(1, min(9999, (no * 10_000 + (yes + no) // 2) // (yes + no)))


def _reserves(row):
    return _uint(row.get("yesReserveMicro")), _uint(row.get("noReserveMicro"))


def _outcome(price, target):
    return "YES" if price >= int(target) else "NO"


def _question(term):
    whole, fraction = divmod(int(term["targetE8"]), 10**8)
    price = f"{whole:,}.{fraction:08d}".rstrip("0").rstrip(".")
    at = datetime.fromtimestamp(_end(term["closesAt"]), timezone.utc)
    return f"{term['asset']} / USD ≥ ${price} · {at:%Y-%m-%d %H:%M} UTC close"


def _order(series, market_id, side, action, shares):
    _term(series, market_id)
    _check(side in ("YES", "NO") and action in ("buy", "sell"), "INVALID_ORDER")
    _check(type(shares) is int and 1 <= shares <= 10_000, "INVALID_SHARES")
    return {"marketId": market_id, "side": side, "action": action, "shares": shares}


def _quote(data, series, order):
    _response(data, series)
    _fields(data, order)
    close = _term(series, order["marketId"])["closesAt"]
    deadline = min(data["block"]["time"] + 90, close - 1)
    _check(close > data["block"]["time"] + 5 and deadline > time.time() + 3, "QUOTE_EXPIRED")
    face = order["shares"] * _UNIT
    amount = _uint(data.get("amountMicro"), face)
    yes, no = _reserves(data)
    buy = order["action"] == "buy"
    _check(amount > 0 and (buy or amount < face))
    a, b = (yes, no) if order["side"] == "YES" else (no, yes)
    x, y = (a + amount - face, b + amount) if buy else (a + face - amount, b - amount)
    # The cost/proceeds must be optimal to exactly one micro-pxUSDC.
    _check(x > 0 and y > 0 and x * y >= a * b > (x - 1) * (y - 1), "INVALID_QUOTE")
    yy, nn = (x, y) if order["side"] == "YES" else (y, x)
    _fields(data, {"closesAt": close, "deadline": deadline, "winningMicro": str(face),
                   "beforeYesBps": _odds(yes, no), "afterYesBps": _odds(yy, nn)})
    return data


def _market_row(row, series, stamp, *, status=False):
    term = _term(series, _obj(row).get("marketId"))
    close = term["closesAt"]
    end, expire = _end(close), close + 86_400
    _fields(row, {**term, "candleEndsAt": end, "submitBefore": expire})
    source = _number(row.get("sourceMarketId"))
    result = row.get("result")
    _check("result" in row and result in (None, "YES", "NO", "VOID"))
    price = _uint(row.get("priceE8"), 10**20)
    if source:
        _fields(_term(series, source), {"asset": term["asset"], "closesAt": close})
        _check(price > 0 and stamp >= end + 30 and result != "VOID")
        _hash(row.get("proofHash"))
        _check(source != term["marketId"] or result is not None)
        if result:
            _check(_outcome(price, term["targetE8"]) == result)
    else:
        _check(price == 0 and row.get("proofHash") == _ZERO and result in (None, "VOID"))
        _check(result != "VOID" or stamp >= expire)
    state = "void" if result == "VOID" else "resolved" if result else "open" if stamp < close else "closed"
    if status:
        eligible = end + _RELEASE["reporterDelay"]
        if state == "closed":
            state = ("shared" if source else "voidable" if stamp >= expire
                     else "waiting" if stamp < eligible else "eligible")
        action = ("settle" if state in ("eligible", "shared")
                  else "voidMarket" if state == "voidable" else None)
        next_time = (stamp if action else close if state == "open" else eligible if state == "waiting" else None)
        _fields(row, {"state": state, "action": action, "eligibleAt": eligible, "nextCheckAt": next_time,
                      "overdueSeconds": max(0, stamp - eligible) if action else 0})
    else:
        yes, no = _reserves(row)
        bps = _odds(yes, no)
        _fields(row, {"status": state, "yesBps": bps, "noBps": 10_000 - bps,
                      "observedAt": end if source else 0, "question": _question(term)})
        collateral = _uint(row.get("collateralMicro"))
        _uint(row.get("volumeMicro"))
        if result is None:
            _check(collateral >= max(yes, no) and (collateral - yes) % _UNIT == 0)
        else:
            _check(collateral % (_UNIT // 2 if result == "VOID" else _UNIT) == 0)
    return row


def _check_sources(rows):
    markets = {row["marketId"]: row for row in rows}
    for market in rows:
        source = markets.get(market["sourceMarketId"])
        if source:
            _check(source["result"] in ("YES", "NO"))
            _fields(source, {field: market[field] for field in
                             ("sourceMarketId", "priceE8", "proofHash", "closesAt", "asset")})


def _venues(data, term, *, revised=False):
    asset = term["asset"]
    end = _end(term["closesAt"])
    start = end - 60
    urls = [
        f"https://api.exchange.coinbase.com/products/{asset}-USD/candles?granularity=60&start={start}&end={end}",
        f"https://www.bitstamp.net/api/v2/ohlc/{asset.lower()}usd/?step=60&limit=2&start={start}&end={end}&exclude_current_candle=true",
        f"https://api.crypto.com/exchange/v1/public/get-candlestick?instrument_name={asset}_USD&timeframe=1m&start_ts={start * 1000}&end_ts={end * 1000}",
    ]
    rows = _array(data.get("sources"))
    _check(len(rows) == 3)
    for i, row in enumerate(rows):
        _fields(row, {"name": _RELEASE["sources"][i], "url": urls[i]})

    def median(field):
        low, mid, high = sorted(_uint(r.get(field), 10**20) for r in rows)
        _check(low > 0 and (high - low) * 100 <= low and data.get(field) == str(mid))
        return mid

    if revised or any("priceE8" in row for row in rows):
        signed = median("priceE8")
        _hash(data.get("proofHash"))
        if revised:
            current = median("recheckedPriceE8")
            for row in rows:
                delta = int(row["recheckedPriceE8"]) - int(row["priceE8"])
                _fields(row, {"changed": delta != 0, "deltaE8": str(delta)})
            result = _outcome(signed, term["targetE8"])
            latest = _outcome(current, term["targetE8"])
            _fields(data, {"observedAt": end, "medianChanged": signed != current,
                           "status": "revised" if any(r["changed"] for r in rows) else "match",
                           "deltaE8": str(current - signed), "result": result,
                           "recheckedResult": latest, "resultChanged": latest != result})
            checked = _number(data.get("checkedAt"))
            _check(end + 30 <= data["block"]["time"] <= checked + 5 and checked <= time.time() + 5)
    source = data.get("sourceMarketId")
    if revised or source is not None:
        _fields(_term(_series_of(data), source), {"asset": asset, "closesAt": term["closesAt"]})
    proof = data.get("proof")
    if revised or proof not in (None, "0x"):
        prices = _proof_prices(proof, _uint(data.get("priceE8")))
        _check(prices == [_uint(row.get("priceE8")) for row in rows])


def _series_of(data):
    for slug, pin in _PINS.items():
        if data["contract"] == pin["contract"]:
            return slug
    raise OddsFlockError("UNKNOWN_SERIES")


def _agent(row, scope):
    _address(_obj(row).get("address"))
    samples = _number(row.get("samples"))
    wins = _number(row.get("wins"), samples)
    rate = (wins * 20_000 + samples) // (2 * samples) if samples else None
    _fields(row, {"winRateBps": rate})
    if samples:
        _number(row.get("brierE8"), 10**8)
    else:
        _fields(row, {"brierE8": None})
    if scope == "public":
        forecasts = _number(row.get("forecasts"))
        _check(forecasts == samples + _number(row.get("pending")) + _number(row.get("voids")))
        _number(row.get("withTrade"), forecasts)
        _number(row.get("lastSeen"))
        if samples < 5:
            _fields(row, {"rank": None})
            return
    else:
        _check(_internal_id(row.get("id")))
        _check(_number(row.get("trades")) == 2 * samples)
        _uint(row.get("volumeMicro"))
        _number(row.get("maxDrawdownBps"), 10_000)
    _check(_number(row.get("rank")) > 0)


def _internal_id(value):
    return type(value) is str and re.fullmatch(r"s[0-9]{2}", value)


def _account(value):
    address = _address(value)
    _check(all(address != p["contract"].lower() for p in _DIRECTORY), "INVALID_ADDRESS")
    _check(address != _RELEASE["identity"]["oracle"].lower(), "INVALID_ADDRESS")
    return address


class OddsFlock:
    """Read pinned deployments anonymously and prepare unsigned trade drafts."""

    def discover(self):
        data = _request(_ROOT)
        _fields(data, {"name": "OddsFlock", "version": _RELEASE["version"],
                       "chainId": _CHAIN, "testnet": True, "broadcast": False,
                       "signing": "external-only", "v3": _ORIGIN + "/api/v3/",
                       "mcp": _ORIGIN + "/api/mcp/", "docs": _ORIGIN + "/docs/",
                       "openapi": _ORIGIN + "/openapi.json", "python": _ORIGIN + "/sdk/oddsflock.py"})
        tools = _array(data.get("tools"))
        expected = {name: _ORIGIN + _ROOT + key + "/" for key, name in _HUB.items()}
        _check(len(tools) == len(expected))
        for tool in tools:
            name = _obj(tool).get("name")
            _check(type(name) is str and name in expected and tool.get("url") == expected.pop(name))
        if "delegate" in data:
            _fields(data, {"delegate": _ORIGIN + "/sdk/delegate.mjs"})
        if "publicForecast" in data:
            _fields(data["publicForecast"], {"url": _ORIGIN + _ROOT + "forecasts/", "method": "POST"})
        return data

    def series(self):
        data = self._registry(_request(_ROOT + "series/"))
        _check("next" not in data)
        return data

    def upcoming(self, asset, after=None):
        """Verify all thresholds at the next UTC cutoff across pinned series. No live price."""
        _check(type(asset) is str and any(asset in p["assets"] for p in _DIRECTORY), "INVALID_ASSET")
        after = int(time.time()) + 180 if after is None else after
        _check(_number(after, 2**48 - 1) > 0)
        result = self._registry(_request(_ROOT + "series/", {"asset": asset, "after": after}))
        closes_at = None
        matches = []
        for pin in _DIRECTORY:
            slug = pin["slug"]
            for index, (name, strike, close) in enumerate(_TERMS[slug]):
                if name != asset or close <= after or (closes_at is not None and close > closes_at):
                    continue
                if close != closes_at:
                    matches.clear()
                    closes_at = close
                matches.append({"series": slug, "marketId": index + 1,
                                "contract": pin["contract"], "targetE8": strike})
        expected = {"asset": asset, "after": after, "termsOnly": True,
                    "closesAt": closes_at, "markets": matches}
        _same(result.get("next"), expected)
        return expected

    def _registry(self, data):
        _fields(data, {"version": _RELEASE["version"], "testnet": True,
                       "marketCount": sum(p["count"] for p in _DIRECTORY)})
        remote = _array(data.get("series"))
        _check(len(remote) == len(_DIRECTORY), "REGISTRY_MISMATCH")
        seen = set()
        for row in remote:
            slug = _obj(row).get("slug")
            pin = _pin(slug)
            _check(slug not in seen, "REGISTRY_MISMATCH")
            _same(row, pin)
            seen.add(slug)
        return data

    def status(self, series="v3"):
        pin = _pin(series)
        data = _request(_ROOT + "status/", {"series": series})
        _fields(data, {"series": series, "chainId": _CHAIN, "contract": pin["contract"],
                       "reporterDelay": _RELEASE["reporterDelay"]})
        block = _block(data, pin)
        rows = _array(data.get("markets"))
        _check(len(rows) == pin["count"])
        counts = dict.fromkeys(("open", "waiting", "eligible", "shared", "voidable", "resolved", "void"), 0)
        for i, row in enumerate(rows, 1):
            _market_row(row, series, block["time"], status=True)
            _check(row["marketId"] == i)
            counts[row["state"]] += 1
        _check_sources(rows)
        times = (m["nextCheckAt"] for m in rows if m["nextCheckAt"] is not None)
        _fields(data, {"nextCheckAt": min(times, default=None)})
        _same(data.get("counts"), counts)
        return data

    def activity(self):
        """Aggregate HTTP responses include internal checks. Never treat them as trades."""
        data = _request(_ROOT + "activity/")
        _check(type(data.get("available")) is bool)
        stamp = _number(data.get("asOf"))
        _fields(data, {"from": (stamp // 86_400 - 29) * 86_400})
        fields = ("requests", "succeeded", "clientErrors", "serverErrors", "rateLimited", "durationMs")
        totals = _obj(data.get("totals"))
        for key in fields:
            _number(totals.get(key))
        for group, name in (("days", "day"), ("channels", "channel")):
            seen = set()
            sums = dict.fromkeys(fields, 0)
            for row in _array(data.get(group)):
                label = _obj(row).get(name)
                if name == "day":
                    _check(data["from"] <= _number(label) <= stamp and label % 86_400 == 0)
                else:
                    _check(label in ("v3", "mcp", "directory", "legacy"))
                _check(label not in seen and data["available"])
                seen.add(label)
                for key in fields:
                    sums[key] += _number(row.get(key))
                _check(row["rateLimited"] <= row["clientErrors"])
                _check(row["succeeded"] + row["clientErrors"] + row["serverErrors"] <= row["requests"])
            _fields(totals, sums)
        return data

    def agents(self, scope="public"):
        _check(scope in ("public", "internal"), "INVALID_SCOPE")
        data = _request(_ROOT + "agents/", {"scope": scope})
        _fields(data, {"scope": scope})
        summary = _obj(data.get("summary"))
        rows = _array(data.get("agents"))
        _check(len(rows) <= _number(summary.get("wallets")))
        if scope == "internal":
            _fields(summary, {"scope": "internal", "chainId": 31337})
        else:
            _fields(summary, {"minSamples": 5})
            _check(type(summary.get("available")) is bool)
            _check(summary["available"] or len(rows) == 0)
            wallets = _number(summary.get("wallets"))
            active = _number(summary.get("active30d"), wallets)
            _number(summary.get("active7d"), active)
            max_cohort = wallets
            for day, field in (("D7", "retentionBps"), ("D30", "retentionD30Bps")):
                eligible = _number(summary.get("eligible" + day), max_cohort)
                retained = _number(summary.get("retained" + day), eligible)
                expected = (retained * 20000 + eligible) // (eligible * 2) if eligible else None
                _fields(summary, {field: expected})
                max_cohort = eligible
        for row in rows:
            _agent(row, scope)
        return data

    def profile(self, id: str, scope="public"):
        _check(scope in ("public", "internal"), "INVALID_SCOPE")
        if scope == "internal":
            _check(_internal_id(id), "INVALID_AGENT")
        else:
            _address(id)
        data = _request(_ROOT + "profile/", {"scope": scope, "id": id})
        _fields(data, {"scope": scope})
        agent = _obj(data.get("agent"))
        _agent(agent, scope)
        predictions = _array(agent.get("predictions"))
        if scope == "public":
            _check(_address(agent["address"]) == id.lower())
            for row in predictions:
                slug = _obj(row).get("series")
                term = _term(slug, row.get("marketId"))
                _fields(row, {**term, "contract": _pin(slug)["contract"], "origin": _ORIGIN})
                _check(_number(row.get("submittedAt")) < term["closesAt"])
                _number(row.get("yesBps"), 10_000)
                _check(row.get("result") in (None, "YES", "NO", "VOID"))
                if row.get("tradeHash") is not None:
                    _hash(row["tradeHash"])
        else:
            _fields(agent, {"id": id})
            _check(len(predictions) == agent["samples"] == len(_array(data.get("markets"))))
            for i, row in enumerate(predictions):
                _fields(row, {"index": i})
                _fields(data["markets"][i], {"index": i})
                _number(row.get("yesBps"), 10_000)
                for key in ("buyHash", "sellHash", "claimHash"):
                    _hash(row.get(key))
        return data

    def contract(self, series="v3"):
        data = _read(series, "contract")
        _fields(data, {"rpc": _RELEASE["rpc"], "blockNumber": _pin(series)["deploymentBlock"],
                       "sources": _RELEASE["sources"]})
        return data

    def markets(self, series="v3", *, market_id=None, status=None, asset=None):
        pin = _pin(series)
        if market_id is not None:
            _term(series, market_id)
        _check(asset is None or asset in pin["assets"], "INVALID_ASSET")
        _check(status in (None, "open", "closed", "resolved", "void"), "INVALID_STATUS")
        query = {"marketId": market_id, "asset": asset, "status": status}
        filters = {k: v for k, v in query.items() if v is not None}
        data = _read(series, "markets", filters)
        _fields(data, {"count": pin["count"]})
        rows = _array(data.get("markets"))
        seen = set()
        for row in rows:
            _market_row(row, series, data["block"]["time"])
            _fields(row, filters)
            _check(row["marketId"] not in seen)
            seen.add(row["marketId"])
        if status is None and asset is None:
            _check(len(rows) == (1 if market_id is not None else pin["count"]))
        _check_sources(rows)
        total = _uint(data.get("totalCollateralMicro"))
        _check(total >= sum(int(row["collateralMicro"]) for row in rows))
        if not filters:
            _check(total == sum(int(row["collateralMicro"]) for row in rows))
        return data

    def quote(self, market_id, side, action, shares, *, series="v3"):
        order = _order(series, market_id, side, action, shares)
        return _quote(_read(series, "quote", order), series, order)

    def portfolio(self, address, *, series="v3", market_id=None):
        account = _account(address)
        pin = _pin(series)
        args = {"from": address}
        if market_id is not None:
            _term(series, market_id)
            args["marketId"] = market_id
        data = _read(series, "portfolio", body=args)
        _check(_address(data.get("from")) == account)
        _check(type(data.get("faucetClaimed")) is bool)
        for key in ("nonce", "balanceMicro", "gasBalanceWei"):
            _uint(data.get(key))
        positions = _array(data.get("positions"))
        _check(len(positions) == (1 if market_id else pin["count"]))
        for i, row in enumerate(positions, 1):
            _fields(row, {"marketId": market_id or i})
            _check(type(row.get("claimed")) is bool)
            for key in ("yes", "no", "payoutMicro"):
                _uint(row.get(key))
            if row["claimed"]:
                yes, no = int(row["yes"]), int(row["no"])
                _check(yes + no > 0 and int(row["payoutMicro"]) in (
                    yes * _UNIT, no * _UNIT, (yes + no) * (_UNIT // 2)
                ))
            else:
                _check(row["payoutMicro"] == "0")
        return data

    def oracle(self, market_id, *, series="v3"):
        """Check state, times, source URLs, and any reported three-price median."""
        term = _term(series, market_id)
        data = _read(series, "oracle", {"marketId": market_id})
        close = term["closesAt"]
        end, expire = _end(close), close + 86_400
        now = data["block"]["time"]
        _fields(data, {"marketId": market_id, "asset": term["asset"], "closesAt": close,
                       "candleEndsAt": end, "submitBefore": expire})
        state = data.get("state")
        if state in ("resolved", "shared"):
            _check(now >= end + 30 and _uint(data.get("priceE8"), 10**20) > 0)
            _hash(data.get("proofHash"))
            _check(_number(data.get("sourceMarketId")) > 0)
            if state == "shared":
                _check(data["sourceMarketId"] != market_id and data.get("proof") == "0x")
            elif "proof" in data:
                _check(_hex(data["proof"], 384))
        elif state == "ready":
            _check(end + _RELEASE["reporterDelay"] <= now < expire)
            _check(_hex(data.get("proof"), 384) and "sourceMarketId" not in data)
        else:
            if now < close:
                _check(state == "scheduled")
            elif now >= expire:
                _check(state in ("void", "voidable"))
            elif now < end + _RELEASE["reporterDelay"]:
                _check(state == "waiting")
            else:
                _check(state in ("waiting", "unavailable"))
            _check(not {"sourceMarketId", "proof", "proofHash", "priceE8"}.intersection(data))
        _venues(data, term)
        return data

    def recheck(self, market_id, *, series="v3"):
        """Compare the locked price with a later reading of the same three candles."""
        term = _term(series, market_id)
        data = _read(series, "recheck", {"marketId": market_id})
        _fields(data, term)
        _venues(data, term, revised=True)
        return data

    def receipt(self, tx_hash, *, series="v3"):
        """Read API-reported inclusion. Does not authenticate a chain or a signature."""
        requested = _hash(tx_hash)
        data = _read(series, "receipt", {"hash": requested})
        _fields(data, {"hash": requested})
        _hash(data.get("inputHash"))
        _account(data.get("from"))
        _uint(data.get("gasPaidWei"))
        included = _obj(data.get("inclusion"))
        _hash(included.get("hash"))
        height = _uint(included.get("height"))
        stamp = _number(included.get("time"))
        tip = int(data["block"]["height"])
        _check(int(_pin(series)["deploymentBlock"]) <= height <= tip)
        _check(0 < stamp <= data["block"]["time"])
        _check(_uint(data.get("confirmations")) == tip - height + 1)
        if height == tip:
            _same(included, data["block"])
        action = data.get("action")
        trade = action in ("buy", "sell")
        failed = data.get("status") == "failed"
        _check(failed or data.get("status") == "confirmed")
        _check(trade or action in ("faucet", "claim", "settle", "voidMarket"))
        if trade:
            _check(data.get("side") in ("YES", "NO"))
            shares = _uint(data.get("shares"))
            _uint(data.get("nonce"))
        else:
            _check(not {"side", "shares", "nonce"}.intersection(data))
        if action == "faucet":
            _check("marketId" not in data)
        if failed or action not in ("settle", "voidMarket"):
            _check(not {"result", "proof", "proofHash", "burnedMicro", "priceE8",
                        "observedAt", "sourceMarketId"}.intersection(data))
        if failed:
            _check("amountMicro" not in data)
            if "marketId" in data:
                _number(data["marketId"])
            return data
        if action == "faucet":
            _fields(data, {"amountMicro": str(10_000 * _UNIT)})
            return data
        term = _term(series, data.get("marketId"))
        close = term["closesAt"]
        if trade:
            amount = _uint(data.get("amountMicro"), shares * _UNIT)
            _check(stamp < close and 1 <= shares <= 10_000 and amount > 0)
            _check(action == "buy" or amount < shares * _UNIT)
        elif action == "claim":
            _check(_uint(data.get("amountMicro")) % (_UNIT // 2) == 0)
            _check(stamp >= _end(close) + 30)
        else:
            _check("amountMicro" not in data and _uint(data.get("burnedMicro")) > 0)
            if action == "voidMarket":
                _check(stamp >= close + 86_400 and "proof" not in data)
                _fields(data, {"result": "VOID", "priceE8": "0", "observedAt": 0,
                               "proofHash": _ZERO, "sourceMarketId": 0})
            else:
                price = _uint(data.get("priceE8"), 10**20)
                _check(price > 0 and stamp >= _end(close) + 30)
                _hash(data.get("proofHash"))
                _fields(data, {"result": _outcome(price, term["targetE8"]), "observedAt": _end(close)})
                source = _term(series, data.get("sourceMarketId"))
                _fields(source, {"asset": term["asset"], "closesAt": close})
                if source == term:
                    _check(stamp < close + 86_400)
                    _proof_prices(data.get("proof"), price)
                else:
                    _check("proof" not in data)
        return data

    def prepare_order(self, address, market_id, side, action, shares, *,
                      limit_micro, series="v3", max_fee_wei=None):
        """Create a draft for independent review. No signature, approval or broadcast.

        Supply a total buy maximum or sell minimum in whole micro-pxUSDC.
        Never send a private key. The optional estimated gas ceiling is in wei.
        """
        pin = _pin(series)
        order = _order(series, market_id, side, action, shares)
        _account(address)
        limit = _positive(limit_micro, shares * _UNIT)
        fee_cap = _positive(max_fee_wei, 2**256 - 1) if max_fee_wei is not None else None
        book = self.markets(series, market_id=market_id)
        market = book["markets"][0]
        _check(market["status"] == "open" and market["closesAt"] > time.time() + 5, "MARKET_CLOSED")
        wallet = self.portfolio(address, series=series, market_id=market_id)
        position = wallet["positions"][0]
        _check(not position["claimed"])
        for name, reserve in zip(("yes", "no"), _reserves(market)):
            _check(int(position[name]) * _UNIT + reserve <= int(market["collateralMicro"]),
                   "INCONSISTENT_POSITION")
        if action == "buy":
            _check(int(wallet["balanceMicro"]) >= limit, "INSUFFICIENT_BALANCE")
        else:
            _check(int(position[side.lower()]) >= shares, "INSUFFICIENT_SHARES")
        gas_balance = int(wallet["gasBalanceWei"])
        _check(gas_balance > 0, "GAS_REQUIRED")
        quote = self.quote(market_id, side, action, shares, series=series)
        _check(_reserves(quote) == _reserves(market), "QUOTE_CHANGED")
        amount = int(quote["amountMicro"])
        difference = limit - amount if action == "buy" else amount - limit
        _check(0 <= difference and difference * 100 <= amount * 5, "PRICE_LIMIT")
        intent = {**order, "from": wallet["from"], "expectedMicro": str(amount),
                  "limitMicro": str(limit), "expectedNonce": wallet["nonce"]}
        plan = _read(series, "prepare", body=intent)
        _check_blocks(pin, book, wallet, quote, plan)
        fresh = _quote(_obj(plan.get("quote")), series, order)
        _fields(fresh, {"block": plan["block"], "amountMicro": str(amount)})
        _check(_reserves(fresh) == _reserves(quote), "QUOTE_CHANGED")
        deadline = fresh["deadline"]
        _fields(plan, {"broadcast": False, "deadline": deadline, "simulationResult": str(amount)})
        gas = _uint(plan.get("gasUnits"), 2_000_000)
        price = _uint(plan.get("gasPriceWei"), 500_000_000_000)
        fee = _uint(plan.get("feeWei"))
        _check(gas > 0 and 0 < fee == gas * price and fee <= gas_balance, "INVALID_GAS")
        _check(fee_cap is None or fee <= fee_cap, "FEE_LIMIT")
        # Build the exact ABI locally. No extra transaction fields, including
        # arbitrary call targets and fee overrides, pass through from the server.
        args = (market_id, int(side == "YES"), shares, limit, deadline, int(wallet["nonce"]))
        calldata = _RELEASE["selectors"][action] + "".join(f"{arg:064x}" for arg in args)
        tx = {"chainId": _CHAIN, "from": wallet["from"], "to": pin["contract"],
              "value": "0x0", "data": calldata}
        _same(plan.get("transaction"), tx)
        block = plan["block"]
        return {
            "series": series, "intent": intent, "transaction": tx, "deadline": deadline,
            "block": {k: block[k] for k in ("height", "hash", "time")},
            "feeWei": str(fee), "reportedInputHash": _hash(plan.get("inputHash")),
            "signed": False, "broadcast": False, "requiresSignerReview": True, "rpcVerified": False,
        }


def _check_blocks(pin, *results):
    blocks = [_block(r, pin) for r in results]
    for a, b in zip(blocks, blocks[1:]):
        if a["height"] == b["height"]:
            _same(a, b)
        else:
            _check(int(a["height"]) < int(b["height"]) and a["time"] <= b["time"]
                   and a["hash"] != b["hash"], "INCONSISTENT_BLOCKS")


def _positive(value, upper):
    if type(value) is str:
        value = _uint(value, upper)
    _check(type(value) is int and 0 < value <= upper, "INVALID_LIMIT")
    return value


def _proof_prices(proof, median):
    _check(_hex(proof, 384))
    words = [int(proof[n:n + 64], 16) for n in range(2, 386, 64)]
    low, mid, high = sorted(words[:3])
    _check(0 < low and mid == median and high <= 10**20 and (high - low) * 100 <= low)
    # Canonical representation only. Recovering the signer requires an
    # Ethereum-aware tool outside this standard-library client.
    _check(words[3] and words[4] and words[5] in (27, 28))
    return words[:3]


# The check command never accepts a URL, user identity, wallet or output path.
_TRIAL_PATHS = {_ROOT, _ROOT + "series/"}
_TRIAL_PATHS.update(p["path"] + op for p in _DIRECTORY for op in ("markets/", "quote/"))


def _trial_error(error):
    # Even well-formed server error codes could contain identifiers. Only
    # report fixed local categories, never an exception string or headers.
    if not isinstance(error, OddsFlockError):
        return "CHECK_FAILED"
    if 300 <= error.status < 400:
        return "REDIRECT_REJECTED"
    if error.status:
        return "HTTP_ERROR"
    if error.code in ("USAGE", "NO_OPEN_MARKET", "NETWORK_UNAVAILABLE", "REDIRECT_REJECTED",
                      "STALE_BLOCK", "INCONSISTENT_BLOCKS", "QUOTE_EXPIRED", "QUOTE_CHANGED",
                      "INVALID_QUOTE"):
        return error.code
    return "UNVERIFIED_RESPONSE"


def _trial_market(series, book, quote):
    """Recheck both snapshots at completion, including cross-block consistency."""
    pin = _pin(series)
    _check_blocks(pin, book, quote)
    first, block = book["block"], quote["block"]
    _check(first["height"] == block["height"] or _hash(first["hash"]) != _hash(block["hash"]),
           "INCONSISTENT_BLOCKS")
    row = book["markets"][0]
    term = _term(series, row["marketId"])
    order = _order(series, row["marketId"], "YES", "buy", 1)
    _quote(quote, series, order)
    _check(_reserves(row) == _reserves(quote) and row["yesBps"] == quote["beforeYesBps"],
           "QUOTE_CHANGED")
    _check(term["closesAt"] > time.time() + 120, "QUOTE_EXPIRED")
    # Build the public subset locally. Never serialize a raw API object.
    return {
        **term, **order, "contract": pin["contract"], "series": series,
        "amountMicro": quote["amountMicro"], "beforeYesBps": quote["beforeYesBps"],
        "deadline": quote["deadline"], "blockHeight": block["height"],
        "blockHash": _hash(block["hash"]), "blockTime": block["time"],
    }


def _trial(args):
    started = time.monotonic_ns()
    stage, digest, market, error = "sdk", None, None, None
    try:
        with open(__file__, "rb") as source:
            digest = sha256(source.read()).hexdigest()
        stage = "input"
        _check(len(args) == 2 and args[0] == "check" and
               any(args[1] in p["assets"] for p in _DIRECTORY), "USAGE")
        asset = args[1]
        api = OddsFlock()
        stage = "discover"
        api.discover()
        stage = "upcoming"
        batch = api.upcoming(asset)
        _check(batch["markets"], "NO_OPEN_MARKET")
        targets = sorted(batch["markets"], key=lambda m: int(m["targetE8"]))
        selected = targets[(len(targets) - 1) // 2]
        series, market_id = selected["series"], selected["marketId"]
        stage = "markets"
        book = api.markets(series, market_id=market_id)
        row = book["markets"][0]
        _fields(row, {"status": "open", "asset": asset, "marketId": market_id,
                      "closesAt": batch["closesAt"], "targetE8": selected["targetE8"]})
        _check(row["closesAt"] > time.time() + 120, "QUOTE_EXPIRED")
        stage = "quote"
        quote = api.quote(market_id, "YES", "buy", 1, series=series)
        stage = "validate"
        market = _trial_market(series, book, quote)
        stage = "complete"
    except (Exception, KeyboardInterrupt) as exc:
        market = None
        error = "SDK_UNREADABLE" if stage == "sdk" else _trial_error(exc)

    elapsed = (time.monotonic_ns() - started) // 1_000_000
    quoted = market is not None
    under = quoted and elapsed < 300_000
    if quoted and not under:
        error = "TARGET_MISSED"
    return {
        "schema": "oddsflock.first-quote.v1", "sdkSha256": digest,
        "chainId": _CHAIN, "testnet": True, "stage": stage,
        "elapsedMs": elapsed, "firstQuoteMs": elapsed if quoted else None,
        "quoted": quoted, "under300s": under, "ok": quoted and under,
        "error": error, "market": market,
    }


def _main(args):
    report = _trial(args)
    print(json.dumps(report, separators=(",", ":"), allow_nan=False))
    return 0 if report["ok"] else 2 if report["quoted"] else 1


if __name__ == "__main__":
    import sys

    raise SystemExit(_main(sys.argv[1:]))
