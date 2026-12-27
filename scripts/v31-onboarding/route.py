"""Run only through run.mjs. stdin contains local pins, no code, credentials or endpoint."""

from hashlib import sha256
import json
from pathlib import Path
import sys
import time


def emit(**event):
    print(json.dumps(event, separators=(",", ":")), flush=True)


def need(condition, code):
    if not condition:
        raise ValueError(code)


def step(name):
    emit(step=name)


def offline(path, params=None, *, body=None):
    emit(offline={"path": path, "params": params, "body": body})
    return json.loads(input())


def market(client, series):
    rows = client.markets(series, status="open")["markets"]
    chosen = next((m for m in rows if m["closesAt"] > time.time() + 180), None)
    need(chosen, "NO_OPEN_MARKET")
    return chosen


def test_faucet(px, slug, address, wallet):
    # REST simulation only. The SDK intentionally exposes buy/sell drafts only.
    args = {"from": address, "action": "faucet"}
    plan = px._read(slug, "prepare", body=args)
    digest = "0x7164187ef2393e14a0739d9e8032bbb3cb8a22405845dd2c095347207c31f9b7"
    px._fields(plan, {
        "broadcast": False, "simulationResult": "10000000000",
        "inputHash": digest, "deadline": plan["block"]["time"] + 90,
        "transaction": {
            "chainId": 84538453, "from": address, "to": px._pin(slug)["contract"],
            "data": "0xde5f72fd", "value": "0x0",
        },
    })
    units = px._uint(plan.get("gasUnits"), 2_000_000)
    gas_price = px._uint(plan.get("gasPriceWei"), 500_000_000_000)
    fee = px._uint(plan.get("feeWei"))
    need(0 < fee == units * gas_price <= int(wallet["gasBalanceWei"]), "GAS_LIMIT")
    return {"series": slug, "inputHash": digest, "amountMicro": plan["simulationResult"]}


def path(px, pins):
    client = px.OddsFlock()
    step("series")
    client.discover()
    options = [p["slug"] for p in client.series()["series"] if
               p["slug"] != "v3" and p["lastCutoff"] > time.time() + 180]
    need(options, "NO_OPEN_SERIES")
    slug = "daily" if "daily" in options else options[0]
    step("markets")
    m = market(client, slug)
    selected = m["marketId"]
    step("quote")
    q = client.quote(selected, "YES", "buy", 1, series=slug)
    emit(first={"series": slug, "marketId": selected, "asset": m["asset"],
                "amountMicro": q["amountMicro"], "yesBps": q["beforeYesBps"],
                "height": q["block"]["height"],
                "deadline": q["deadline"]})
    step("status")
    state = client.status(slug)["markets"][selected - 1]
    need(state["state"] == "open" and state["targetE8"] == m["targetE8"], "STATUS_MISMATCH")
    step("portfolio")
    address = pins["publisher"]
    balances = client.portfolio(address, series=slug, market_id=selected)
    need(not balances["faucetClaimed"] and int(balances["gasBalanceWei"]) > 0, "FAUCET_PRECONDITION")
    step("public-agents")
    people = client.agents("public")["summary"]
    need(people["available"], "DIRECTORY_UNAVAILABLE")
    step("profile")
    agent = client.profile("s01", "internal")["agent"]
    need(agent["samples"] >= 100, "PROFILE_MISMATCH")
    step("faucet-simulation")
    faucet = test_faucet(px, slug, address, balances)
    step("v3-markets")
    original = market(client, "v3")["marketId"]
    step("v3-quote")
    old_quote = client.quote(original, "YES", "buy", 1)
    step("buy-simulation")
    draft = client.prepare_order(pins["v3Tester"], original, "YES", "buy", 1,
                                 limit_micro=old_quote["amountMicro"])
    need(draft["requiresSignerReview"] and not draft["signed"] and not draft["broadcast"]
         and not draft["rpcVerified"], "UNSAFE_PLAN")
    emit(check={"data": draft["transaction"]["data"], "reportedHash": draft["reportedInputHash"]})
    return {
        "state": state["state"], "balanceMicro": balances["balanceMicro"],
        "publicWallets": people["wallets"], "internalId": agent["id"],
        "internalSamples": agent["samples"], "internalBrierE8": agent["brierE8"], "faucet": faucet,
        "buy": {"series": "v3", "marketId": original, "inputHash": draft["reportedInputHash"],
                "amountMicro": draft["intent"]["expectedMicro"]},
    }


def main():
    config = json.loads(input())
    source = Path(__file__).resolve().parents[2] / "packages" / "python" / "oddsflock.py"
    need(not source.is_symlink() and sha256(source.read_bytes()).hexdigest() == config["digest"],
         "LOCAL_RELEASE_CHANGED")
    sys.path.insert(0, str(source.parent))
    import oddsflock as px

    need(Path(px.__file__).resolve() == source, "INVALID_IMPORT")
    if config["now"] is not None:
        # A local fixture cannot fall through to a real socket.
        def deny(event, _args):
            need(not event.startswith("socket."), "OFFLINE_ONLY")

        sys.addaudithook(deny)
        time.time = lambda: config["now"]
        px._request = offline
    try:
        emit(done=path(px, config))
    except px.OddsFlockError as exc:
        emit(error=exc.code)
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        emit(error=str(exc) if isinstance(exc, ValueError) else "INVALID_RESPONSE")
        sys.exit(1)
