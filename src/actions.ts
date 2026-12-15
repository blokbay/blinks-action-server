// Solana Actions (spec 2.4) for split payments: fetch-style handler (Request -> Response) usable in Node.js, Deno, Bun or a
// Cloudflare Worker. Routes:
//   GET  /actions.json
//   GET  /api/actions/pay                    Action with fixed amounts and a custom amount field
//   POST /api/actions/pay?amount=25&coin=USDC { account }  -> split transaction to sign, links.next = callback
//   POST /api/actions/done?ref=<reference>   { account, signature }  -> checks the transaction, CompletedAction
// Payments are kept in a Store (in memory by default): replace it with your database in production.
import { MINTS, isAddress, isSignature, newReference, splitAmounts, toUnits, fromUnits, buildSplitTx, verifySplit, rpc } from './solana.ts';

export const ACTION_VERSION = '2.4';
export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const actionHeaders = (): Record<string, string> => ({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'Access-Control-Expose-Headers': 'X-Action-Version, X-Blockchain-Ids',
  'Content-Type': 'application/json',
  'X-Action-Version': ACTION_VERSION,
  'X-Blockchain-Ids': SOLANA_MAINNET,
});

export type Config = {
  publicUrl: string;          // e.g. https://pay.example.com (absolute, used in hrefs)
  merchant: string;           // merchant wallet (owner of the token account that receives the price)
  feeWallet: string;          // platform wallet that receives the fee
  feeBps: number;             // fee in basis points (100 = 1%)
  rpcUrl: string;             // Solana RPC endpoint
  title: string; description: string; icon: string; // absolute https URL of a PNG, SVG or WebP
  amounts?: string[];         // quick buttons, in coin units
  coins?: string[];           // subset of USDC, USDT
  fetch?: typeof fetch;
};
export type Payment = { reference: string; coin: string; merchantAmount: bigint; feeAmount: bigint; status: 'pending' | 'paid'; signature?: string; buyer?: string };
export interface Store { get(ref: string): Promise<Payment | undefined>; put(p: Payment): Promise<void>; usedSignature(sig: string): Promise<boolean> }
export function memoryStore(): Store {
  const m = new Map<string, Payment>();
  return {
    get: async (ref) => m.get(ref),
    put: async (p) => { m.set(p.reference, p); },
    usedSignature: async (sig) => [...m.values()].some((p) => p.signature === sig),
  };
}

export function createHandler(cfg: Config, store: Store = memoryStore()) {
  if (!isAddress(cfg.merchant, { wallet: true }) || !isAddress(cfg.feeWallet, { wallet: true })) throw new Error('merchant and feeWallet must be Solana wallet addresses');
  const coins = (cfg.coins || ['USDC']).filter((c) => c in MINTS);
  const f = cfg.fetch || fetch;
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: actionHeaders() });
  const err = (message: string, status = 400) => json({ message }, status);
  const api = (p: string) => new URL(p, cfg.publicUrl).href;

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: actionHeaders() });
    if (url.pathname === '/actions.json') return json({ rules: [{ pathPattern: '/pay', apiPath: '/api/actions/pay' }, { pathPattern: '/api/actions/**', apiPath: '/api/actions/**' }] });

    if (url.pathname === '/api/actions/pay' && req.method === 'GET') {
      const actions = coins.flatMap((c) => [
        ...(cfg.amounts || []).map((a) => ({ type: 'transaction', label: `${a} ${c}`, href: api(`/api/actions/pay?amount=${encodeURIComponent(a)}&coin=${c}`) })),
        { type: 'transaction', label: `Pay in ${c}`, href: api(`/api/actions/pay?amount={amount}&coin=${c}`), parameters: [{ type: 'number', name: 'amount', label: `Amount in ${c}`, required: true, min: 0.01 }] },
      ]);
      return json({ type: 'action', icon: cfg.icon, title: cfg.title, description: cfg.description, label: 'Pay', links: { actions } });
    }

    if (url.pathname === '/api/actions/pay' && req.method === 'POST') {
      const coin = url.searchParams.get('coin') || coins[0];
      const token = MINTS[coin]; if (!token || !coins.includes(coin)) return err('Coin not available');
      const total = toUnits(url.searchParams.get('amount') || '', token.decimals); if (!total) return err('Amount not valid');
      let body: any; try { body = await req.json(); } catch { return err('Body must be JSON with "account"'); }
      const account = String(body?.account || ''); if (!isAddress(account, { wallet: true })) return err('Wallet address not valid');
      const { merchant, fee } = splitAmounts(total, cfg.feeBps);
      const reference = newReference();
      let blockhash: string;
      try { blockhash = (await rpc(cfg.rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }], f))?.value?.blockhash; } catch { return err('Network not available, try again', 503); }
      const tx = await buildSplitTx({ payer: account, merchant: cfg.merchant, feeWallet: cfg.feeWallet, mint: token.mint, decimals: token.decimals, merchantAmount: merchant, feeAmount: fee, reference, memo: `blink:${reference.slice(0, 8)}` }, blockhash);
      await store.put({ reference, coin, merchantAmount: merchant, feeAmount: fee, status: 'pending' });
      return json({ type: 'transaction', transaction: Buffer.from(tx).toString('base64'), message: `${fromUnits(total, token.decimals)} ${coin}`, links: { next: { type: 'post', href: api(`/api/actions/done?ref=${reference}`) } } });
    }

    if (url.pathname === '/api/actions/done' && req.method === 'POST') {
      const p = await store.get(url.searchParams.get('ref') || ''); if (!p) return err('Payment not found', 404);
      let body: any; try { body = await req.json(); } catch { body = {}; }
      const sig = String(body?.signature || '');
      const done = (title: string, description: string) => json({ type: 'completed', icon: cfg.icon, title, description, label: title });
      if (p.status === 'paid') return done('Paid', 'This payment is complete.');
      if (!isSignature(sig)) return done('Payment sent', 'It shows as paid once it is final on Solana.');
      if (await store.usedSignature(sig)) return err('Transaction already used', 409);
      // "finalized" is the safe commitment for marking an order paid; until then the payment stays pending (poll again later).
      let tx: any; try { tx = await rpc(cfg.rpcUrl, 'getTransaction', [sig, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 }], f); } catch { tx = null; }
      const v = await verifySplit(tx, { merchant: cfg.merchant, feeWallet: cfg.feeWallet, mint: MINTS[p.coin].mint, merchantAmount: p.merchantAmount, feeAmount: p.feeAmount, reference: p.reference });
      if (!v.ok) return v.reason === 'pending' ? done('Payment sent', 'It shows as paid once it is final on Solana.') : err(`Payment not valid (${v.reason})`);
      await store.put({ ...p, status: 'paid', signature: sig, buyer: v.buyer });
      return done('Paid', 'This payment is complete.');
    }
    return err('Not found', 404);
  };
}
