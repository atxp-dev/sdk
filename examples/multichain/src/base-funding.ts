import { BigNumber } from 'bignumber.js';

const usdc = { chainId: 'evm:8453', address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' };
const arbitrum = { chainId: 'evm:42161', address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' };
const bnb = { chainId: 'evm:56', address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d' };
const native = '0x0000000000000000000000000000000000000000';
const origin = 'https://www.bitpont.com';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function token(value: unknown, expected: typeof usdc, decimals = 6) {
  return record(value) && value.chainId === expected.chainId &&
    value.address === expected.address && value.decimals === decimals;
}

function positiveUnits(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,77}$/.test(value) && BigInt(value) < 2n ** 256n;
}

function validDeadline(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) &&
    value > Date.now() && Number.isFinite(new Date(value).getTime());
}

// A manually chosen source amount, never the invoice, balance, or wallet address.
// Called only for a Base payment failure. A preview must not mask that failure.
export async function previewBaseFunding(
  error: unknown, rpc: string, choice?: string, request: typeof fetch = fetch
) {
  try {
    if (!choice || !record(error) || error.code !== 'INSUFFICIENT_FUNDS' ||
        error.network !== 'base' || error.currency !== 'USDC') return;
    const { required, available } = error;
    if (!BigNumber.isBigNumber(required) || !BigNumber.isBigNumber(available) ||
        !required.isFinite() || !available.isFinite() || available.lt(0) || !required.gt(available)) return;

    const match = /^(base-eth|arbitrum-usdc|bnb-usdc):([1-9]\d{0,77})$/.exec(choice);
    if (!match || !positiveUnits(match[2])) return;
    const bridge = match[1] !== 'base-eth';
    const fromBnb = match[1] === 'bnb-usdc';
    const inputToken = fromBnb ? bnb : arbitrum;
    const amount = match[2];
    const signal = AbortSignal.timeout(6000);
    async function post(url: string, body: object): Promise<unknown> {
      const response = await request(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal, redirect: 'error', credentials: 'omit'
      });
      return response.ok ? response.json() : undefined;
    }

    const chain = await post(rpc, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] });
    if (!record(chain) || chain.jsonrpc !== '2.0' || chain.id !== 1 || chain.result !== '0x2105' || 'error' in chain) return;

    const quote = bridge
      ? await post(origin + '/api/bridge/quote', {
          inputToken, outputToken: usdc, amount, slippageBps: 50
        })
      : await post(origin + '/api/evm-swap/quote', {
          network: 'base', from: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
          to: usdc.address, amount, slippageBps: 50
        });

    if (!record(quote) || !Array.isArray(quote.routes) ||
        ('available' in quote && quote.available !== true) ||
        ('estimateOnly' in quote && quote.estimateOnly !== false) ||
        ('executable' in quote && quote.executable !== true)) return;
    const pair = bridge ? quote.request : quote;
    if (!record(pair) || pair.amount !== amount || pair.slippageBps !== 50) return;
    if (bridge) {
      if (!token(pair.inputToken, inputToken, fromBnb ? 18 : 6) || !token(pair.outputToken, usdc)) return;
    } else if (pair.network !== 'base' || !token(pair.to, usdc) ||
        !token(pair.from, { chainId: usdc.chainId, address: native }, 18)) return;

    // Keep provider order within each readiness level. A fee cannot establish availability.
    let fallback;
    for (const route of quote.routes) {
      if (!record(route) || ('available' in route && route.available !== true)) continue;
      // Only a hosted bridge quote with an explicit false flag and a positive
      // app fee can be reviewed without direct execution. Skip estimate-only routes.
      const feeBearingHostedRoute = bridge && route.executable === false &&
        typeof route.appFeeBps === 'number' && Number.isInteger(route.appFeeBps) &&
        route.appFeeBps > 0 && route.appFeeBps <= 10000;
      if (('estimateOnly' in route && route.estimateOnly !== false) ||
          ('executable' in route && route.executable !== true && !feeBearingHostedRoute)) continue;
      // Honor the earliest deadline. A route cannot outlive its enclosing quote.
      const primary = bridge ? route.expiresAt : quote.expiresAt;
      const secondary = bridge ? quote.expiresAt : route.expiresAt;
      if (!validDeadline(primary) || (secondary !== undefined && !validDeadline(secondary))) continue;
      const expires = secondary === undefined ? primary : Math.min(primary, secondary);
      const out = bridge ? route.outAmount : route.amountOut;
      const min = bridge ? route.minOutAmount : route.minOut;
      const fee = bridge ? route.appFeeBps : route.feeBps;
      if (!positiveUnits(out) || !positiveUnits(min) || BigInt(min) > BigInt(out) ||
          typeof route.provider !== 'string' || !/^[a-z0-9_-]{1,48}$/i.test(route.provider)) continue;
      const minimum = new BigNumber(min).shiftedBy(-6);
      const minimumCoversShortfall = minimum.gte(required.minus(available));
      const preview = {
        readiness: route.executable === true ? 'reported-executable' :
          route.executable === false ? 'indicative' : 'unconfirmed',
        provider: route.provider,
        source: new BigNumber(amount).shiftedBy(bridge && !fromBnb ? -6 : -18).toFixed() +
          (fromBnb ? ' Binance-Peg USDC on BNB Smart Chain' : bridge ? ' Arbitrum USDC' : ' Base ETH'),
        estimatedUSDC: new BigNumber(out).shiftedBy(-6).toFixed(),
        quotedMinimumUSDC: minimum.toFixed(),
        minimumCoversShortfall,
        appFeeBps: typeof fee === 'number' && Number.isInteger(fee) && fee >= 0 && fee <= 10000 ? fee : null,
        expiresAt: new Date(expires).toISOString(),
        review: minimumCoversShortfall
          ? origin + (bridge ? `/bridge/${fromBnb ? 'evm-56' : 'arbitrum'}/usdc/base/usdc/#bridgeTicket` : '/swap/base/eth/usdc/#swap-workspace')
          : undefined
      } as const;
      if (route.executable === true) return preview;
      if (!fallback || (fallback.readiness === 'indicative' && preview.readiness === 'unconfirmed')) {
        fallback = preview;
      }
    }
    return fallback;
  } catch {
    // Network and parsing errors are optional preview failures.
    return;
  }
}
