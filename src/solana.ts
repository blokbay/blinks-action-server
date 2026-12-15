// Split payments on Solana without a custom program and without custody.
// One legacy transaction, signed only by the buyer:
//   1-2. ComputeBudget: unit limit and unit price (predictable network cost)
//   3-4. Idempotent creation of the merchant's and the fee wallet's token accounts (no-op when they exist)
//   5.   transferChecked buyer -> merchant (merchant amount), with the Solana Pay reference as an extra read-only account
//   6.   transferChecked buyer -> fee wallet (fee amount)
//   7.   memo
// Instructions of one Solana transaction succeed or fail together, so both parts arrive or none does.
// Everything (base58, ed25519 curve check, program derived addresses, serialization) uses only Web Crypto and BigInt.

export const PROGRAMS = {
  token: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  ata: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL',
  system: '11111111111111111111111111111111',
  memo: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  budget: 'ComputeBudget111111111111111111111111111111',
};
export const MINTS: Record<string, { mint: string; decimals: number }> = {
  USDC: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
  USDT: { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', decimals: 6 },
};
const CU_LIMIT = 80_000;
const CU_PRICE = 20_000; // micro-lamports per unit

// ---------- base58 ----------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58encode(bytes: Uint8Array): string {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n; for (const x of bytes) n = n * 256n + BigInt(x);
  let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  return '1'.repeat(zeros) + s;
}
export function b58decode(s: string): Uint8Array | null {
  if (typeof s !== 'string' || !s || s.length > 120) return null;
  let n = 0n; for (const ch of s) { const i = B58.indexOf(ch); if (i < 0) return null; n = n * 58n + BigInt(i); }
  const out: number[] = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; }
  let zeros = 0; while (zeros < s.length && s[zeros] === '1') zeros++;
  return Uint8Array.from([...new Array(zeros).fill(0), ...out]);
}

// ---------- ed25519 curve check (wallets are on the curve, program derived addresses are not) ----------
const FP = 2n ** 255n - 19n;
const md = (a: bigint) => ((a % FP) + FP) % FP;
const pw = (b: bigint, e: bigint) => { let r = 1n; b = md(b); while (e > 0n) { if (e & 1n) r = r * b % FP; b = b * b % FP; e >>= 1n; } return r; };
export function onCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  const d = md(-121665n * pw(121666n, FP - 2n));
  let y = 0n; for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  y = md(y & ((1n << 255n) - 1n));
  const y2 = y * y % FP; const u = md(y2 - 1n); const v = md(d * y2 + 1n);
  const x2 = u * pw(v, FP - 2n) % FP;
  return x2 === 0n || pw(x2, (FP - 1n) / 2n) === 1n;
}
export function isAddress(s: string, { wallet = false } = {}): boolean {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false;
  const b = b58decode(s); if (!b || b.length !== 32 || b58encode(b) !== s || b.every((x) => x === 0)) return false;
  return wallet ? onCurve(b) : true;
}
export const isSignature = (s: string) => { const b = typeof s === 'string' && s.length >= 64 && s.length <= 90 ? b58decode(s) : null; return !!b && b.length === 64; };
export const newReference = () => { let b: Uint8Array; do { b = crypto.getRandomValues(new Uint8Array(32)); } while (b[0] === 0); return b58encode(b); };

// ---------- program derived addresses and associated token accounts ----------
const cat = (...parts: Uint8Array[]) => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
const key = (s: string) => { const b = b58decode(s); if (!b || b.length !== 32) throw new Error(`bad key ${s}`); return b; };
export async function findPda(seeds: Uint8Array[], programId: string): Promise<string> {
  for (let bump = 255; bump >= 0; bump--) {
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', cat(...seeds, Uint8Array.of(bump), key(programId), new TextEncoder().encode('ProgramDerivedAddress'))));
    if (!onCurve(h)) return b58encode(h);
  }
  throw new Error('no pda');
}
export const ataOf = (owner: string, mint: string) => findPda([key(owner), key(PROGRAMS.token), key(mint)], PROGRAMS.ata);

// ---------- amounts ----------
// Price in token units split by basis points: the fee is rounded down, the merchant gets the rest.
export function splitAmounts(total: bigint, feeBps: number) {
  if (total <= 0n || !Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) throw new Error('bad amounts');
  const fee = total * BigInt(feeBps) / 10_000n;
  return { merchant: total - fee, fee, total };
}
export function toUnits(amount: string, decimals: number): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(String(amount).trim());
  if (!m || (m[2] || '').length > decimals) return null;
  const v = BigInt(m[1]) * 10n ** BigInt(decimals) + BigInt((m[2] || '').padEnd(decimals, '0'));
  return v > 0n ? v : null;
}
export const fromUnits = (v: bigint, decimals: number) => { const s = v.toString().padStart(decimals + 1, '0'); return `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, ''); };

// ---------- serialization ----------
type Meta = { k: string; w: boolean; s: boolean };
type Ix = { program: string; keys: { k: string; w?: boolean; s?: boolean }[]; data: Uint8Array };
const shortvec = (n: number) => { const o: number[] = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) o.push(b | 0x80); else { o.push(b); return Uint8Array.from(o); } } };
const u64 = (v: bigint) => { const o = new Uint8Array(8); let x = v; for (let i = 0; i < 8; i++) { o[i] = Number(x & 255n); x >>= 8n; } return o; };
const u32 = (v: number) => { const o = new Uint8Array(4); new DataView(o.buffer).setUint32(0, v, true); return o; };
export function compileTx(payer: string, ixs: Ix[], blockhash: string): Uint8Array {
  const meta = new Map<string, Meta>(); const add = (k: string, w: boolean, s: boolean) => { const m = meta.get(k) || { k, w: false, s: false }; m.w ||= w; m.s ||= s; meta.set(k, m); };
  add(payer, true, true);
  for (const ix of ixs) { for (const a of ix.keys) add(a.k, !!a.w, !!a.s); add(ix.program, false, false); }
  const rank = (m: Meta) => (m.k === payer ? -1 : m.s ? (m.w ? 0 : 1) : m.w ? 2 : 3);
  const keys = [...meta.values()].map((m, i) => [m, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([m]) => m);
  const idx = new Map(keys.map((m, i) => [m.k, i]));
  const header = Uint8Array.of(keys.filter((m) => m.s).length, keys.filter((m) => m.s && !m.w).length, keys.filter((m) => !m.s && !m.w).length);
  const ixBytes = ixs.map((ix) => cat(Uint8Array.of(idx.get(ix.program)!), shortvec(ix.keys.length), Uint8Array.from(ix.keys.map((a) => idx.get(a.k)!)), shortvec(ix.data.length), ix.data));
  const message = cat(header, shortvec(keys.length), ...keys.map((m) => key(m.k)), key(blockhash), shortvec(ixs.length), ...ixBytes);
  return cat(shortvec(header[0]), new Uint8Array(64 * header[0]), message); // empty signature slots: the wallet signs
}

export type SplitPayment = { payer: string; merchant: string; feeWallet: string; mint: string; decimals: number; merchantAmount: bigint; feeAmount: bigint; reference: string; memo: string };
export async function buildSplitTx(p: SplitPayment, blockhash: string): Promise<Uint8Array> {
  const [buyerAta, merchantAta, feeAta] = await Promise.all([ataOf(p.payer, p.mint), ataOf(p.merchant, p.mint), ataOf(p.feeWallet, p.mint)]);
  const create = (owner: string, ata: string): Ix => ({ program: PROGRAMS.ata, keys: [{ k: p.payer, w: true, s: true }, { k: ata, w: true }, { k: owner }, { k: p.mint }, { k: PROGRAMS.system }, { k: PROGRAMS.token }], data: Uint8Array.of(1) });
  const xfer = (dest: string, amount: bigint, extra: Ix['keys'] = []): Ix => ({ program: PROGRAMS.token, keys: [{ k: buyerAta, w: true }, { k: p.mint }, { k: dest, w: true }, { k: p.payer, s: true }, ...extra], data: cat(Uint8Array.of(12), u64(amount), Uint8Array.of(p.decimals)) });
  const ixs: Ix[] = [
    { program: PROGRAMS.budget, keys: [], data: cat(Uint8Array.of(2), u32(CU_LIMIT)) },
    { program: PROGRAMS.budget, keys: [], data: cat(Uint8Array.of(3), u64(BigInt(CU_PRICE))) },
    create(p.merchant, merchantAta),
    create(p.feeWallet, feeAta),
    xfer(merchantAta, p.merchantAmount, [{ k: p.reference }]),
    ...(p.feeAmount > 0n ? [xfer(feeAta, p.feeAmount)] : []),
    { program: PROGRAMS.memo, keys: [], data: new TextEncoder().encode(p.memo.slice(0, 64)) },
  ];
  return compileTx(p.payer, ixs, blockhash);
}

// ---------- verification of a parsed transaction (getTransaction, encoding jsonParsed) ----------
// ok only when: no error, the reference is among the accounts, and the transfers (also inner ones) of the right mint to the merchant's
// and the fee wallet's token accounts reach the expected amounts.
export type Expected = { merchant: string; feeWallet: string; mint: string; merchantAmount: bigint; feeAmount: bigint; reference: string };
export async function verifySplit(tx: any, e: Expected): Promise<{ ok: true; buyer: string } | { ok: false; reason: string }> {
  if (!tx) return { ok: false, reason: 'pending' };
  if (tx.meta?.err) return { ok: false, reason: 'failed' };
  const keys: string[] = (tx.transaction?.message?.accountKeys || []).map((k: any) => (typeof k === 'string' ? k : k.pubkey));
  if (!keys.includes(e.reference)) return { ok: false, reason: 'no_reference' };
  const [ma, fa] = await Promise.all([ataOf(e.merchant, e.mint), ataOf(e.feeWallet, e.mint)]);
  const got: Record<string, bigint> = { [ma]: 0n, [fa]: 0n };
  const ixs = [...(tx.transaction?.message?.instructions || []), ...(tx.meta?.innerInstructions || []).flatMap((x: any) => x.instructions || [])];
  for (const ix of ixs) {
    if (ix.programId !== PROGRAMS.token || !ix.parsed) continue;
    const { type, info = {} } = ix.parsed;
    if (type !== 'transferChecked' || info.mint !== e.mint || !(info.destination in got)) continue;
    const amt = String(info.tokenAmount?.amount ?? ''); if (!/^\d+$/.test(amt)) continue;
    got[info.destination] += BigInt(amt);
  }
  if (got[ma] < e.merchantAmount || got[fa] < e.feeAmount) return { ok: false, reason: got[ma] || got[fa] ? 'partial' : 'no_payment' };
  return { ok: true, buyer: keys[0] || '' };
}

// ---------- JSON-RPC ----------
export async function rpc(url: string, method: string, params: unknown[], fetcher: typeof fetch = fetch): Promise<any> {
  const r = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!r.ok) throw new Error(`rpc http ${r.status}`);
  const j: any = await r.json(); if (j.error) throw new Error('rpc error');
  return j.result;
}
