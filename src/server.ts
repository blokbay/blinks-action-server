// Minimal Node.js server around the fetch-style handler. Configuration from environment variables:
//   PUBLIC_URL, MERCHANT_WALLET, FEE_WALLET, FEE_BPS (default 100), SOLANA_RPC_URL, PORT (default 8787),
//   TITLE, DESCRIPTION, ICON_URL, AMOUNTS (e.g. "10,25,100"), COINS (e.g. "USDC,USDT")
import { createServer } from 'node:http';
import { createHandler } from './actions.ts';

const env = process.env;
const handle = createHandler({
  publicUrl: env.PUBLIC_URL || 'http://localhost:8787',
  merchant: env.MERCHANT_WALLET || '',
  feeWallet: env.FEE_WALLET || '',
  feeBps: Number(env.FEE_BPS ?? 100),
  rpcUrl: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  title: env.TITLE || 'Pay with Solana',
  description: env.DESCRIPTION || 'Pay from your Solana wallet. The payment goes directly to the merchant.',
  icon: env.ICON_URL || 'https://blokbay.com/icon-512.png',
  amounts: (env.AMOUNTS || '10,25,100').split(',').map((s) => s.trim()).filter(Boolean),
  coins: (env.COINS || 'USDC,USDT').split(',').map((s) => s.trim()).filter(Boolean),
});

createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
  const r = await handle(new Request(new URL(req.url || '/', `http://${req.headers.host}`), { method: req.method, headers: req.headers as Record<string, string>, body }));
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(Number(env.PORT || 8787), () => console.log(`Solana Actions server on port ${env.PORT || 8787}`));
