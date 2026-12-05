/**
 * Product-type recommendations (TODO_scout-product-recommend.md §4): category pick
 * (words, model fallback), the recommend_st1_products tool (category search, widening,
 * accessories left out, out-of-stock rule, relaxed colour / brand) and its tiles.
 *
 * No network and no database: the PIM MCP endpoint is mocked (pimMcp.mock.js), the
 * model call gets a fake fetch, and globalThis.prisma is a stub.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { configurePimMcp, installPimMcpFetch, pimProduct } from './pimMcp.mock.js';
import { resetPimMcpCircuit } from './pimMcp.js';

globalThis.prisma = {
  priceItem: { findMany: async () => [] },
  supplier: { findMany: async () => [] },
  product: { findMany: async () => [] },
};

const mcp = installPimMcpFetch();
const pim = mcp.state;

const TREE = [
  { path: '/basketball', name: 'Basketball', depth: 0, productCount: 9 },
  { path: '/basketball/balls', name: 'Basketballs', depth: 1, productCount: 4 },
  { path: '/basketball/pads', name: 'Knee Pads', depth: 1, productCount: 3 },
  { path: '/apparel', name: 'Apparel', depth: 0, productCount: 20 },
  { path: '/apparel/t-shirts', name: 'T-Shirts', depth: 1, productCount: 12 },
  { path: '/baseball', name: 'Baseball', depth: 0, productCount: 30 },
  { path: '/baseball/helmets', name: 'Batting Helmets', depth: 1, productCount: 5 },
];

/** A PIM fixture with its search row's ranking fields and category. */
function fixture(opts, { match = 'type', score = 40, categoryPath, colors = ['Black'] } = {}) {
  const p = pimProduct(opts);
  p.search = { ...p.search, match, score, categoryPath, colors };
  return p;
}

const LEGACY = fixture({ code: 'PIM-00001', sku: 'B-1', name: 'Spalding Legacy TF-1000 Basketball', b2b: 54.95, cost: 41.2, stock: 'in_stock', sizes: ['29.5"', '28.5"'] }, { categoryPath: '/basketball/balls' });
const ZEBRA = fixture({ code: 'PIM-00002', sku: 'B-2', name: 'Zebra Pro Game Ball', b2b: 30, cost: 20, stock: 'out_of_stock' }, { match: 'category', score: 30, categoryPath: '/basketball/balls' });
const BADEN = fixture({ code: 'PIM-00003', sku: 'B-3', name: 'Baden Elite Basketball', b2b: null, cost: 18, approvalStatus: 'draft' }, { categoryPath: '/basketball/balls' });
const PADS = fixture({ code: 'PIM-00004', sku: 'P-1', name: 'All-Star E5 Basketball Knee Pads', b2b: 10.95, cost: 8.18 }, { match: 'word', score: 15, categoryPath: '/basketball/pads' });
const NIKE_TEE = fixture({ code: 'PIM-00010', sku: 'T-1', name: 'Nike Legend Tee', brand: 'Nike', b2b: 18, cost: 11, stock: 'in_stock' }, { categoryPath: '/apparel/t-shirts', colors: ['Navy'] });
const UA_TEE = fixture({ code: 'PIM-00011', sku: 'T-2', name: 'UA Tech Tee', brand: 'Under Armour', b2b: 16, cost: 10 }, { categoryPath: '/apparel/t-shirts', colors: ['Black'] });

/** A PIM that filters by categories / colour / brand like search_products does. */
function catalog(products) {
  return (tool, args) => {
    if (tool === 'list_categories') return { categories: TREE };
    if (tool === 'search_products') {
      const hits = products.filter(p => {
        const s = p.search;
        if (args.categories?.length && !args.categories.some(c => s.categoryPath === c || s.categoryPath.startsWith(`${c}/`))) return false;
        if (args.color && !s.colors.some(c => c.toLowerCase().includes(args.color.toLowerCase()))) return false;
        if (args.brand && !String(s.brand || '').toLowerCase().includes(args.brand.toLowerCase())) return false;
        return true;
      }).sort((a, b) => b.search.score - a.search.score);
      return { total: hits.length, shown: hits.length, products: hits.map(p => p.search) };
    }
    if (tool === 'get_pricing') {
      const refs = (args.skus || []).map(String);
      return { lines: products.filter(p => refs.includes(p.search.code)).flatMap(p => p.lines) };
    }
    throw new Error(`unexpected tool ${tool}`);
  };
}

let registry;
let categoryPick;
let st1Pim;
let actions;

before(async () => {
  delete process.env.ANTHROPIC_KEY;
  registry = await import('./ai-tools/registry.js');
  categoryPick = await import('./categoryPick.js');
  st1Pim = await import('./st1Pim.js');
  actions = await import('./st1PriceAction.js');
});

after(() => {
  mcp.restore();
  configurePimMcp(false);
});

beforeEach(() => {
  pim.requests = [];
  pim.handler = null;
  resetPimMcpCircuit();
  configurePimMcp(true);
  st1Pim.resetPimCategoryCache();
});

const recommend = input => registry.invokeTool(
  registry.getTool('recommend_st1_products'),
  input,
  { scopes: new Set(['pricing:read']) },
);

describe('category pick', () => {
  it('joins t-shirt phrases', () => {
    assert.deepEqual(categoryPick.typeWordsOf('black T shirts'), ['black', 't-shirt']);
  });

  it('takes a leaf category whose name has the type', async () => {
    const out = await categoryPick.pickCategories('basketballs', { loadCategories: async () => TREE });
    assert.deepEqual(out.paths, ['/basketball/balls']);
    assert.equal(out.via, 'words');
    const tees = await categoryPick.pickCategories('t-shirt', { loadCategories: async () => TREE });
    assert.deepEqual(tees.paths, ['/apparel/t-shirts']);
  });

  it('asks the model when nothing is named after the type, and keeps only real paths', async () => {
    let sent;
    const fetchImpl = async (url, opts) => {
      sent = JSON.parse(opts.body);
      return {
        ok: true,
        json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: '{"paths":["/baseball/helmets","/made/up"]}' }] }),
      };
    };
    const out = await categoryPick.pickCategories('lids', { apiKey: 'k', fetchImpl, loadCategories: async () => TREE });
    assert.deepEqual(out.paths, ['/baseball/helmets']);
    assert.equal(out.via, 'model');
    assert.equal(sent.model, categoryPick.CATEGORY_MODEL);
    assert.equal(sent.output_config.format.type, 'json_schema');
    assert.equal(sent.output_config.effort, 'low');
    assert.deepEqual(sent.thinking, { type: 'disabled' });
    assert.match(sent.messages[0].content, /\/baseball\/helmets/);
  });

  it('only asks inside a parent category that matches', async () => {
    let paths = '';
    const fetchImpl = async (url, opts) => {
      paths = JSON.parse(opts.body).messages[0].content;
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"paths":[]}' }] }) };
    };
    const out = await categoryPick.pickCategories('baseball', { apiKey: 'k', fetchImpl, loadCategories: async () => TREE });
    assert.match(paths, /\/baseball\/helmets/);
    assert.doesNotMatch(paths, /\/apparel/);
    // Model had nothing: search the parent whole
    assert.deepEqual(out.paths, ['/baseball']);
  });

  it('falls back to no category when the model fails or there is no key', async () => {
    const failing = async () => { throw new Error('network'); };
    const out = await categoryPick.pickCategories('lids', { apiKey: 'k', fetchImpl: failing, loadCategories: async () => TREE });
    assert.deepEqual(out, { paths: [], via: 'none', tree: TREE });
    const noKey = await categoryPick.pickCategories('lids', { apiKey: '', loadCategories: async () => TREE });
    assert.equal(noKey.via, 'none');
    const noTree = await categoryPick.pickCategories('balls', { loadCategories: async () => { throw new Error('down'); } });
    assert.equal(noTree.via, 'none');
  });

  it('lists parents for widening', () => {
    assert.deepEqual(categoryPick.parentPathsOf(['/basketball/balls', '/basketball/pads', '/apparel']), ['/basketball']);
  });
});

describe('recommend_st1_products', () => {
  it('searches the picked category, leaves accessories out and prices for the quantity', async () => {
    pim.handler = catalog([LEGACY, ZEBRA, BADEN, PADS]);
    const out = await recommend({ productType: 'basketball', quantity: 20 });
    assert.equal(out.status, 'ok');
    assert.deepEqual(out.result.categories, ['/basketball/balls']);
    const search = pim.requests.find(r => r.tool === 'search_products');
    assert.deepEqual(search.args.categories, ['/basketball/balls']);
    assert.equal(search.args.preferB2b, true);
    const names = out.result.options.map(o => o.name);
    assert.ok(!names.includes('All-Star E5 Basketball Knee Pads'));
    // Zebra is out of stock and 2+ others remain: left out
    assert.deepEqual(names, ['Spalding Legacy TF-1000 Basketball', 'Baden Elite Basketball']);
    const legacy = out.result.options[0];
    assert.equal(legacy.b2bPrice, 54.95);
    assert.deepEqual(legacy.totalRange, { min: 1099, max: 1099 });
    assert.equal(legacy.url, 'https://pim.test/products/PIM-00001');
    assert.ok(out.limitations.some(l => /no selling price/.test(l)));
    // One batched pricing call
    assert.equal(pim.requests.filter(r => r.tool === 'get_pricing').length, 1);
  });

  it('keeps out-of-stock options when fewer than 2 would remain', async () => {
    pim.handler = catalog([LEGACY, ZEBRA]);
    const out = await recommend({ productType: 'basketball' });
    assert.equal(out.result.options.length, 2);
  });

  it('widens to the parent and then the whole catalog when the category has too few', async () => {
    pim.handler = catalog([LEGACY]);
    await recommend({ productType: 'basketball' });
    const scopes = pim.requests.filter(r => r.tool === 'search_products').map(r => r.args.categories || []);
    assert.deepEqual(scopes, [['/basketball/balls'], ['/basketball'], []]);
  });

  it('filters by brand and colour, and prices only the matching variants', async () => {
    pim.handler = catalog([NIKE_TEE, UA_TEE]);
    const out = await recommend({ productType: 't-shirt', brand: 'Nike', color: 'navy' });
    assert.deepEqual(out.result.options.map(o => o.name), ['Nike Legend Tee']);
    const pricing = pim.requests.find(r => r.tool === 'get_pricing');
    assert.equal(pricing.args.option, 'navy');
  });

  it('says so when no product comes in the colour, instead of dropping it silently', async () => {
    pim.handler = catalog([NIKE_TEE, UA_TEE]);
    const out = await recommend({ productType: 't-shirt', brand: 'Nike', color: 'black' });
    assert.deepEqual(out.result.options.map(o => o.name), ['Nike Legend Tee']);
    assert.equal(out.result.filters.color, null);
    assert.ok(out.limitations.some(l => /comes in black/.test(l)));
  });

  it('stops on a search error instead of claiming a colour had nothing', async () => {
    const real = catalog([NIKE_TEE, UA_TEE]);
    pim.handler = (tool, args) => {
      if (tool === 'search_products' && args.color) throw new TypeError('fetch failed');
      return real(tool, args);
    };
    const out = await recommend({ productType: 't-shirt', brand: 'Nike', color: 'black' });
    assert.equal(out.status, 'not_found');
    assert.deepEqual(out.limitations, ['The ST1 PIM did not answer the search; try again in a moment.']);
    // No looser search ran after the failure
    assert.ok(pim.requests.filter(r => r.tool === 'search_products').every(r => r.args.color));
  });

  it('relaxes the brand, then both, saying so', async () => {
    pim.handler = catalog([NIKE_TEE, UA_TEE]);
    const brandOut = await recommend({ productType: 't-shirt', brand: 'Adidas' });
    assert.ok(brandOut.limitations.some(l => /No Adidas t-shirt/.test(l)));
    assert.equal(brandOut.result.filters.brand, null);
    const both = await recommend({ productType: 't-shirt', brand: 'Adidas', color: 'pink' });
    assert.ok(both.limitations.some(l => /none in pink/.test(l)));
    assert.equal(both.result.options.length, 2);
  });

  it('keeps options under a budget, or says nothing is under it', async () => {
    pim.handler = catalog([NIKE_TEE, UA_TEE]);
    const under = await recommend({ productType: 't-shirt', maxUnitPrice: 17 });
    assert.deepEqual(under.result.options.map(o => o.name), ['UA Tech Tee']);
    const none = await recommend({ productType: 't-shirt', maxUnitPrice: 5 });
    assert.equal(none.result.options.length, 2);
    assert.ok(none.limitations.some(l => /Nothing under \$5\.00/.test(l)));
  });

  it('takes every row from an older PIM without match, once each across scopes', async () => {
    const old = [LEGACY, PADS].map(p => ({ ...p, search: { ...p.search, match: undefined, score: undefined } }));
    pim.handler = catalog(old);
    const out = await recommend({ productType: 'basketball' });
    const codes = out.result.options.map(o => o.pimCode);
    assert.equal(new Set(codes).size, codes.length);
    assert.ok(codes.includes('PIM-00004'));
    // Reports the widest scope that added products (the pads came from the parent)
    assert.deepEqual(out.result.categories, ['/basketball']);
  });

  it('returns not found with a reason when nothing matches', async () => {
    pim.handler = catalog([PADS]);
    const out = await recommend({ productType: 'basketball' });
    assert.equal(out.status, 'not_found');
    assert.ok(out.limitations.some(l => /No basketball found/.test(l)));
  });

  it('turns options into one product tile each', async () => {
    pim.handler = catalog([LEGACY, BADEN]);
    const out = await recommend({ productType: 'basketball', quantity: 20 });
    const tiles = actions.st1PriceActionsFromRecommend(out);
    assert.equal(tiles.length, 2);
    assert.equal(tiles[0].type, 'st1_price');
    assert.equal(tiles[0].item.list, 54.95);
    assert.equal(tiles[0].item.quantity, 20);
    assert.equal(tiles[0].item.pimCode, 'PIM-00001');
    assert.equal(tiles[0].item.stockCounts.total, 2);
    assert.equal(tiles[1].item.list, null);
    assert.equal(tiles[1].item.approvalStatus, 'draft');
    assert.deepEqual(actions.st1PriceActionsFromRecommend({ status: 'not_found' }), []);
  });
});

describe('model view and price-list tiles', () => {
  it('shows the model fewer variants per product, the tile all of them', () => {
    const variants = Array.from({ length: 30 }, (_, i) => ({ sku: `V-${i}` }));
    const out = { result: { options: [{ name: 'A', variants, variantCount: 40 }] } };
    const view = actions.modelViewOfToolOutput('recommend_st1_products', out);
    assert.equal(view.result.options[0].variants.length, 12);
    assert.match(view.result.options[0].variantsShown, /12 of 30 \(40 in PIM\)/);
    assert.equal(out.result.options[0].variants.length, 30);
    assert.equal(actions.modelViewOfToolOutput('get_st1_customer', out), out);
  });

  it('puts competing dealer-list costs and close matches on a price-list tile', () => {
    const action = actions.st1PriceActionFromPricing({
      status: 'ok',
      result: {
        name: 'Steel Hurdle', sku: 'H-30', supplier: 'Gill', dataSource: 'price_list',
        cost: { amount: 41 }, customerPrice: { amount: 69 },
        vendorRates: [
          { supplier: 'BSN', sku: 'H-30B', cost: 39, best: true },
          { supplier: 'Gill', sku: 'H-30', cost: 41, best: false },
        ],
        matches: [
          { name: 'Steel Hurdle', sku: 'H-30', supplier: 'Gill', cost: 41 },
          { name: 'Steel Hurdle', sku: 'H-30B', supplier: 'BSN', cost: 39 },
        ],
      },
    });
    assert.deepEqual(action.item.vendors.map(v => [v.name, v.cost, v.cheapest]), [['BSN', 39, true], ['Gill', 41, false]]);
    assert.deepEqual(action.item.closeMatches, ['H-30B']);
  });
});
