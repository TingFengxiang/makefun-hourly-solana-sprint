"""Local fallback for this complete, gap-free dev dataset. Run with python3 replay_dev.py KIT."""
import gzip
import json
from math import prod
from pathlib import Path
import subprocess
import sys


def replay(bot, symbols, rows):
    scale = {s["symbol"]: 10 ** (s["qty_scale"] + s["price_scale"] - 6) for s in symbols}
    start = cash = peak = 10_000_000_000
    trades = rejects = drawdown = 0
    positions, marks = {}, {}
    hello = dict(
        type="hello", protocol="agent-fun/bars-replay/v1", symbols=symbols, seed="1",
        bar_interval="1h", first_close_ms=rows[0][0]["t"], latency_bars=1,
        capital=dict(quote="USDC", quote_scale=6, quote_units=str(start)),
        caps=dict(max_open_positions=10, max_orders_per_bar=16, max_weight_bps=2500,
                  shorts=False, leverage=False),
        fees=dict(fee_bps=10, slippage_bps=5, min_notional_quote_units="1000000"),
    )

    def account():
        nonlocal peak, drawdown
        equity = cash + sum(q * marks[s] // scale[s] for s, (q, _) in positions.items())
        peak = max(peak, equity)
        drawdown = max(drawdown, (peak - equity) * 10**9 // peak)
        return dict(cash_quote_units=str(cash), equity_quote_units=str(equity),
                    positions=[dict(symbol=s, qty=str(q), cost_quote_units=str(cost))
                               for s, (q, cost) in sorted(positions.items())])

    def settle(order, bar, flatten=False):
        nonlocal cash, trades, rejects
        s, side = order["symbol"], order["side"]
        ref = int(bar["c" if flatten else "o"])
        depths = list(map(int, bar["c_depth" if flatten else "o_depth"]))
        # One order per symbol per open. Impact multiplier = (D + amount * H) / D.
        D = prod(depths)
        H = sum(D // depth for depth in depths)
        limit = order.get("max_slippage_bps", 10000)
        if side == "buy":
            amount = int(order["notional_quote_units"])
            spend = amount * 9990 // 10000
            price = ref * 10005 * (D + spend * H) // (10000 * D)
            qty = spend * scale[s] // price
            fee = amount - spend
            ok = price * 10000 <= marks[s] * (10000 + limit)
            if ok:
                assert qty > 0 and s not in positions
                positions[s] = qty, amount
                cash -= amount
        else:
            qty = int(order["qty"])
            assert qty == positions[s][0]
            value = qty * ref // scale[s]
            price = max(1, ref * 9995 * D // (10000 * (D + value * H)))
            amount = qty * price // scale[s]
            fee = amount - amount * 9990 // 10000
            ok = price * 10000 >= marks[s] * (10000 - limit)
            if ok:
                del positions[s]
                cash += amount - fee
        trades += int(ok and not flatten)
        rejects += int(not ok)
        return dict(client_id=order.get("client_id", "_flatten"), symbol=s, side=side,
                    status="filled" if ok else "rejected", reason=None if ok else "max_slippage",
                    decided_bar=bar["t"] - 3600000, fill_bar=bar["t"],
                    price=str(price if ok else 0), qty=str(qty if ok else 0),
                    notional_quote_units=str(amount if ok else 0), fee_quote_units=str(fee if ok else 0))

    log, orders, seen = [], [], set()
    with subprocess.Popen(["node", str(bot)], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as p:
        def send(msg):
            p.stdin.write(json.dumps(msg).encode() + b"\n")
            p.stdin.flush()

        try:
            send(hello)
            for i, bars in enumerate(rows):
                by_symbol = {b["symbol"]: b for b in bars}
                fills = [settle(o, by_symbol[o["symbol"]]) for o in orders]
                marks = {s: int(b["c"]) for s, b in by_symbol.items()}
                a = account()
                send(dict(type="batch", seq=i, t=bars[0]["t"], bars=bars, account=a, fills=fills))
                log.append(p.stdout.readline())
                reply = json.loads(log[-1])
                orders = reply["orders"]
                # Fail loudly if either bot stops fitting this limited replay model.
                assert reply["seq"] == i and len(orders) <= 16
                assert len({o["symbol"] for o in orders}) == len(orders)
                buys = [o for o in orders if o["side"] == "buy"]
                assert len(positions) + len(buys) <= 10
                assert sum(int(o["notional_quote_units"]) for o in buys) <= cash
                for o in orders:
                    assert o["client_id"] not in seen and o["symbol"] in marks
                    seen.add(o["client_id"])
                for o in buys:
                    assert o["symbol"] not in positions
                    assert 1000000 <= int(o["notional_quote_units"]) <= int(a["equity_quote_units"]) // 4
            rejects += len(orders)  # after_end
            for s in sorted(positions):
                settle(dict(side="sell", symbol=s, qty=str(positions[s][0])), by_symbol[s], True)
            send(dict(type="done", seq=len(rows), reason="end_of_data", account=account()))
            assert p.wait(timeout=10) == 0
        finally:
            if p.poll() is None:
                p.kill()
    return dict(net_pnl_quote_units=cash - start, trades=trades, rejected=rejects,
                max_drawdown=drawdown / 10**9, trades_ok=trades >= 8,
                drawdown_ok=drawdown <= 250000000), log


def main(kit):
    dataset = kit / "dataset"
    specs = json.loads((dataset / "manifest.json").read_text())["symbols"]
    symbols, series = [], []
    for spec in specs:
        symbols.append({k: spec[k] for k in ("symbol", "mint", "price_scale", "qty_scale")})
        with gzip.open(dataset / spec["file"]) as f:
            series.append([dict(symbol=spec["symbol"], **{k: b[k] for k in
                           ("t", "o", "h", "l", "c", "v", "o_depth", "c_depth")})
                           for b in map(json.loads, f)])
    rows = list(zip(*series))
    assert len(rows) == 136 and all(len(x) == 136 for x in series)
    assert all(b["t"] == rows[0][0]["t"] + i * 3600000 for i, row in enumerate(rows) for b in row)
    for bot in (Path(__file__).with_name("main.ts"), kit / "baselines/buy-and-hold/main.ts"):
        result, log = replay(bot, symbols, rows)
        assert (result, log) == replay(bot, symbols, rows)
        print(bot.parent.name, json.dumps(result), "identical replies")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
