# Hourly Solana Trading Bot Sprint

## Dev window · official grade-local (process driver), cross-checked by fallback simulation

**The bot gained $38.71 and beat equal-weight buy-and-hold by $908.05** on the kit's 136 scored hourly bars. The dev harness specifies no warmup. Both entries started with $10,000.

| Entry | Net PnL (USDC) | Filled trades | Rejected | Max drawdown | ≥8 trades | ≤25% drawdown |
|---|---:|---:|---:|---:|---|---|
| `main.ts` | +38.713011 | 16 | 0 | 0.4575505% | Pass | Pass |
| Kit buy-and-hold | −869.338396 | 7 | 0 | 10.9183089% | Fail | Pass |

Official `grade-local --driver process --worktree --json` runs (outside the build sandbox) finished valid for both entries and reproduced the fallback simulation exactly: bot net PnL 38713011 micro-USDC, 16 trades, max drawdown 0.004575505; buy-and-hold -869338396 micro-USDC, 7 trades, max drawdown 0.109183089. The bot traded six symbols and buy-and-hold traded seven. Both passed the distinct-symbol minimum of zero.

To reproduce from the repo root, run `python3 replay_dev.py /path/to/kit` with Node available. The script reads the kit's `dataset/bars/*.ndjson.gz` files and drives both actual entry points twice, comparing the raw reply lines byte for byte. Both comparisons passed.

The replay uses integer arithmetic, next-open fills, 10 bps fees, 5 bps slippage and each bar's pool depths for impact. Drawdown includes the starting equity, every hourly close and final liquidation. Automatic sales count toward PnL only, which explains the baseline's seven trades. The script assumes a complete dev series, one order per symbol per open and full exits. It checks these assumptions and does not implement the full contest grader.

## Strategy

- Hold cash by default. A trend vote requires positive momentum and a net advance of at least 25% of total absolute price movement over up to 18 hours. Four votes enable trend buys. Five stronger votes allow up to four positions and a 1% cash reserve.
- Rank leaders by volatility-adjusted momentum across 3, 6 and 12 hours. Enter on breakouts or shallow pullbacks that have turned up. Avoid holding both SOL and JITOSOL as strategy positions.
- Buy smaller rebounds after a drawdown of at least 4%, a sharp five-hour drop and RSI at or below 26 at the trough. Require a price reclaim or two stabilizing closes.
- Reduce size as volatility rises and cap each new position at 25%. Use loss limits, trailing stops, time exits, profit-taking and a four-bar cooldown. At 7% portfolio drawdown, liquidate and suspend strategy buys for the rest of the replay. Gaps and execution latency can carry losses past these thresholds.
- Count confirmed fills. Schedule $5 one-hour probes when behind, even during a brake. Retry rejected sales and start closing positions four bars before the expected end if still short of eight fills. Warmup only builds history. Normal entries resume if scored bars continue beyond 72.

## Variants and checks

| Trend filter | Simulated dev net PnL | Trades | Max drawdown |
|---|---:|---:|---:|
| Initial 6-hour momentum and positive 12-hour return | −$293.52 | 40 | 4.15% |
| Require a positive 24-hour return and stronger 12-hour momentum | −$366.10 | 32 | 3.97% |
| Also require proximity to the 24-hour high and tighten momentum | −$224.82 | 24 | 2.56% |
| Selected 18-hour directional efficiency filter | +$38.71 | 16 | 0.46% |

The selected filter discounts short rebounds in choppy markets while allowing a consistent advance to qualify early. Average invested capital was only about 3% on this falling dev sample. The same window informed parameter selection, so this result gives limited evidence about the future 72 hours.

Separate synthetic replays produced eight fills on a flat 72-hour tape, costing about $0.06. With one buy and two sells deliberately rejected, the bot still reached eight fills with warmups of 0, 1, 8, 26, 64 and 200 bars. A 48-hour flat replay also reached eight fills. Persistent rejections or an unexpectedly early cutoff can prevent the floor. The strategy beat buy-and-hold in a steady synthetic rally with distinct leaders but lagged it in noisy rising markets.
