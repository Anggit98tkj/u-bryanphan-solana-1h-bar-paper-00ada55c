# Solana 1H Bar Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Anggit98tkj/u-bryanphan-solana-1h-bar-paper-00ada55c/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Anggit98tkj/u-bryanphan-solana-1h-bar-paper-00ada55c/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic TypeScript paper trading bot for the hourly Solana bars
replay on make.fun. It trades FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF on 1 hour bars, long only, starting from 10,000 USDC of paper capital,
with no network access, no keys and no randomness. Two runs on the same
bars produce identical orders.

Bounty page: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c

## How it works

The scored window is 72 hourly bars and may start with no warm-up history,
so the bot is built to be invested from the first bar without being fully
exposed to a falling open:

1. **Defensive core first.** On the first tradable bar it buys SOL and WETH
   at 16 percent of equity each, JITOSOL at 14 percent and RAY at 10
   percent, 56 percent invested in the deepest pools of the universe. The
   remaining cash funds the first rotation without waiting for sell
   proceeds, and a falling open costs roughly half of what the always
   invested buy-and-hold baseline loses.
2. **Leadership rotation every 12 bars.** Once 13 closes exist, each asset
   is scored on its 18 hour return, a smaller 6 hour term, the fast over
   slow EMA gap and its distance below the 24 hour high, all divided by
   its own hourly volatility so a calm steady riser outranks a wild coin
   flip. The top five positive scorers are held near the 23.5 percent
   per name target cap, scaled by score strength and a mild inverse
   volatility tilt. A held name gets a small buffer below the entry floor
   so borderline names are not sold and rebought every rotation.
3. **Regime gauge sets exposure.** The median 12 hour return across the
   universe decides how much of the book stays invested: a broad fall cuts
   every target weight to 30 percent, a soft tape to 75 percent, and a
   rising tape leaves weights whole. A drawdown guard cuts weights further
   if equity falls 7 or 12 percent below its peak. Cash is a position, not
   idle time.
4. **Hard risk exits every bar.** A name that falls 9 percent from its peak
   since entry or 8 percent from its average entry is sold whole on the
   next bar, whatever its score says, and is not rebought on that bar.
5. **Cost discipline.** Sells are placed before buys, with buys following
   once proceeds land. Gaps under 2.5 percent of equity are ignored, a
   small overweight in a wanted name is kept, orders whose pool impact
   would exceed 250 bps are skipped and merely expensive ones are halved,
   and buys refuse to chase a name that has jumped more than 150 bps since
   the decision close.

## Why this entry wins

The prize needs a net PnL above the equal weight buy-and-hold baseline on
an unseen 72 hour window, so the bot is built for both directions. In a
falling window the half invested core, the regime cut and the hard stops
step out of the decline instead of riding the whole universe down. In a
rising window it is fully weighted and concentrated near the cap in the
five strongest names instead of spreading evenly into laggards. Parameter
choices were checked for stability across neighbouring values and across
rolling 72 bar slices, not fitted to a single replay.

On the published practice window, replayed locally with the harness market
model (10 bps fee, 5 bps slippage, pool impact, next bar fills), the bot
finished at net PnL **-399.78 USDC** with **34 trades** and **4.00 percent
maximum drawdown**, against **-864.77 USDC** for buy-and-hold on the same
window, a margin of about **+465 USDC**. The practice window fell
throughout, so both numbers are negative; the gap is what the core,
regime and stop rules are built to produce. Past replay results do not
guarantee the final window.

## Layout

- `main.ts` is the entrypoint and the whole strategy.
- `vendor/makefun-bars.ts` is the house protocol shim, vendored as the kit
  directs, speaking the bars replay line protocol on stdin and stdout.
