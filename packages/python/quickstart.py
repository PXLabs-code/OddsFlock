"""Anonymous, read-only OddsFlock example. Run with Python 3.10+ in this directory."""

import json
import sys
import time

from oddsflock import OddsFlock, OddsFlockError


def main():
    client = OddsFlock()
    info = client.discover()
    registry = client.series()
    board = client.agents("public")
    result = {
        "version": info["version"],
        "chainId": info["chainId"],
        "testnet": info["testnet"],
        "series": [s["slug"] for s in registry["series"]],
        "publishedMarkets": registry["marketCount"],
        "publicDirectoryAvailable": board["summary"]["available"],
        "publicWallets": board["summary"]["wallets"] if board["summary"]["available"] else None,
        "example": None,
    }
    # Select one open market and quote a single test share. Never prepare a trade.
    now = time.time()
    for pin in sorted(registry["series"], key=lambda s: s["lastCutoff"], reverse=True):
        if pin["lastCutoff"] < now + 120:
            continue
        slug = pin["slug"]
        rows = client.markets(series=slug, status="open")["markets"]
        market = next((m for m in rows if m["closesAt"] > now + 120), None)
        if market:
            quote = client.quote(market["marketId"], "YES", "buy", 1, series=slug)
            result["example"] = {
                "series": slug,
                "marketId": market["marketId"],
                "question": market["question"],
                "yesBps": quote["beforeYesBps"],
                "oneYesShareCostMicroPxUSDC": quote["amountMicro"],
                "quoteDeadline": quote["deadline"],
            }
            break
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except OddsFlockError as error:
        print(json.dumps({"code": error.code, "http": error.status,
                          "retryAfterSeconds": error.retry_after}), file=sys.stderr)
        sys.exit(1)
