/**
 * PIM-first quoting with the legacy PriceItem fallback, the read-only /
 * time-bounded PIM client, product-card cost redaction, and app_state
 * priceLists preservation.
 *
 * No network and no database: globalThis.fetch is mocked at the PIM MCP
 * endpoint (pimMcp.mock.js) and globalThis.prisma is a small in-memory fake (prisma.js reuses
 * globalThis.prisma outside production). Both are installed before the
 * modules under test are imported.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  configurePimMcp,
  installPimMcpFetch,
  pimCatalog,
  pimProduct,
} from './pimMcp.mock.js';
import { resetPimMcpCircuit } from './pimMcp.js';

// ── In-memory Prisma fake ────────────────────────────────────────────────────
const PRICE_ROWS = [
  { id: 'pi-1', name: 'Wilson TF-5000 SZ5 SB NFHS', sku: 'AC-WC647929', cost: 58.4, ourPrice: 84.95, map: null, msrp: null, supplier: { id: 'sup-1', name: 'Athletic Connection' } },
  { id: 'pi-2', name: 'Steel Hurdle 30in', sku: 'H-30', cost: 41, ourPrice: 69, map: null, msrp: null, supplier: { id: 'sup-2', name: 'Gill' } },
];
const db = {
  priceItemCalls: 0,
  productCalls: [],
  supplierCalls: 0,
  setting: null, // { key, value, updatedAt }
};
const fakePrisma = {
  priceItem: {
    async findMany() {
      db.priceItemCalls += 1;
      return PRICE_ROWS.map(r => ({ ...r }));
    },
  },
  supplier: {
    async findMany() {
      db.supplierCalls += 1;
      return [{ id: 'sup-1', name: 'Athletic Connection', category: 'Balls', rep: null, notes: null, _count: { items: 4000 } }];
    },
  },
  product: {
    async findMany(args) {
      db.productCalls.push(args);
      if (args?.where?.id === 123) {
        return [{ id: 123, name: 'Catalog Hurdle', slug: 'catalog-hurdle', price: '70', regular_price: '70', sale_price: null, on_sale: false, stock_status: 'instock', categories: [], tags: [], attributes: [], brand: 'Gill', date_modified: null }];
      }
      return [];
    },
  },
  setting: {
    async findUnique() {
      return db.setting ? { ...db.setting } : null;
    },
    async create({ data }) {
      db.setting = { ...data, updatedAt: new Date() };
      return db.setting;
    },
    async updateMany({ where, data }) {
      if (!db.setting || db.setting.updatedAt !== where.updatedAt) return { count: 0 };
      db.setting = { ...db.setting, value: data.value, updatedAt: new Date(db.setting.updatedAt.getTime() + 1) };
      return { count: 1 };
    },
  },
};
globalThis.prisma = fakePrisma;

// ── ST1 PIM MCP fetch mock ───────────────────────────────────────────────────
const mcp = installPimMcpFetch();
const pim = mcp.state;
function installPim(handler) {
  pim.requests = [];
  pim.handler = handler;
  resetPimMcpCircuit();
}
const configurePim = configurePimMcp;

const PIM_TF5000 = pimProduct({
  code: 'PIM-00077',
  sku: 'PIM-TF5000',
  name: 'Wilson TF-5000 SZ5 SB NFHS',
  brand: 'Wilson',
  b2b: 84.95,
  cost: 55.1,
  map: 79.99,
  msrp: 99.95,
  vendor: 'Athletic Connection',
  stock: 'in_stock',
});
const TF5000_CATALOG = pimCatalog([PIM_TF5000]);

let sources;
let st1Pim;
let registry;
let schema;
let stateHandler;
let edgar;

before(async () => {
  sources = await import('./ai-tools/sources.js');
  st1Pim = await import('./st1Pim.js');
  registry = await import('./ai-tools/registry.js');
  schema = await import('./ai-tools/schema.js');
  stateHandler = (await import('../state.js')).default;
  edgar = await import('../agents/edgar.js');
});

after(() => {
  mcp.restore();
  configurePim(false);
});

beforeEach(() => {
  db.priceItemCalls = 0;
  db.productCalls = [];
  db.supplierCalls = 0;
  installPim(null);
  configurePim(true);
});

describe('findPriceItems: PIM first, PriceItem fallback', () => {
  it('uses the price lists when the PIM is not configured', async () => {
    configurePim(false);
    const rows = await sources.findPriceItems({ query: 'TF-5000', limit: 5 });
    assert.equal(db.priceItemCalls > 0, true);
    assert.equal(rows[0].id, 'pi-1');
    assert.equal(rows[0].dataSource, 'price_list');
  });

  it('falls back to the price lists when the PIM errors', async () => {
    installPim(() => { throw new TypeError('fetch failed'); });
    const rows = await sources.findPriceItems({ query: 'TF-5000', limit: 5 });
    assert.equal(pim.requests.length, 1, 'stops after a network error');
    assert.equal(db.priceItemCalls > 0, true);
    assert.equal(rows[0].id, 'pi-1');
    assert.equal(rows[0].dataSource, 'price_list');
  });

  it('falls back to the price lists when the PIM times out', async () => {
    installPim(() => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; });
    const rows = await sources.findPriceItems({ query: 'TF-5000', limit: 5 });
    assert.equal(rows[0].dataSource, 'price_list');
  });

  it('falls back to the price lists when the PIM has no match', async () => {
    installPim(pimCatalog([]));
    const rows = await sources.findPriceItems({ query: 'TF-5000', limit: 5 });
    assert.equal(db.priceItemCalls > 0, true);
    assert.equal(rows[0].dataSource, 'price_list');
  });

  it('returns PIM rows (and skips the price lists) when the PIM matches', async () => {
    installPim(TF5000_CATALOG);
    const rows = await sources.findPriceItems({ query: 'TF-5000', limit: 5 });
    assert.equal(db.priceItemCalls, 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sku, 'PIM-TF5000');
    assert.equal(rows[0].cost, 55.1);
    assert.equal(rows[0].ourPrice, 84.95);
    assert.equal(rows[0].dataSource, 'pim');
  });

  it('get_st1_pricing quotes the PIM B2B price with our cost and margin', async () => {
    installPim(TF5000_CATALOG);
    const tool = registry.getTool('get_st1_pricing');
    const out = await registry.invokeTool(tool, { productName: 'Wilson TF-5000' }, { scopes: new Set(['pricing:read']) });
    assert.equal(out.result.dataSource, 'pim');
    assert.equal(out.result.customerPrice.amount, 84.95);
    assert.match(out.result.customerPrice.source, /B2B price/);
    assert.equal(out.result.cost.amount, 55.1);
    assert.equal(out.result.marginPct, 35.14);
    assert.equal(out.result.pimCode, 'PIM-00077');
    assert.equal(out.result.vendorRates[0].supplier, 'Athletic Connection');
  });

  it('get_st1_pricing has no selling price when the PIM has no B2B price', async () => {
    installPim(pimCatalog([pimProduct({ code: 'PIM-00078', sku: 'PIM-TF6000', name: 'Wilson TF-6000', b2b: null, cost: 40, msrp: 99, map: 89, teamStore: 95 })]));
    const tool = registry.getTool('get_st1_pricing');
    const out = await registry.invokeTool(tool, { productName: 'Wilson TF-6000' }, { scopes: new Set(['pricing:read']) });
    assert.equal(out.result.dataSource, 'pim');
    assert.equal(out.result.customerPrice, null);
    assert.equal(out.result.marginPct, null);
    assert.equal(out.limitations.some(l => /No B2B price/.test(l)), true);
  });

  it('labels get_st1_pricing results with the source actually used', async () => {
    configurePim(false);
    const tool = registry.getTool('get_st1_pricing');
    const out = await registry.invokeTool(tool, { productName: 'Wilson TF-5000' }, { scopes: new Set(['pricing:read']) });
    assert.equal(out.result.dataSource, 'price_list');
    assert.match(out.result.cost.source, /ST1 Price Lists/);
    assert.equal(out.sources[0].system, 'ST1 Price Lists');
  });
});

describe('ST1 PIM client is read-only and bounded', () => {
  it('only calls read-only PIM tools, each with an abort signal and the MCP key', async () => {
    installPim(pimCatalog([PIM_TF5000], [{ code: 'ac', name: 'Athletic Connection', active: true, itemCount: 4000 }]));
    await sources.findPriceItems({ query: 'TF-5000', limit: 5 });
    await sources.findProducts({ query: 'TF-5000', limit: 5 });
    await sources.findSuppliers({ query: 'Athletic', limit: 5 });
    const readOnly = new Set(['search_products', 'get_product', 'get_pricing', 'get_availability', 'list_vendors']);
    assert.equal(pim.requests.length > 0, true);
    for (const req of pim.requests) {
      assert.equal(req.rpcMethod, 'tools/call');
      assert.equal(readOnly.has(req.tool), true, `${req.tool} must be a read-only tool`);
      assert.equal(req.auth, 'Bearer pim_mcp_test');
      assert.equal(req.signal instanceof AbortSignal, true, `${req.tool} must carry a timeout signal`);
    }
  });

  it('never sends a productId with path characters', async () => {
    installPim(pimCatalog([]));
    for (const bad of ['../users', 'a/b', '..', '%2e%2e', 'id?x=1', 'id#x', ' 1 2 ']) {
      assert.equal(st1Pim.isSafePimId(bad), false, bad);
      await st1Pim.searchPimProducts({ productId: bad, query: '' }).catch(() => []);
    }
    assert.equal(pim.requests.length, 0);
    assert.equal(st1Pim.isSafePimId('abc-123'), true);
    assert.equal(st1Pim.isSafePimId(42), true);
  });

  it('looks up a PIM code directly and stops there', async () => {
    installPim(TF5000_CATALOG);
    const rows = await sources.findPriceItems({ query: 'PIM-00077', productId: 'PIM-00077', limit: 5 });
    assert.equal(rows[0].sku, 'PIM-TF5000');
    assert.deepEqual(pim.requests.map(r => r.tool), ['get_pricing']);
    assert.deepEqual(pim.requests[0].args, { skus: ['PIM-00077'] });
  });

  it('get_st1_product schema accepts integer and string ids but not path characters', () => {
    const tool = registry.getTool('get_st1_product');
    assert.equal(schema.validateToolInput(tool, { productId: 123 }).ok, true);
    assert.equal(schema.validateToolInput(tool, { productId: 'p-123' }).ok, true);
    assert.equal(schema.validateToolInput(tool, { productId: '../admin' }).ok, false);
    assert.equal(schema.validateToolInput(tool, { productId: 'a/b' }).ok, false);
    assert.equal(schema.validateToolInput(tool, { productId: 0 }).ok, false);
  });

  it('never sends an integer (synced-catalog) id to the PIM as a product id', async () => {
    installPim(pimCatalog([]));
    const rows = await sources.findProducts({ productId: 123, query: '123', limit: 1 });
    assert.equal(rows[0].id, 123);
    assert.equal(rows[0].dataSource, 'catalog');
    await sources.findPriceItems({ query: '123', productId: 123, limit: 5 });
    assert.equal(pim.requests.some(r => r.tool === 'get_pricing' && (r.args.skus || []).includes('123')), false);
  });

  it('keeps the exact-ID catalog lookup for string or integer ids', async () => {
    configurePim(false);
    for (const id of [123, '123']) {
      db.productCalls = [];
      const rows = await sources.findProducts({ productId: id, query: String(id), limit: 1 });
      assert.equal(db.productCalls[0].where.id, 123);
      assert.equal(rows[0].id, 123);
      assert.equal(rows[0].dataSource, 'catalog');
    }
  });
});

describe('product results never carry dealer cost', () => {
  beforeEach(() => {
    installPim(TF5000_CATALOG);
  });

  it('get_st1_product with product:read only has no cost or map', async () => {
    const tool = registry.getTool('get_st1_product');
    const out = await registry.invokeTool(tool, { query: 'TF-5000' }, { scopes: new Set(['product:read']) });
    assert.equal(out.ok, true);
    assert.equal(out.result.sku, 'PIM-TF5000');
    assert.equal('cost' in out.result, false);
    assert.equal('map' in out.result, false);
    assert.doesNotMatch(JSON.stringify(out), /55\.1|79\.99/);
  });

  it('search_st1_knowledge products domain has no cost or map without pricing:read', async () => {
    const tool = registry.getTool('search_st1_knowledge');
    const out = await registry.invokeTool(tool, { query: 'TF-5000', domains: ['products', 'pricing'] }, { scopes: new Set(['knowledge:read', 'product:read']) });
    assert.equal(out.ok, true);
    assert.equal(out.result.products.items.length, 1);
    assert.equal(out.result.pricing, undefined);
    assert.deepEqual(out.deniedDomains, [{ domain: 'pricing', requiredScope: 'pricing:read' }]);
    assert.doesNotMatch(JSON.stringify(out.result), /55\.1|79\.99/);
  });
});

describe('/api/state preserves stored priceLists', () => {
  function mockRes() {
    return {
      statusCode: 200,
      body: undefined,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
      end() { return this; },
    };
  }
  const STORED_LISTS = [{ id: 'pl-1', name: 'Athletic Connection 2026', type: 'own', items: [{ id: 'i1', sku: 'AC-1', cost: 10 }] }];

  // /api/state requires a signed-in rep.
  let auth;
  beforeEach(async () => {
    process.env.SESSION_SECRET = 'test-session-secret-123456';
    const { issueSessionToken } = await import('./session.js');
    auth = { authorization: `Bearer ${issueSessionToken('r1')}` };
    db.setting = {
      key: 'app_state',
      value: { deals: [], priceLists: STORED_LISTS, appUsers: [{ repId: 'r1', isAdmin: false }] },
      updatedAt: new Date(1000),
    };
  });

  it('rejects requests without a session', async () => {
    const res = mockRes();
    await stateHandler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 401);
  });

  it('keeps priceLists when a client writes state without them', async () => {
    const res = mockRes();
    await stateHandler({ method: 'POST', headers: auth, body: { state: { deals: [{ id: 'd1' }] } } }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(db.setting.value.priceLists, STORED_LISTS);
    assert.deepEqual(db.setting.value.deals, [{ id: 'd1' }]);
  });

  it('ignores a client attempt to overwrite or empty priceLists', async () => {
    const res = mockRes();
    await stateHandler({ method: 'POST', headers: auth, body: { state: { deals: [], priceLists: [] } } }, res);
    assert.deepEqual(db.setting.value.priceLists, STORED_LISTS);
  });

  it('GET omits priceLists from the response without touching the stored row', async () => {
    const res = mockRes();
    await stateHandler({ method: 'GET', headers: auth }, res);
    assert.equal('priceLists' in res.body.state, false);
    assert.deepEqual(db.setting.value.priceLists, STORED_LISTS);
  });
});

describe('Edgar searches each requested item', () => {
  const HURDLE = pimProduct({ code: 'PIM-00088', sku: 'PIM-H30', name: 'Gill Steel Hurdle 30in', b2b: 69, cost: 39, vendor: 'Gill' });
  const DISCUS = pimProduct({ code: 'PIM-00089', sku: 'PIM-D1', name: 'Cantabrian Discus 1.6kg', b2b: 52, cost: 30, vendor: 'Cantabrian' });

  it('runs one PIM search per item and merges the results', async () => {
    installPim(pimCatalog([HURDLE, DISCUS]));
    const { quoteSearchTerms } = await import('./quoteSearchTerms.js');
    const task = 'quote Cheyenne Mtn HS for 12 discus and a set of hurdles';
    const terms = quoteSearchTerms(task);
    const { matchedItems } = await edgar.fetchPriceData(task, { terms });
    const searched = pim.requests.filter(r => r.tool === 'search_products').map(r => r.args.query);
    assert.deepEqual(searched.sort(), ['discus', 'hurdle']);
    assert.deepEqual(matchedItems.map(i => i.sku).sort(), ['PIM-D1', 'PIM-H30']);
  });

  it('falls back to the price lists per item when the PIM is down', async () => {
    installPim(() => { throw new TypeError('fetch failed'); });
    const { matchedItems, ownSuppliers } = await edgar.fetchPriceData('quote 4 hurdles', { terms: ['hurdle'] });
    assert.equal(matchedItems.length > 0, true);
    assert.equal(matchedItems.every(i => i.dataSource === 'price_list'), true);
    assert.deepEqual(ownSuppliers.map(s => s.name), ['Athletic Connection']);
  });
});

describe('no B2B price never becomes a price', () => {
  const NO_B2B = pimProduct({ code: 'PIM-00078', sku: 'PIM-TF6000', name: 'Wilson TF-6000', b2b: null, cost: 40, msrp: 99, map: 89, teamStore: 95 });

  it('the Scout price card and the quote lock get no list price', async () => {
    installPim(pimCatalog([NO_B2B]));
    const tool = registry.getTool('get_st1_pricing');
    const out = await registry.invokeTool(tool, { productName: 'Wilson TF-6000' }, { scopes: new Set(['pricing:read']) });
    const { st1PriceActionFromPricing } = await import('./st1PriceAction.js');
    const card = st1PriceActionFromPricing(out);
    assert.equal(card.item.list, null);
    const { extractLockedQuoteFromHistory } = await import('../../src/lib/quoteLock.js');
    const lock = extractLockedQuoteFromHistory([{ role: 'assistant', actions: [card] }]);
    for (const item of lock?.items || []) {
      assert.notEqual(item.quotedPrice, 99);
      assert.notEqual(item.ourPrice, 99);
    }
  });

  it('marks the best vendor as the cheapest, not the preferred one', async () => {
    installPim(pimCatalog([pimProduct({
      code: 'PIM-00079', sku: 'PIM-B1', name: 'Wilson Ball', b2b: 60, cost: 40, vendor: 'Wilson',
      otherVendorCosts: [{ vendor: 'Athletic Connection', vendorSku: 'AC-B1', landed: 35 }],
    })]));
    const tool = registry.getTool('get_st1_pricing');
    const out = await registry.invokeTool(tool, { productName: 'Wilson Ball' }, { scopes: new Set(['pricing:read']) });
    assert.equal(out.result.cost.amount, 40);
    const best = out.result.vendorRates.find(r => r.best);
    assert.equal(best.supplier, 'Athletic Connection');
    assert.equal(out.result.vendorRates.find(r => r.preferred).supplier, 'Wilson');
    assert.equal(out.limitations.some(l => /preferred vendor \(Wilson\); Athletic Connection is cheaper/.test(l)), true);
  });

  it('Edgar leaves the price empty and warns instead of using MAP', () => {
    const rows = [{ ...NO_B2B.search, ...{ name: 'Wilson TF-6000' }, dataSource: 'pim', cost: 40, ourPrice: null, map: 89, notes: [] }];
    const lookup = edgar.buildItemLookup([], rows);
    const out = edgar.enforceGuardrails({ lineItems: [{ name: 'Wilson TF-6000', qty: 2, cost: 40, quotedPrice: 0 }] }, lookup);
    assert.equal(out.lineItems[0].quotedPrice, 0);
    assert.equal(out.warnings.some(w => /no B2B price in the ST1 PIM/.test(w)), true);
    assert.equal(out.warnings.some(w => /MAP/.test(w)), false);
  });

  it('Edgar keeps a price Matt named for a product with no B2B price', () => {
    const rows = [{ name: 'Wilson TF-6000', dataSource: 'pim', cost: 40, ourPrice: null, map: 89, notes: [] }];
    const lookup = edgar.buildItemLookup([], rows);
    const out = edgar.enforceGuardrails({ lineItems: [{ name: 'Wilson TF-6000', qty: 1, cost: 40, quotedPrice: 75, userPriced: true }] }, lookup);
    assert.equal(out.lineItems[0].quotedPrice, 75);
  });
});

describe('Edgar sees PIM status and notes', () => {
  it('warns on archived and draft products', () => {
    const rows = [
      { name: 'Old Hurdle', dataSource: 'pim', cost: 30, ourPrice: 60, notes: ["Archived on 2026-11-30: no longer sold, don't quote it."] },
      { name: 'New Discus', dataSource: 'pim', cost: 20, ourPrice: 45, approvalStatus: 'draft', notes: [] },
    ];
    const lookup = edgar.buildItemLookup([], rows);
    const out = edgar.enforceGuardrails({ lineItems: [
      { name: 'Old Hurdle', qty: 1, cost: 30, quotedPrice: 60 },
      { name: 'New Discus', qty: 1, cost: 20, quotedPrice: 45 },
    ] }, lookup);
    assert.equal(out.warnings.some(w => /Old Hurdle: archived/.test(w)), true);
    assert.equal(out.warnings.some(w => /New Discus: draft/.test(w)), true);
  });

  it('formats B2B price, status, other vendors and notes for the model', () => {
    const line = edgar.formatItem({
      name: 'New Discus', sku: 'D-1', dataSource: 'pim', pimCode: 'PIM-00090', cost: 20, ourPrice: null,
      approvalStatus: 'in_review', notes: ['In review: not approved yet.'],
      otherVendorCosts: [{ vendor: 'Gill', landed: 22 }],
    }, 'Cantabrian');
    assert.match(line, /NO B2B PRICE/);
    assert.match(line, /IN REVIEW/);
    assert.match(line, /other vendors: Gill \$22\.00/);
    assert.match(line, /notes: In review/);
  });

  it('uses a named vendor\'s cost from the PIM row', () => {
    const rows = edgar.withNamedSupplierCost([
      { name: 'Ball', dataSource: 'pim', cost: 40, supplier: { name: 'Wilson' }, otherVendorCosts: [{ vendor: 'Spalding', landed: 33 }], notes: [] },
    ], 'spalding');
    assert.equal(rows[0].cost, 33);
    assert.equal(rows[0].supplier.name, 'Spalding');
  });
});

describe('second review fixes', () => {
  it('a price-card lock with no sell price does not hold a MAP price', () => {
    const rows = [{ name: 'Wilson TF-6000', sku: 'PIM-TF6000', dataSource: 'pim', cost: 40, ourPrice: null, map: 79.99, notes: [] }];
    const lookup = edgar.buildItemLookup([], rows);
    const lock = [{ name: 'Wilson TF-6000', sku: 'PIM-TF6000', cost: 40, quotedPrice: null, ourPrice: null }];
    const out = edgar.enforceGuardrails(
      { lineItems: [{ name: 'Wilson TF-6000', sku: 'PIM-TF6000', qty: 12, cost: 40, quotedPrice: 79.99 }] },
      lookup,
      { skipLocked: lock },
    );
    assert.equal(out.lineItems[0].quotedPrice, 0);
    assert.equal(out.warnings.some(w => /no B2B price in the ST1 PIM/.test(w)), true);
  });

  it('finds the PIM row by SKU when the model changes the name, and drops archived lines', () => {
    const rows = [
      { name: 'Spalding TF-1000', sku: 'AC-1', dataSource: 'pim', cost: 40, ourPrice: null, notes: [] },
      { name: 'Old Hurdle', sku: 'H-9', dataSource: 'pim', cost: 30, ourPrice: 60, archived: '2026-11-30', notes: [] },
    ];
    const lookup = edgar.buildItemLookup([], rows);
    const out = edgar.enforceGuardrails({ lineItems: [
      { name: 'Spalding TF-1000 Basketball', sku: 'AC-1', qty: 1, cost: 40, quotedPrice: 59 },
      { name: 'Old Hurdle 30in', sku: 'H-9', qty: 2, cost: 30, quotedPrice: 60 },
    ] }, lookup);
    assert.equal(out.lineItems[0].quotedPrice, 0);
    assert.equal(out.lineItems[1].notFound, true);
    assert.equal(out.lineItems[1].quotedPrice, 0);
    assert.equal(out.totalRevenue, 0);
  });

  it('keeps a PIM B2B price under MAP and warns instead of raising it', () => {
    const rows = [{ name: 'Ball', dataSource: 'pim', cost: 30, ourPrice: 35, map: 39.99, notes: [] }];
    const lookup = edgar.buildItemLookup([], rows);
    const out = edgar.enforceGuardrails({ lineItems: [{ name: 'Ball', qty: 1, cost: 30, quotedPrice: 35 }] }, lookup);
    assert.equal(out.lineItems[0].quotedPrice, 35);
    assert.equal(out.warnings.some(w => /below MAP \$39\.99/.test(w)), true);
  });

  it('still raises a price-list row to MAP, as before', () => {
    const rows = [{ name: 'List Ball', dataSource: 'price_list', cost: 30, ourPrice: 35, map: 39.99 }];
    const lookup = edgar.buildItemLookup([], rows);
    const out = edgar.enforceGuardrails({ lineItems: [{ name: 'List Ball', qty: 1, cost: 30, quotedPrice: 35 }] }, lookup);
    assert.equal(out.lineItems[0].quotedPrice, 39.99);
  });

  it('shows Edgar the price by size when it differs', () => {
    const line = edgar.formatItem({
      name: 'Jersey', dataSource: 'pim', cost: 10, ourPrice: 20, priceVaries: true, priceRange: { min: 20, max: 24 },
      variants: [{ sku: 'J-S', options: { Size: 'S' }, price: 20 }, { sku: 'J-2XL', options: { Size: '2XL' }, price: 24 }],
      notes: [],
    }, 'Vendor');
    assert.match(line, /B2B \$20\.00–\$24\.00 by size/);
    assert.match(line, /sizes: S \$20\.00, 2XL \$24\.00/);
  });

  it('checks the price lists when the PIM dropped a word of the query', async () => {
    const bat = pimProduct({ code: 'PIM-00200', sku: 'R-1', name: 'Wilson Generic Ball', b2b: 50, cost: 30 });
    const catalog = pimCatalog([bat]);
    installPim((tool, args) => (tool === 'search_products'
      ? { ...catalog(tool, { query: 'wilson ball' }), ignoredWords: ['tf-5000'] }
      : catalog(tool, args)));
    const rows = await sources.findPriceItems({ query: 'Wilson TF-5000 ball', limit: 5 });
    assert.equal(rows[0].dataSource, 'price_list');
    assert.equal(rows[0].id, 'pi-1');
  });

  it('a price card for a size-dependent price says "from" and locks no single price', async () => {
    const { st1PriceActionFromPricing } = await import('./st1PriceAction.js');
    const card = st1PriceActionFromPricing({
      status: 'ok',
      result: { name: 'Jersey', sku: 'J', dataSource: 'pim', customerPrice: { amount: 20 }, cost: { amount: 10 }, priceVaries: true, priceRange: { min: 20, max: 24 }, vendorRates: [] },
    });
    assert.equal(card.item.priceVaries, true);
    assert.equal(card.item.listMax, 24);
    const { extractLockedQuoteFromHistory } = await import('../../src/lib/quoteLock.js');
    const lock = extractLockedQuoteFromHistory([{ role: 'assistant', actions: [card] }]);
    for (const item of lock?.items || []) assert.equal(item.quotedPrice ?? null, null);
  });
});
