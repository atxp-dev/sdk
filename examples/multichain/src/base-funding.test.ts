import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InsufficientFundsError } from '@atxp/client';
import { BigNumber } from 'bignumber.js';
import { previewBaseFunding } from './base-funding.js';

const error = new InsufficientFundsError('USDC', new BigNumber(20), new BigNumber(3), 'base');
const rpc = 'https://rpc.example.org';
const usdc = { chainId: 'evm:8453', address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 };
const from = { chainId: 'evm:8453', address: '0x' + '0'.repeat(40), decimals: 18 };
const input = { chainId: 'evm:42161', address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 };
const swapChoice = 'base-eth:10000000000000000';
const bridgeChoice = 'arbitrum-usdc:25000000';
const swap = {
  network: 'base', from, to: usdc, amount: '10000000000000000', slippageBps: 50,
  expiresAt: Date.now() + 60000,
  routes: [{ provider: 'oneinch', amountOut: '15123456', minOut: '15000000', feeBps: 0 }]
};
const bridge = {
  request: { inputToken: input, outputToken: usdc, amount: '25000000', slippageBps: 50 },
  routes: [{ provider: 'relay', outAmount: '24800000', minOutAmount: '24676000', expiresAt: Date.now() + 60000 }]
};

function fixture(body: unknown, chain = '0x2105') {
  const calls: { url: string; options?: RequestInit }[] = [];
  const request: typeof fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return Response.json(url === rpc ? { jsonrpc: '2.0', id: 1, result: chain } : body);
  };
  return { request, calls };
}

test('no opt-in, no verified shortfall or wrong network makes no request', async () => {
  const { request, calls } = fixture(swap);
  for (const choice of [undefined, '', 'base-eth:0', 'base-eth:1e2', 'invalid:10', 'base-eth:' + '9'.repeat(78)]) {
    assert.equal(await previewBaseFunding(error, rpc, choice, request), undefined);
  }
  for (const e of [new Error(), { ...error, network: 'polygon' }, { ...error, currency: 'ETH' },
    { ...error, available: undefined }, { ...error, available: error.required }, { ...error, available: new BigNumber(-1) }]) {
    assert.equal(await previewBaseFunding(e, rpc, swapChoice, request), undefined);
  }
  assert.equal(calls.length, 0);
});

test('wrong RPC network stops before contacting a provider', async () => {
  const { request, calls } = fixture(swap, '0x14a34');
  assert.equal(await previewBaseFunding(error, rpc, swapChoice, request), undefined);
  assert.deepEqual(calls.map(c => c.url), [rpc]);
});

test('an unrelated or malformed RPC response never triggers a quote', async () => {
  const valid = { jsonrpc: '2.0', id: 1, result: '0x2105' };
  for (const body of [{ ...valid, id: 2 }, { ...valid, jsonrpc: '1.0' }, { ...valid, error: null }]) {
    const calls: string[] = [];
    const preview = await previewBaseFunding(error, rpc, swapChoice, async url => {
      calls.push(String(url));
      return Response.json(body);
    });
    assert.equal(preview, undefined);
    assert.deepEqual(calls, [rpc]);
  }
});

test('swap uses only the explicit input, with no payment or wallet data', async () => {
  const { request, calls } = fixture(swap);
  const preview = await previewBaseFunding(error, rpc, swapChoice, request);
  assert.equal(preview?.estimatedUSDC, '15.123456');
  assert.equal(preview?.appFeeBps, 0);
  assert.equal(preview?.minimumCoversShortfall, false);
  assert.equal(preview?.review, undefined);
  assert.deepEqual(calls.map(c => c.url), [rpc, 'https://www.bitpont.com/api/evm-swap/quote']);
  assert.deepEqual(JSON.parse(String(calls[1].options?.body)), {
    network: 'base', from: '0x' + 'e'.repeat(40), to: usdc.address, amount: swap.amount, slippageBps: 50
  });
  assert.equal(calls[1].options?.redirect, 'error');
});

test('bridge preserves unknown fee and never returns transaction data', async () => {
  const { request, calls } = fixture(bridge);
  const preview = await previewBaseFunding(error, rpc, bridgeChoice, request);
  assert.equal(preview?.quotedMinimumUSDC, '24.676');
  assert.equal(preview?.readiness, 'unconfirmed');
  assert.equal(preview?.appFeeBps, null);
  assert.equal(preview?.minimumCoversShortfall, true);
  assert.equal(preview?.review, 'https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/#bridgeTicket');
  assert.equal(calls[1].url, 'https://www.bitpont.com/api/bridge/quote');
  assert.deepEqual(Object.keys(JSON.parse(String(calls[1].options?.body))).sort(),
    ['amount', 'inputToken', 'outputToken', 'slippageBps']);
});

test('estimate-only and unavailable routes cannot supply a funding link or hide a usable route', async () => {
  const first = bridge.routes[0];
  const usable = { ...first, provider: 'available', executable: true, estimateOnly: false };
  for (const flags of [{ estimateOnly: true }, { executable: false }, { executable: 'true' }, { estimateOnly: 0 }]) {
    const skipped = { ...first, ...flags };
    const unavailable = fixture({ ...bridge, routes: [skipped] });
    assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, unavailable.request), undefined);
    const fallback = fixture({ ...bridge, routes: [skipped, usable] });
    const preview = await previewBaseFunding(error, rpc, bridgeChoice, fallback.request);
    assert.equal(preview?.provider, usable.provider);
    assert.equal(preview?.review, 'https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/#bridgeTicket');
    assert.equal(fallback.calls.length, 2);
  }
  const blocked = fixture({ ...swap, routes: [{ ...swap.routes[0], executable: false }] });
  assert.equal(await previewBaseFunding(error, rpc, swapChoice, blocked.request), undefined);
});

test('a quote-only bridge can qualify only with an explicit positive Bitpont fee', async () => {
  const feeBearing = fixture({
    ...bridge,
    routes: [{ ...bridge.routes[0], provider: 'debridge', executable: false, appFeeBps: 40 }]
  });
  const preview = await previewBaseFunding(error, rpc, bridgeChoice, feeBearing.request);
  assert.equal(preview?.provider, 'debridge');
  assert.equal(preview?.readiness, 'indicative');
  assert.equal(preview?.appFeeBps, 40);
  assert.equal(preview?.review, 'https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/#bridgeTicket');

  const zeroFee = fixture({
    ...bridge,
    routes: [{ ...bridge.routes[0], provider: 'zero-fee', executable: false, appFeeBps: 0 }]
  });
  assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, zeroFee.request), undefined);
});

test('executable routes take priority without ranking by app fee or reordering providers', async () => {
  const first = bridge.routes[0];
  const indicative = { ...first, provider: 'debridge', executable: false, appFeeBps: 40 };
  const unknown = { ...first, provider: 'unknown' };
  const ready = { ...first, provider: 'ready', executable: true };
  const later = { ...ready, provider: 'later', appFeeBps: 40 };
  for (const appFeeBps of [0, undefined]) {
    const routes = [indicative, unknown, { ...ready, appFeeBps }, later];
    const { request, calls } = fixture({ ...bridge, routes });
    const preview = await previewBaseFunding(error, rpc, bridgeChoice, request);
    assert.equal(preview?.provider, ready.provider);
    assert.equal(preview?.appFeeBps, appFeeBps ?? null);
    assert.equal(preview?.readiness, 'reported-executable');
    assert.equal(calls.length, 2);
  }
  const fallback = fixture({ ...bridge, routes: [indicative, unknown, first] });
  const preview = await previewBaseFunding(error, rpc, bridgeChoice, fallback.request);
  assert.equal(preview?.provider, unknown.provider);
  assert.equal(preview?.readiness, 'unconfirmed');
});

test('an unavailable route stays hidden regardless of its fee or execution flag', async () => {
  const unavailable = fixture({ ...bridge, available: false });
  assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, unavailable.request), undefined);
  for (const executable of [true, false, undefined]) {
    const route = { ...bridge.routes[0], executable, appFeeBps: 40, available: false };
    const { request } = fixture({ ...bridge, routes: [route] });
    assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, request), undefined);
  }
});

test('a route cannot override an estimate-only or disabled quote', async () => {
  const routes = [{ ...bridge.routes[0], executable: true, appFeeBps: 40 }];
  for (const flags of [{ estimateOnly: true }, { executable: false }, { executable: 'true' }]) {
    const { request } = fixture({ ...bridge, routes, ...flags });
    assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, request), undefined);
  }
});

test('a bridge fee field cannot enable an unavailable Base swap', async () => {
  const available = { ...swap.routes[0], amountOut: '18000000', minOut: '17000000', executable: true };
  const skipped = { ...available, provider: 'unavailable', executable: false, appFeeBps: 40 };
  const blocked = fixture({ ...swap, routes: [skipped] });
  assert.equal(await previewBaseFunding(error, rpc, swapChoice, blocked.request), undefined);

  const fallback = fixture({ ...swap, routes: [skipped, available] });
  const preview = await previewBaseFunding(error, rpc, swapChoice, fallback.request);
  assert.equal(preview?.provider, available.provider);
  assert.equal(preview?.review, 'https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace');
  assert.equal(fallback.calls.length, 2);
});

test('a positive bridge fee cannot override malformed flags or an estimate-only route', async () => {
  const first = { ...bridge.routes[0], appFeeBps: 40 };
  const available = { ...first, provider: 'available', executable: true };
  for (const flags of [{ executable: 'false' }, { executable: null }, { executable: 0 },
    { executable: false, estimateOnly: true }]) {
    const skipped = { ...first, ...flags };
    const fallback = fixture({ ...bridge, routes: [skipped, available] });
    const preview = await previewBaseFunding(error, rpc, bridgeChoice, fallback.request);
    assert.equal(preview?.provider, available.provider);
    assert.equal(fallback.calls.length, 2);
  }
});

test('checks the first valid minimum even when the estimate and a later route cover the gap', async () => {
  const below = { ...swap.routes[0], amountOut: '18000000', minOut: '16999999' };
  const exact = { ...below, provider: 'second', minOut: '17000000' };
  const first = fixture({ ...swap, routes: [below, exact] });
  const result = await previewBaseFunding(error, rpc, swapChoice, first.request);
  assert.equal(result?.provider, below.provider);
  assert.equal(result?.minimumCoversShortfall, false);
  assert.equal(result?.review, undefined);
  assert.equal(first.calls.length, 2);

  const covered = fixture({ ...swap, routes: [exact] });
  const next = await previewBaseFunding(error, rpc, swapChoice, covered.request);
  assert.equal(next?.minimumCoversShortfall, true);
  assert.equal(next?.review, 'https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace');
});

test('withholds the bridge link one micro-USDC below a fractional shortfall', async () => {
  const fractional = new InsufficientFundsError('USDC', new BigNumber('27.676001'), new BigNumber(3), 'base');
  const preview = await previewBaseFunding(fractional, rpc, bridgeChoice, fixture(bridge).request);
  assert.equal(preview?.quotedMinimumUSDC, '24.676');
  assert.equal(preview?.minimumCoversShortfall, false);
  assert.equal(preview?.review, undefined);
});

test('rejects stale, mismatched and malformed estimates', async () => {
  for (const body of [null, {}, { ...swap, expiresAt: 0 }, { ...swap, to: input },
    { ...swap, from: usdc }, { ...swap, amount: '1' }, { ...swap, routes: [] },
    { ...swap, routes: [{ ...swap.routes[0], minOut: '99999999' }] },
    { ...swap, routes: [{ ...swap.routes[0], provider: 'https://example.org' }] }]) {
    assert.equal(await previewBaseFunding(error, rpc, swapChoice, fixture(body).request), undefined);
  }
  const bad = { ...bridge, request: { ...bridge.request, outputToken: input } };
  assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, fixture(bad).request), undefined);
});

test('the first valid route respects both deadlines and uint256 limits', async () => {
  const expired = Date.now() - 1;
  const earlier = Date.now() + 15000;
  const oversized = (2n ** 256n).toString();
  const valid = { ...swap.routes[0], expiresAt: earlier, provider: 'valid' };
  const routes = [
    { ...swap.routes[0], expiresAt: expired },
    { ...swap.routes[0], expiresAt: Number.MAX_SAFE_INTEGER },
    { ...swap.routes[0], amountOut: oversized, minOut: oversized },
    valid
  ];
  const preview = await previewBaseFunding(error, rpc, swapChoice, fixture({ ...swap, routes }).request);
  assert.equal(preview?.provider, 'valid');
  assert.equal(preview?.expiresAt, new Date(earlier).toISOString());

  const stale = fixture({ ...bridge, expiresAt: expired });
  assert.equal(await previewBaseFunding(error, rpc, bridgeChoice, stale.request), undefined);
  const fresh = fixture({ ...bridge, expiresAt: earlier });
  const result = await previewBaseFunding(error, rpc, bridgeChoice, fresh.request);
  assert.equal(result?.expiresAt, new Date(earlier).toISOString());
});

test('timeouts and HTTP failures cannot replace the original payment error', async () => {
  assert.equal(await previewBaseFunding(error, rpc, swapChoice, async () => { throw new Error('timeout'); }), undefined);
  assert.equal(await previewBaseFunding(error, rpc, swapChoice, async () => new Response(null, { status: 429 })), undefined);
});

test('Binance-Peg USDC uses 18 decimals and still targets six-decimal Base USDC', async () => {
  const amount = '25000000000000000000';
  const inputToken = { chainId: 'evm:56', address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18 };
  const data = { ...bridge, request: { ...bridge.request, inputToken, amount } };
  const preview = await previewBaseFunding(error, rpc, 'bnb-usdc:' + amount, fixture(data).request);
  assert.equal(preview?.source, '25 Binance-Peg USDC on BNB Smart Chain');
  assert.equal(preview?.review, 'https://www.bitpont.com/bridge/evm-56/usdc/base/usdc/#bridgeTicket');
  inputToken.decimals = 6;
  assert.equal(await previewBaseFunding(error, rpc, 'bnb-usdc:' + amount, fixture(data).request), undefined);
});
