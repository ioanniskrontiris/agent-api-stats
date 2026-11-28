# Agent APIs · live stats

Public dashboard for pay-per-call APIs that AI agents pay for in USDC over
x402 or MPP. Everything shown comes from public on-chain transfers to each
service's receiving addresses. No API keys, no secrets.

- `index.html`: overview of all services
- `service.html?id=<id>`: one page per service (same template for all)
- `data/payments.json`: every payment (append-only, deduplicated by tx)
- `data/summary.json`: the aggregates the pages render
- `data/state.json`: where each chain scan stopped

A GitHub Actions workflow runs `collect.mjs` every 6 hours (and on demand
from the Actions tab) and commits the data files. GitHub Pages serves the
repo root.

## Data sources

| Chain | How | Protocol |
| --- | --- | --- |
| Base | `eth_getLogs` USDC Transfer with `to` = payTo, 50,000-block chunks (publicnode) | x402 or MPP, indistinguishable on-chain |
| Tempo | `eth_getLogs` Transfer on USDC.e and OpenUSD (TIP-20), 99,000-block chunks | MPP |
| Solana | `getSignaturesForAddress` on the USDC token account, then `getTransaction` | x402 |

The payer is the token sender (`topics[1]` on EVM; on Solana, the owner whose
USDC balance fell), not the facilitator that submitted the transaction.

## Adding a service

Add one entry to `services.json`. No code change.

**Every service needs its own receiving addresses**: its own EVM address
for Base and Tempo, and its own Solana wallet with an existing USDC token
account. Payments carry no service tag on-chain, so a shared address would
make revenue per service impossible to separate.

Fields:

- `id`, `name`, `tagline`, `description`, `status` (`live` or anything else), `since` (launch date), `color`
- `payTo`: `base`, `tempo`, `solana` (owner), `solanaTokenAccount`
- `chainsSince`: date each chain was first offered (shown as notes)
- `startBlocks`: first block to scan per EVM chain; defaults to the chain default in `collect.mjs`. Set it near the launch date to keep the first run short.
- `routes`: `{ method, path, price }`. Amounts that match no price are logged as warnings.
- `testPayers`: operator wallets. Shown in the payers table, not counted.
- `ignoreTxs`: `{ txHashOrSignature: reason }` for transfers that are not sales (setup, top-ups)
- `howToPay`, `links` (`docs`, `openapi`, `mppscan`, `health`)

The collector re-applies `testPayers` and `ignoreTxs` on every run, so
editing them fixes past rows too.

## Run locally

```sh
node collect.mjs          # Node 20+, no install step
python3 -m http.server    # then open http://localhost:8000
```

RPC endpoints can be overridden with `BASE_RPC`, `TEMPO_RPC` and `SOLANA_RPC`.

## Known gaps

- Base history before 7 Sep 2026 is not loaded: the public RPC does not serve
  older logs. It can be backfilled once from a block explorer API.
- Per-route revenue inside one service cannot be read from the chain (two
  routes share a price). It needs aggregate counts from the service itself.
