// Fake Solana RPC only, no real network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, memoryStore } from '../src/actions.ts';
import { b58encode, b58decode, isAddress, ataOf, splitAmounts, toUnits, fromUnits, MINTS, PROGRAMS } from '../src/solana.ts';

const BASE = 'https://pay.example.test';
const wallet = async () => { const k = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair; return b58encode(new Uint8Array(await crypto.subtle.exportKey('raw', k.publicKey))); };
const sig = () => b58encode(crypto.getRandomValues(new Uint8Array(64)));

async function setup() {
  const [merchant, feeWallet, buyer] = [await wallet(), await wallet(), await wallet()];
  const txs: Record<string, unknown> = {};
  const fakeFetch = (async (_u: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body));
    const r = (result: unknown) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    if (b.method === 'getLatestBlockhash') return r({ value: { blockhash: b58encode(new Uint8Array(32).fill(7)) } });
    if (b.method === 'getTransaction') return r(txs[b.params[0]] ?? null);
    return r(null);
  }) as typeof fetch;
  const handle = createHandler({ publicUrl: BASE, merchant, feeWallet, feeBps: 100, rpcUrl: 'https://rpc.test', title: 'Test shop', description: 'Pay', icon: `${BASE}/icon.png`, amounts: ['10'], coins: ['USDC', 'USDT'], fetch: fakeFetch }, memoryStore());
  const call = (path: string, init: RequestInit = {}) => handle(new Request(BASE + path, init));
  const post = (path: string, body: unknown) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { merchant, feeWallet, buyer, txs, call, post };
}
const parsed = async (buyer: string, owner: Record<string, string>, amounts: Record<string, bigint>, reference: string, mint = MINTS.USDC.mint) => ({
  slot: 1, meta: { err: null, innerInstructions: [] },
  transaction: { message: { accountKeys: [{ pubkey: buyer }, { pubkey: reference }], instructions: await Promise.all(Object.entries(amounts).map(async ([who, amt]) => ({ programId: PROGRAMS.token, parsed: { type: 'transferChecked', info: { mint, destination: await ataOf(owner[who], mint), tokenAmount: { amount: String(amt) } } } }))) } },
});

test('amounts and units', () => {
  assert.deepEqual(splitAmounts(25_000_000n, 100), { merchant: 24_750_000n, fee: 250_000n, total: 25_000_000n });
  assert.equal(toUnits('25.5', 6), 25_500_000n); assert.equal(toUnits('0', 6), null); assert.equal(toUnits('1.1234567', 6), null);
  assert.equal(fromUnits(25_500_000n, 6), '25.5');
  assert.ok(!isAddress(b58encode(new Uint8Array(32))));
});

test('actions.json, GET metadata and spec headers', async () => {
  const x = await setup();
  const a = await x.call('/actions.json'); assert.equal(a.headers.get('access-control-allow-origin'), '*');
  assert.equal(a.headers.get('x-action-version'), '2.4'); assert.equal(a.headers.get('x-blockchain-ids'), 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
  const g: any = await (await x.call('/api/actions/pay')).json();
  assert.equal(g.type, 'action'); assert.equal(g.links.actions.length, 4);
  assert.equal(g.links.actions[1].parameters[0].name, 'amount'); assert.match(g.links.actions[1].href, /amount=\{amount\}/);
  assert.equal((await x.call('/api/actions/pay', { method: 'OPTIONS' })).status, 204);
});

test('POST builds the buyer-signed split transaction; callback marks paid only with both transfers; signature never reused', async () => {
  const x = await setup();
  const r: any = await (await x.post('/api/actions/pay?amount=25&coin=USDC', { account: x.buyer })).json();
  assert.equal(r.type, 'transaction'); assert.equal(r.message, '25 USDC');
  const raw = Uint8Array.from(Buffer.from(r.transaction, 'base64'));
  assert.equal(raw[0], 1, 'one signature slot: the buyer');
  const ref = new URL(r.links.next.href).searchParams.get('ref')!; assert.ok(isAddress(ref));
  assert.ok(b58decode(ref));
  const owners = { m: x.merchant, f: x.feeWallet };
  const partial = sig(); x.txs[partial] = await parsed(x.buyer, owners, { m: 24_750_000n }, ref);
  assert.equal((await x.post(`/api/actions/done?ref=${ref}`, { account: x.buyer, signature: partial })).status, 400);
  const pending: any = await (await x.post(`/api/actions/done?ref=${ref}`, { account: x.buyer, signature: sig() })).json();
  assert.equal(pending.title, 'Payment sent');
  const good = sig(); x.txs[good] = await parsed(x.buyer, owners, { m: 24_750_000n, f: 250_000n }, ref);
  const done: any = await (await x.post(`/api/actions/done?ref=${ref}`, { account: x.buyer, signature: good })).json();
  assert.equal(done.type, 'completed'); assert.equal(done.title, 'Paid');
  const r2: any = await (await x.post('/api/actions/pay?amount=25&coin=USDC', { account: x.buyer })).json();
  const ref2 = new URL(r2.links.next.href).searchParams.get('ref')!;
  assert.equal((await x.post(`/api/actions/done?ref=${ref2}`, { account: x.buyer, signature: good })).status, 409);
});

test('errors: bad wallet, bad amount, coin not offered', async () => {
  const x = await setup();
  assert.equal((await x.post('/api/actions/pay?amount=25&coin=USDC', { account: 'x' })).status, 400);
  assert.equal((await x.post('/api/actions/pay?amount=-1&coin=USDC', { account: x.buyer })).status, 400);
  assert.equal((await x.post('/api/actions/pay?amount=1&coin=DOGE', { account: x.buyer })).status, 400);
});
