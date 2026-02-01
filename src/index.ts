import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';

const agent = await createAgent({
  name: 'defi-analytics',
  version: '1.0.0',
  description: 'DeFi analytics powered by DeFiLlama. Get TVL, protocol stats, token prices, and stablecoin data. Built for agents.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON from DeFiLlama ===
async function fetchJSON(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`DeFiLlama API error: ${response.status}`);
  return response.json();
}

// === FREE ENDPOINT: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview of DeFi ecosystem - top 5 chains by TVL, total protocol count',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [chains, protocols] = await Promise.all([
      fetchJSON('https://api.llama.fi/v2/chains'),
      fetchJSON('https://api.llama.fi/protocols'),
    ]);
    
    // Sort chains by TVL and get top 5
    const topChains = (chains as any[])
      .sort((a, b) => b.tvl - a.tvl)
      .slice(0, 5)
      .map((c: any) => ({ name: c.name, tvl: c.tvl, chainId: c.chainId }));
    
    const totalTvl = (chains as any[]).reduce((sum: number, c: any) => sum + (c.tvl || 0), 0);
    
    return {
      output: {
        totalProtocols: (protocols as any[]).length,
        totalTvlUsd: totalTvl,
        topChains,
        fetchedAt: new Date().toISOString(),
        dataSource: 'DeFiLlama (live)',
      },
    };
  },
});

// === PAID ENDPOINT 1: Chain TVL ($0.001) ===
addEntrypoint({
  key: 'chain-tvl',
  description: 'Get TVL and details for a specific blockchain',
  input: z.object({
    chain: z.string().describe('Chain name (e.g., "ethereum", "arbitrum", "base")'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const chains = await fetchJSON('https://api.llama.fi/v2/chains') as any[];
    const chain = chains.find(
      (c: any) => c.name.toLowerCase() === ctx.input.chain.toLowerCase()
    );
    
    if (!chain) {
      return {
        output: {
          error: `Chain "${ctx.input.chain}" not found`,
          availableChains: chains.slice(0, 20).map((c: any) => c.name),
        },
      };
    }
    
    return {
      output: {
        name: chain.name,
        tvl: chain.tvl,
        tokenSymbol: chain.tokenSymbol,
        chainId: chain.chainId,
        geckoId: chain.gecko_id,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 2: Protocol Lookup ($0.001) ===
addEntrypoint({
  key: 'protocol-lookup',
  description: 'Look up a specific DeFi protocol by name or slug',
  input: z.object({
    protocol: z.string().describe('Protocol name or slug (e.g., "uniswap", "aave", "lido")'),
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const protocols = await fetchJSON('https://api.llama.fi/protocols') as any[];
    const searchTerm = ctx.input.protocol.toLowerCase();
    
    const protocol = protocols.find(
      (p: any) => 
        p.slug?.toLowerCase() === searchTerm ||
        p.name?.toLowerCase() === searchTerm ||
        p.name?.toLowerCase().includes(searchTerm)
    );
    
    if (!protocol) {
      return {
        output: {
          error: `Protocol "${ctx.input.protocol}" not found`,
          suggestions: protocols
            .filter((p: any) => p.name?.toLowerCase().includes(searchTerm.slice(0, 3)))
            .slice(0, 5)
            .map((p: any) => p.name),
        },
      };
    }
    
    return {
      output: {
        name: protocol.name,
        slug: protocol.slug,
        tvl: protocol.tvl,
        chains: protocol.chains,
        category: protocol.category,
        symbol: protocol.symbol,
        url: protocol.url,
        twitter: protocol.twitter,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 3: Top Protocols ($0.002) ===
addEntrypoint({
  key: 'top-protocols',
  description: 'Get top DeFi protocols by TVL with optional chain filter',
  input: z.object({
    limit: z.number().min(1).max(50).optional().default(10),
    chain: z.string().optional().describe('Filter by chain (e.g., "Ethereum", "Arbitrum")'),
    category: z.string().optional().describe('Filter by category (e.g., "DEX", "Lending", "Bridge")'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    let protocols = await fetchJSON('https://api.llama.fi/protocols') as any[];
    
    // Apply chain filter
    if (ctx.input.chain) {
      const chainFilter = ctx.input.chain.toLowerCase();
      protocols = protocols.filter((p: any) => 
        p.chains?.some((c: string) => c.toLowerCase() === chainFilter)
      );
    }
    
    // Apply category filter
    if (ctx.input.category) {
      const catFilter = ctx.input.category.toLowerCase();
      protocols = protocols.filter((p: any) => 
        p.category?.toLowerCase() === catFilter
      );
    }
    
    // Sort by TVL and limit
    const topProtocols = protocols
      .sort((a: any, b: any) => (b.tvl || 0) - (a.tvl || 0))
      .slice(0, ctx.input.limit)
      .map((p: any) => ({
        name: p.name,
        tvl: p.tvl,
        category: p.category,
        chains: p.chains?.slice(0, 5),
        symbol: p.symbol,
      }));
    
    return {
      output: {
        protocols: topProtocols,
        count: topProtocols.length,
        filters: { chain: ctx.input.chain, category: ctx.input.category },
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 4: Token Price ($0.002) ===
addEntrypoint({
  key: 'token-price',
  description: 'Get token price by chain and contract address',
  input: z.object({
    chain: z.string().describe('Chain name (e.g., "ethereum", "arbitrum", "base")'),
    address: z.string().describe('Token contract address'),
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const tokenId = `${ctx.input.chain.toLowerCase()}:${ctx.input.address}`;
    const data = await fetchJSON(`https://coins.llama.fi/prices/current/${tokenId}`) as any;
    
    const coin = data.coins?.[tokenId];
    if (!coin) {
      return {
        output: {
          error: `Token not found: ${tokenId}`,
          hint: 'Make sure the chain name and address are correct',
        },
      };
    }
    
    return {
      output: {
        chain: ctx.input.chain,
        address: ctx.input.address,
        symbol: coin.symbol,
        price: coin.price,
        decimals: coin.decimals,
        confidence: coin.confidence,
        timestamp: new Date(coin.timestamp * 1000).toISOString(),
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === PAID ENDPOINT 5: Stablecoin Stats ($0.003) ===
addEntrypoint({
  key: 'stablecoin-stats',
  description: 'Get stablecoin supply and peg data',
  input: z.object({
    limit: z.number().min(1).max(50).optional().default(10),
    symbol: z.string().optional().describe('Filter by symbol (e.g., "USDT", "USDC")'),
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const data = await fetchJSON('https://stablecoins.llama.fi/stablecoins') as any;
    let stables = data.peggedAssets || [];
    
    // Filter by symbol if provided
    if (ctx.input.symbol) {
      const sym = ctx.input.symbol.toUpperCase();
      stables = stables.filter((s: any) => s.symbol?.toUpperCase() === sym);
    }
    
    // Sort by circulating and limit
    const topStables = stables
      .sort((a: any, b: any) => (b.circulating?.peggedUSD || 0) - (a.circulating?.peggedUSD || 0))
      .slice(0, ctx.input.limit)
      .map((s: any) => ({
        name: s.name,
        symbol: s.symbol,
        circulating: s.circulating?.peggedUSD,
        pegType: s.pegType,
        pegMechanism: s.pegMechanism,
        chains: s.chains?.slice(0, 5),
        price: s.price,
      }));
    
    const totalCirculating = stables.reduce(
      (sum: number, s: any) => sum + (s.circulating?.peggedUSD || 0), 0
    );
    
    return {
      output: {
        stablecoins: topStables,
        count: topStables.length,
        totalCirculatingUsd: totalCirculating,
        filter: ctx.input.symbol,
        fetchedAt: new Date().toISOString(),
      },
    };
  },
});

// === ANALYTICS ENDPOINTS (FREE) ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms'),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return {
      output: {
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      },
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50),
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// === ERC-8004 Registration File ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.AGENT_URL || 'https://defi-analytics-production.up.railway.app';
  return c.json({
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: 'defi-analytics',
    description: 'DeFi analytics powered by DeFiLlama. Get TVL, protocol stats, token prices, and stablecoin data. 1 free endpoint, 5 paid endpoints via x402.',
    image: `${baseUrl}/icon.png`,
    services: [
      { name: 'web', endpoint: baseUrl },
      { name: 'A2A', endpoint: `${baseUrl}/.well-known/agent.json`, version: '0.3.0' },
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ['reputation'],
  });
});

// === Serve Icon ===
app.get('/icon.png', async (c) => {
  try {
    const fs = await import('fs');
    const icon = fs.readFileSync('./icon.png');
    return new Response(icon, {
      headers: { 'Content-Type': 'image/png' },
    });
  } catch {
    return c.text('Icon not found', 404);
  }
});

const port = Number(process.env.PORT ?? 3000);
console.log(`DeFi Analytics Agent running on port ${port}`);

export default { port, fetch: app.fetch };
