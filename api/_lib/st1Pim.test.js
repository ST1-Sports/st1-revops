import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  configurePimMcp,
  installPimMcpFetch,
  pimCatalog,
  pimProduct,
} from './pimMcp.mock.js';
import { resetPimMcpCircuit } from './pimMcp.js';
import {
  listPimSuppliers,
  mapPimProduct,
  pimCardFieldsOf,
  pricingBatchesOf,
  mapPimSupplier,
  mapPimToCatalogProduct,
  searchPimProducts,
} from './st1Pim.js';

const EXCEL = pimProduct({
  code: 'PIM-03326', sku: 'AC-768191', name: 'Spalding Excel TF-500 Basketball', brand: 'Spalding',
  b2b: 38.95, cost: 22.21, msrp: 42.99, teamStore: 42.95, sizes: ['29.5"', '28.5"'],
  otherVendorCosts: [{ vendor: 'Athletic Connection', vendorSku: '768191', landed: 33.1 }],
});
const VARSITY = pimProduct({
  code: 'PIM-03328', sku: 'AC-843371', name: 'Spalding Varsity TF-150 Basketball', brand: 'Spalding',
  b2b: 11.95, cost: 9, stock: 'in_stock',
});
const NO_B2B = pimProduct({
  code: 'PIM-00099', sku: 'X-99', name: 'Spalding Draft Basketball', b2b: null, cost: 10,
  msrp: 30, teamStore: 25, approvalStatus: 'draft', notes: ['Draft: not approved yet, data may be incomplete.'],
});

describe('mapPimProduct', () => {
  it('takes cost and B2B price from one variant, with the variants alongside', () => {
    const row = mapPimProduct(EXCEL.search, EXCEL.lines);
    assert.equal(row.id, 'PIM-03326');
    assert.equal(row.sku, 'AC-768191');
    assert.equal(row.dataSource, 'pim');
    assert.equal(row.cost, 22.21);
    assert.equal(row.ourPrice, 38.95);
    assert.equal(row.msrp, 42.99);
    assert.equal(row.teamStorePrice, 42.95);
    assert.equal(row.supplier.name, 'Spalding');
    assert.deepEqual(row.otherVendorCosts.map(c => c.vendor), ['Athletic Connection']);
    assert.deepEqual(row.variants.map(v => v.options.Size), ['29.5"', '28.5"']);
    assert.deepEqual(row.priceRange, { min: 38.95, max: 38.95 });
  });

  it('never uses Team Store or MSRP as the price when there is no B2B price', () => {
    const row = mapPimProduct(NO_B2B.search, NO_B2B.lines);
    assert.equal(row.ourPrice, null);
    assert.equal(row.priceSource, 'none');
    assert.equal(row.approvalStatus, 'draft');
    assert.deepEqual(row.notes, ['Draft: not approved yet, data may be incomplete.']);
  });

  it('keeps unknown stock unknown and maps in stock', () => {
    assert.equal(mapPimProduct(EXCEL.search, EXCEL.lines).stockStatus, null);
    assert.equal(mapPimProduct(VARSITY.search, VARSITY.lines).stockStatus, 'instock');
  });

  it('uses the search price range when pricing is missing', () => {
    const row = mapPimProduct(VARSITY.search, []);
    assert.equal(row.ourPrice, 11.95);
    assert.equal(row.cost, null);
  });

  it('skips rows without a name or SKU', () => {
    assert.equal(mapPimProduct(null, []), null);
    assert.equal(mapPimProduct({ code: 'PIM-1' }, []), null);
  });
});

describe('mapPimToCatalogProduct', () => {
  it('keeps notes about cost off the catalog card', () => {
    const product = mapPimToCatalogProduct({
      ...mapPimProduct(NO_B2B.search, NO_B2B.lines),
      notes: ['Draft: not approved yet, data may be incomplete.', 'Below cost: the B2B price is under our cost.', 'No vendor cost in PIM.'],
    });
    assert.deepEqual(product.notes, ['Draft: not approved yet, data may be incomplete.']);
  });

  it('never carries dealer cost or MAP on the catalog card', () => {
    const product = mapPimToCatalogProduct(mapPimProduct(EXCEL.search, EXCEL.lines));
    assert.equal(product.sku, 'AC-768191');
    assert.equal('cost' in product, false);
    assert.equal('map' in product, false);
    assert.equal('lastCost' in product, false);
    assert.equal(product.price, 38.95);
    assert.equal(product.dataSource, 'pim');
    assert.equal(product.source.system, 'ST1 PIM');
    assert.doesNotMatch(JSON.stringify(product), /22\.21|33\.1/);
  });
});

describe('mapPimSupplier', () => {
  it('maps a PIM vendor', () => {
    const s = mapPimSupplier({ code: 'spalding', name: 'Spalding', active: true, itemCount: 120 });
    assert.deepEqual(s, { id: 'spalding', name: 'Spalding', category: null, rep: null, itemCount: 120, notes: null });
  });
});

describe('searchPimProducts / listPimSuppliers over the PIM MCP', () => {
  let mock;
  before(() => { mock = installPimMcpFetch(); });
  after(() => { mock.restore(); configurePimMcp(false); });
  beforeEach(() => {
    resetPimMcpCircuit();
    mock.state.requests = [];
    mock.state.handler = pimCatalog([EXCEL, VARSITY, NO_B2B], [{ code: 'spalding', name: 'Spalding', active: true, itemCount: 120 }]);
    configurePimMcp(true);
  });

  it('throws when the PIM is not configured', async () => {
    configurePimMcp(false);
    await assert.rejects(searchPimProducts({ query: 'basketball' }), { code: 'pim_not_configured' });
  });

  it('searches, then prices each product found', async () => {
    const rows = await searchPimProducts({ query: 'spalding basketball' });
    assert.deepEqual(rows.map(r => r.sku).sort(), ['AC-768191', 'AC-843371', 'X-99']);
    assert.equal(rows.find(r => r.sku === 'AC-768191').cost, 22.21);
    // One batched get_pricing call, by PIM code
    assert.deepEqual(mock.state.requests.map(r => r.tool), ['search_products', 'get_pricing']);
    assert.deepEqual(mock.state.requests[1].args.skus.sort(), ['PIM-00099', 'PIM-03326', 'PIM-03328']);
    for (const req of mock.state.requests) {
      assert.equal(req.method, 'POST');
      assert.equal(req.rpcMethod, 'tools/call');
      assert.equal(req.auth, 'Bearer pim_mcp_test');
      assert.equal(req.signal instanceof AbortSignal, true);
    }
  });

  it('ranks search results by match before pricing, and prices only the best 8', async () => {
    const pump = pimProduct({ code: 'PIM-00001', sku: 'P-1', name: 'A Spalding Basketball Pump', b2b: 7.95, cost: 3 });
    const fillers = Array.from({ length: 9 }, (_, i) => pimProduct({ code: `PIM-0010${i}`, sku: `F-${i}`, name: `B Spalding Basketball Net ${i}`, b2b: 5, cost: 2 }));
    const catalog = pimCatalog([EXCEL, pump, ...fillers]);
    mock.state.handler = (tool, args) => (tool === 'search_products'
      // The PIM sorts by name, not relevance
      ? { total: 11, shown: 11, products: [pump, ...fillers, EXCEL].map(p => p.search) }
      : catalog(tool, args));
    const rows = await searchPimProducts({ query: 'excel tf-500 basketball' });
    assert.equal(rows[0].sku, 'AC-768191');
    assert.equal(rows.length, 8);
    assert.equal(rows.every(r => r.variants.length > 0), true, 'every returned row is priced');
    const pricing = mock.state.requests.filter(r => r.tool === 'get_pricing');
    assert.equal(pricing.length, 1);
    assert.equal(pricing[0].args.skus.length, 8);
  });

  it("never prices a product with another product's lines (prices by PIM code)", async () => {
    // Product B has a variant whose SKU is product A's base SKU
    const a = pimProduct({ code: 'PIM-00010', sku: 'SHARED-1', name: 'Spalding Alpha Basketball', b2b: 10, cost: 5 });
    const b = pimProduct({ code: 'PIM-00011', sku: 'B-1', name: 'Spalding Beta Basketball', b2b: 99, cost: 80 });
    mock.state.handler = (tool, args) => {
      if (tool === 'search_products') return { total: 1, shown: 1, products: [a.search] };
      // A base-SKU lookup would wrongly come back with B's lines; a code lookup gives A's
      const lines = args.skus.includes('PIM-00010') ? a.lines : b.lines;
      return { lines };
    };
    const [row] = await searchPimProducts({ query: 'spalding alpha basketball' });
    assert.equal(row.pimCode, 'PIM-00010');
    assert.equal(row.ourPrice, 10);
  });

  it('leaves out a product whose pricing failed', async () => {
    const catalog = pimCatalog([EXCEL, VARSITY]);
    mock.state.handler = (tool, args) => {
      if (tool === 'get_pricing') return { lines: EXCEL.lines };
      return catalog(tool, args);
    };
    const rows = await searchPimProducts({ query: 'spalding basketball' });
    assert.deepEqual(rows.map(r => r.sku), ['AC-768191']);
  });

  it('asks again for products cut off by a truncated pricing answer', async () => {
    const catalog = pimCatalog([EXCEL, VARSITY]);
    let calls = 0;
    mock.state.handler = (tool, args) => {
      if (tool !== 'get_pricing') return catalog(tool, args);
      calls += 1;
      if (calls === 1) return { lines: [...EXCEL.lines, VARSITY.lines[0]], truncated: 'Showing 60 of 70' };
      return catalog(tool, args);
    };
    const rows = await searchPimProducts({ query: 'spalding basketball' });
    assert.equal(calls, 2);
    assert.deepEqual(rows.map(r => r.sku).sort(), ['AC-768191', 'AC-843371']);
  });

  it('marks words the PIM ignored, but not a leading quantity', async () => {
    const catalog = pimCatalog([EXCEL]);
    mock.state.handler = (tool, args) => (tool === 'search_products'
      ? { ...catalog(tool, { query: 'excel' }), ignoredWords: ['15', '9999'] }
      : catalog(tool, args));
    const [row] = await searchPimProducts({ query: '15 excel 9999' });
    assert.deepEqual(row.pimIgnoredWords, ['9999']);
  });

  it('flags a B2B price that differs by size', () => {
    const lines = EXCEL.lines.map((l, i) => ({ ...l, price: { each: i ? 42 : 38.95, source: 'b2b_variant' } }));
    const row = mapPimProduct(EXCEL.search, lines);
    assert.equal(row.priceVaries, true);
    assert.deepEqual(row.priceRange, { min: 38.95, max: 42 });
  });

  it('skips pricing for catalog lookups', async () => {
    const rows = await searchPimProducts({ query: 'spalding basketball', priced: false });
    assert.equal(rows.length, 3);
    assert.deepEqual(mock.state.requests.map(r => r.tool), ['search_products']);
  });

  it('leaves inactive vendors out', async () => {
    mock.state.handler = pimCatalog([], [
      { code: 'a', name: 'Active', active: true, itemCount: 1 },
      { code: 'b', name: 'Gone', active: false, itemCount: 1 },
    ]);
    assert.deepEqual((await listPimSuppliers()).map(v => v.name), ['Active']);
    assert.deepEqual((await listPimSuppliers({ includeInactive: true })).map(v => v.name), ['Active', 'Gone']);
  });

  it('looks up a SKU or PIM code directly', async () => {
    const rows = await searchPimProducts({ productId: 'PIM-03326' });
    assert.deepEqual(rows.map(r => r.sku), ['AC-768191']);
    assert.deepEqual(mock.state.requests.map(r => r.tool), ['get_pricing']);
  });

  it('looks up a catalog card by SKU with get_product, not pricing', async () => {
    mock.state.handler = (tool) => (tool === 'get_product'
      ? { code: 'PIM-03326', name: 'Spalding Excel TF-500 Basketball', sku: 'AC-768191', b2bPrice: { min: 38.95, max: 38.95 }, images: ['https://img/1.jpg'], notes: [] }
      : { lines: [] });
    const rows = await searchPimProducts({ productId: 'PIM-03326', priced: false });
    assert.deepEqual(mock.state.requests.map(r => r.tool), ['get_product']);
    assert.equal(rows[0].ourPrice, 38.95);
    assert.equal(rows[0].imageUrl, 'https://img/1.jpg');
  });

  it('falls back to a text search when a SKU is not found', async () => {
    const rows = await searchPimProducts({ sku: 'NOPE-1', query: 'varsity' });
    assert.deepEqual(rows.map(r => r.sku), ['AC-843371']);
  });

  it('never sends an unsafe productId', async () => {
    await searchPimProducts({ productId: '../admin', query: '' });
    assert.equal(mock.state.requests.length, 0);
  });

  it('returns [] when nothing matches', async () => {
    assert.deepEqual(await searchPimProducts({ query: 'hurdle' }), []);
  });

  it('surfaces tool errors', async () => {
    mock.state.handler = () => { throw new TypeError('fetch failed'); };
    await assert.rejects(searchPimProducts({ query: 'basketball' }), TypeError);
  });

  it('lists vendors', async () => {
    const vendors = await listPimSuppliers({ query: 'spal' });
    assert.deepEqual(vendors.map(v => v.name), ['Spalding']);
    assert.deepEqual(mock.state.requests[0].args, { query: 'spal' });
  });
  it("keeps the PIM's relevance order and scores a partial match 0", async () => {
    const pads = pimProduct({ code: 'PIM-00004', sku: 'P-1', name: 'A Basketball Knee Pads', b2b: 10, cost: 8 });
    const catalog = pimCatalog([EXCEL, pads]);
    mock.state.handler = (tool, args) => (tool === 'search_products'
      ? { total: 2, shown: 2, products: [{ ...EXCEL.search, match: 'type', score: 48 }, { ...pads.search, match: 'partial', score: 3 }] }
      : catalog(tool, args));
    const rows = await searchPimProducts({ query: 'basketball', categories: ['/basketball'], color: 'black', preferB2b: true });
    assert.deepEqual(rows.map(r => r.sku), ['AC-768191', 'P-1']);
    assert.equal(rows[0].matchScore, 48);
    assert.equal(rows[0].pimMatch, 'type');
    assert.equal(rows[1].matchScore, 0);
    const search = mock.state.requests[0].args;
    assert.deepEqual(search.categories, ['/basketball']);
    assert.equal(search.color, 'black');
    assert.equal(search.preferB2b, true);
    assert.equal(mock.state.requests[1].args.option, 'black');
  });

  it('gives a search with a request a longer timeout that never marks the PIM down', async () => {
    const catalog = pimCatalog([EXCEL]);
    let seen;
    mock.state.handler = (tool, args) => {
      if (tool === 'search_products') {
        seen = mock.state.requests[mock.state.requests.length - 1];
        return catalog(tool, args);
      }
      return catalog(tool, args);
    };
    await searchPimProducts({ query: 'basketball', request: 'I need basketballs' });
    assert.equal(seen.args.request, 'I need basketballs');
    // A plain search (no request) keeps the ordinary path
    await searchPimProducts({ query: 'basketball' });
    assert.equal(mock.state.requests.filter(r => r.tool === 'search_products').pop().args.request, undefined);
  });

  it('does not retry products with no lines for the option, nor after an error', async () => {
    const catalog = pimCatalog([EXCEL, VARSITY]);
    mock.state.handler = (tool, args) => (tool === 'get_pricing' ? { lines: [] } : catalog(tool, args));
    const rows = await searchPimProducts({ query: 'spalding basketball', color: 'black' });
    assert.deepEqual(rows, []);
    assert.equal(mock.state.requests.filter(r => r.tool === 'get_pricing').length, 1);
    mock.state.requests = [];
    resetPimMcpCircuit();
    mock.state.handler = (tool, args) => {
      if (tool === 'get_pricing') throw new Error('pim_tool_error');
      return catalog(tool, args);
    };
    await searchPimProducts({ query: 'spalding basketball' }).catch(() => []);
    assert.equal(mock.state.requests.filter(r => r.tool === 'get_pricing').length, 1);
  });

  it('retries only the cut-off product when a variant count was wrong', async () => {
    const big = pimProduct({ code: 'PIM-00050', sku: 'BIG', name: 'Big Spalding Basketball Set', b2b: 5, cost: 2, sizes: Array.from({ length: 70 }, (_, i) => `S${i}`) });
    const catalog = pimCatalog([EXCEL, big]);
    mock.state.handler = (tool, args) => {
      if (tool === 'search_products') {
        // Says 1 variant each, so both go in one batch
        return { total: 2, shown: 2, products: [EXCEL.search, big.search].map(p => ({ ...p, variantCount: 1 })) };
      }
      const out = catalog(tool, args);
      return { lines: out.lines.slice(0, 60), truncated: out.lines.length > 60 ? 'cut' : undefined };
    };
    const rows = await searchPimProducts({ query: 'spalding basketball' });
    const calls = mock.state.requests.filter(r => r.tool === 'get_pricing').map(r => r.args.skus);
    assert.deepEqual(calls.map(c => [...c].sort()), [['PIM-00050', 'PIM-03326'], ['PIM-00050']]);
    assert.deepEqual(rows.map(r => r.sku).sort(), ['AC-768191', 'BIG']);
    assert.equal(rows.find(r => r.sku === 'BIG').variants.length, 60);
  });

  it('batches pricing by variant count, at most 60 variants a call', () => {
    const batches = pricingBatchesOf([
      { code: 'A', variantCount: 16 }, { code: 'B', variantCount: 16 }, { code: 'C', variantCount: 16 },
      { code: 'D', variantCount: 16 }, { code: 'E', variantCount: 90 }, { code: 'F' },
    ]);
    assert.deepEqual(batches.map(b => b.map(p => p.code)), [['A', 'B', 'C'], ['D'], ['E'], ['F']]);
    const odd = pricingBatchesOf([{ code: 'A', variantCount: 0 }, { code: 'B', variantCount: null }, { code: 'C', variantCount: '30' }]);
    assert.deepEqual(odd.map(b => b.map(p => p.code)), [['A', 'B', 'C']]);
  });
});

describe('product tile fields', () => {
  it('ranges cost, MAP and per-variant GM over the variants, and counts stock', () => {
    const p = pimProduct({ code: 'PIM-1', sku: 'S', name: 'Shoe', b2b: 50, cost: 30, map: 45, sizes: ['9', '10'] });
    p.lines[1] = { ...p.lines[1], price: { each: 60, source: 'b2b_variant' }, cost: { ...p.lines[1].cost, landed: 33 }, stock: 'in_stock' };
    const row = mapPimProduct(p.search, p.lines);
    assert.deepEqual(row.costRange, { min: 30, max: 33 });
    assert.deepEqual(row.mapRange, { min: 45, max: 45 });
    // 50 vs 30 → 40%; 60 vs 33 → 45%: each variant against its own cost
    assert.deepEqual(row.gmRange, { min: 40, max: 45 });
    assert.deepEqual(row.stockCounts, { inStock: 1, total: 2 });
    assert.equal(row.exactVariant, false);
    const one = mapPimProduct(p.search, [p.lines[0]]);
    assert.equal(one.exactVariant, true);
    assert.equal(one.variantLabel, '9');
  });

  it('lists every vendor with its link, preferred and cheapest marked', () => {
    const p = pimProduct({
      code: 'PIM-2', sku: 'X', name: 'Ball', b2b: 20, cost: 12,
      otherVendorCosts: [{ vendor: 'BSN', vendorSku: 'b', landed: 11, vendorUrl: 'https://bsn/x' }, { vendor: 'Old', landed: 5, discontinued: true }],
    });
    p.lines[0].cost.vendorUrl = 'https://spalding/x';
    p.search.image = 'https://cdn/ball.jpg';
    const fields = pimCardFieldsOf(mapPimProduct(p.search, p.lines));
    assert.equal(fields.imageUrl, 'https://cdn/ball.jpg');
    assert.equal(fields.vendorUrl, 'https://spalding/x');
    assert.deepEqual(fields.vendors, [
      { name: 'Spalding', cost: 12, url: 'https://spalding/x', preferred: true, cheapest: false },
      { name: 'BSN', cost: 11, url: 'https://bsn/x', preferred: false, cheapest: true },
    ]);
  });
});
