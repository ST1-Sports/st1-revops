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
    assert.deepEqual(mock.state.requests.map(r => r.tool), ['search_products', 'get_pricing', 'get_pricing', 'get_pricing']);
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
    assert.equal(mock.state.requests.filter(r => r.tool === 'get_pricing').length, 8);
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
});
