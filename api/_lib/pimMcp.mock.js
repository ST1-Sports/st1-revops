/**
 * Test helper: a fake ST1 PIM MCP server behind globalThis.fetch.
 *
 * installPimMcpFetch() replaces fetch for PIM_MCP_URL only and records every
 * JSON-RPC call ({ tool, args, method, auth, signal }). The handler decides
 * each tools/call result; pimCatalog() builds a handler from product fixtures
 * that answers search_products / get_pricing / list_vendors like the server.
 */

import { resetPimMcpCircuit } from './pimMcp.js';

export const PIM_MCP_TEST_URL = 'https://pim.test/api/mcp';

export function configurePimMcp(on) {
  resetPimMcpCircuit();
  if (on) {
    process.env.PIM_MCP_URL = PIM_MCP_TEST_URL;
    process.env.PIM_MCP_KEY = 'pim_mcp_test';
  } else {
    delete process.env.PIM_MCP_URL;
    delete process.env.PIM_MCP_KEY;
  }
}

/** A PIM product fixture: its search_products row and its get_pricing lines. */
export function pimProduct({
  code, sku, name, brand = null, b2b = null, cost = null, vendor = 'Spalding',
  map = null, msrp = null, teamStore = null, stock = 'unknown', approvalStatus = 'approved',
  notes, otherVendorCosts, sizes = ['One size'],
}) {
  const head = { code, name, brand, sku, approvalStatus, lifecycleStatus: 'active', url: `https://pim.test/products/${code}` };
  const lines = sizes.map((size, i) => ({
    sku: i === 0 ? sku : `${sku}-${i}`,
    product: head,
    options: { Size: size },
    variantStatus: 'active',
    price: { each: b2b, source: b2b == null ? 'none' : 'b2b_product' },
    reference: { teamStore, web: null, msrp, map },
    cost: cost == null ? null : { vendor, vendorSku: `V-${sku}`, preferred: true, unit: cost, shipping: null, landed: cost },
    otherVendorCosts,
    margin: null,
    belowCost: b2b != null && cost != null && b2b < cost,
    stock,
    notes,
  }));
  return {
    search: { ...head, b2bPrice: b2b == null ? null : { min: b2b, max: b2b }, stock, notes },
    lines,
  };
}

/** A handler answering like the PIM MCP server from product fixtures. */
export function pimCatalog(products, vendors = []) {
  return (tool, args) => {
    if (tool === 'search_products') {
      const words = String(args.query || '').toLowerCase().split(/\s+/).filter(Boolean);
      const hits = products.filter(p => words.every(w => p.search.name.toLowerCase().includes(w.replace(/s$/, ''))));
      return { total: hits.length, shown: hits.length, products: hits.map(p => p.search) };
    }
    if (tool === 'get_pricing') {
      const refs = (args.skus || []).map(s => String(s).toLowerCase());
      const lines = products
        .filter(p => refs.includes(p.search.sku.toLowerCase()) || refs.includes(String(p.search.code).toLowerCase()))
        .flatMap(p => p.lines);
      const notFound = refs.filter(r => !products.some(p => p.search.sku.toLowerCase() === r || String(p.search.code).toLowerCase() === r));
      return { lines, notFound: notFound.length ? notFound : undefined };
    }
    if (tool === 'list_vendors') return { vendors };
    throw new Error(`unexpected tool ${tool}`);
  };
}

/**
 * Installs the fake. `state.handler(tool, args)` returns the tool's data, or
 * throws to simulate a network error / timeout. Returns { state, restore }.
 */
export function installPimMcpFetch() {
  const realFetch = globalThis.fetch;
  const state = { requests: [], handler: null };
  resetPimMcpCircuit();
  globalThis.fetch = async (url, opts = {}) => {
    if (!String(url).startsWith('https://pim.test')) return realFetch(url, opts);
    if (!state.handler) throw new Error('PIM MCP mock has no handler');
    const body = JSON.parse(opts.body || '{}');
    const tool = body.params?.name;
    const args = body.params?.arguments || {};
    state.requests.push({
      tool,
      args,
      rpcMethod: body.method,
      method: opts.method || 'GET',
      auth: opts.headers?.Authorization,
      signal: opts.signal,
    });
    const data = await state.handler(tool, args);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: JSON.stringify(data) }] },
      }),
    };
  };
  return { state, restore: () => { globalThis.fetch = realFetch; } };
}
