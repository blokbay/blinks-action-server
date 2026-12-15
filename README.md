# Solana Actions (Blinks) server for split payments

A small reference server for **Solana Actions and Blinks** that takes a USDC or USDT payment and splits it between a merchant and a platform fee wallet in **one transaction signed by the buyer**. There is no custom program and no custody: the server only builds the transaction, the buyer's wallet signs and sends it, and the funds go straight to the two wallets.

It is the same transaction layout Blokbay uses in production for Solana payments, released under the MIT license so any developer can fork it.

## What the transaction contains

1. Compute budget (unit limit and price), so the network cost is predictable
2. Idempotent creation of the merchant's and the fee wallet's token accounts
3. `transferChecked` buyer to merchant, with a Solana Pay reference key as an extra read-only account
4. `transferChecked` buyer to fee wallet
5. A memo

The instructions succeed or fail together: either both parts arrive or none does.

## Routes

| Method | Path | What it does |
|---|---|---|
| GET | `/actions.json` | Maps `/pay` to the Action |
| GET | `/api/actions/pay` | Action metadata: quick amounts and a custom amount field |
| POST | `/api/actions/pay?amount=25&coin=USDC` | Body `{ "account": "<buyer wallet>" }`, returns the transaction to sign and a callback link |
| POST | `/api/actions/done?ref=<reference>` | Body `{ "account", "signature" }`, checks the transaction and returns a completed action |

Every response carries the headers the Actions spec asks for: open CORS, `X-Action-Version: 2.4` and `X-Blockchain-Ids` for Solana mainnet.

A payment is marked paid only when the **finalized** transaction has no error, contains the reference key, and moves the right amounts of the right mint to both token accounts. A signature already used for one payment is refused for any other.

## Run it

Node.js 23.6 or newer runs the TypeScript files directly. No dependencies.

```sh
MERCHANT_WALLET=<merchant wallet> FEE_WALLET=<fee wallet> FEE_BPS=100 \
PUBLIC_URL=https://pay.example.com SOLANA_RPC_URL=<your RPC URL> \
npm start
```

Wallets and clients that support Solana Actions open `solana-action:https://pay.example.com/api/actions/pay`, or the page `https://pay.example.com/pay` through `actions.json`.

Payments are kept in memory. For production, pass your own `Store` (database) to `createHandler` and use an RPC provider with a key.

## Tests

```sh
npm test
```

The tests use a fake RPC node: no network, no real funds.

## License

MIT
