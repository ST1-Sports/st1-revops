/**
 * Product-type recommendations (TODO_scout-product-recommend.md §4, §7): the
 * recommend_st1_products tool (one whole-catalog search with the rep's request, the PIM's
 * Jev check, variety before pricing, batched pricing, out-of-stock rule, relaxed colour /
 * brand) and its tiles.
 *
 * No network and no database: the PIM MCP endpoint is mocked (pimMcp.mock.js) and
 * globalThis.prisma is a stub.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { configurePimMcp, installPimMcpFetch, pimProduct } from './pimMcp.mock.js';
import { resetPimMcpCircuit } from './pimMcp.js';
import { familyKeyOf, pickVaried } from './recommendPick.js';

globalThis.prisma = {
  priceItem: { findMany: async () => [] },
  supplier: { findMany: async () => [] },
  product: { findMany: async () => [] },
};

const mcp = installPimMcpFetch();
const pim = mcp.state;

/**
 * A PIM fixture with its search row's ranking fields. `yes` is what the PIM's Jev check
 * would say for it (dropped under 0.4 when the search carries a request).
 */
function fixture(opts, { match = 'type', score = 40, colors = ['Black'], yes = 0.95, variantCount } = {}) {
  const p = pimProduct(opts);
  p.search = { ...p.search, match, score, colors, variantCount: variantCount ?? p.lines.length };
  p.yes = yes;
  return p;
}

const LEGACY = fixture({ code: 'PIM-00001', sku: 'B-1', name: 'Spalding Legacy TF-1000 Basketball', brand: 'Spalding', b2b: 54.95, cost: 41.2, stock: 'in_stock', sizes: ['29.5"', '28.5"'] });
const ZEBRA = fixture({ code: 'PIM-00002', sku: 'B-2', name: 'Zebra Pro Game Ball', brand: 'Zebra', b2b: 30, cost: 20, stock: 'out_of_stock' }, { match: 'category', score: 30 });
const BADEN = fixture({ code: 'PIM-00003', sku: 'B-3', name: 'Baden Elite Basketball', brand: 'Baden', b2b: null, cost: 18, approvalStatus: 'draft' });
const UA_SHORT = fixture({ code: 'PIM-00004', sku: 'U-1', name: 'Under Armour 3-Pad Short Basketball', brand: 'Under Armour', b2b: 40, cost: 25, stock: 'in_stock' }, { yes: 0.04 });
const MACGREGOR = fixture({ code: 'PIM-00005', sku: 'M-1', name: 'MacGregor X100 Intermediate Basketball 28.5 in.', brand: 'MacGregor', b2b: 20, cost: 12 }, { match: 'word', score: 15, yes: 0.99 });
const NIKE_TEE = fixture({ code: 'PIM-00010', sku: 'T-1', name: 'Nike Legend Tee', brand: 'Nike', b2b: 18, cost: 11, stock: 'in_stock' }, { colors: ['Navy'] });
const UA_TEE = fixture({ code: 'PIM-00011', sku: 'T-2', name: 'UA Tech Tee', brand: 'Under Armour', b2b: 16, cost: 10 }, { colors: ['Black'] });

/**
 * A PIM answering like search_products / get_pricing: filters by colour / brand; with a
 * request it drops products under 0.4 and puts `fit` on the rest; pricing stops at 60
 * variants a call (truncated).
 */
function catalog(products, { checks = true } = {}) {
  return (tool, args) => {
    if (tool === 'search_products') {
      const hits = products.filter(p => {
        const s = p.search;
        if (args.color && !s.colors.some(c => c.toLowerCase().includes(args.color.toLowerCase()))) return false;
        if (args.brand && !String(s.brand || '').toLowerCase().includes(args.brand.toLowerCase())) return false;
        if (args.request && checks && p.yes < 0.4) return false;
        return true;
      }).sort((a, b) => b.search.score - a.search.score);
      return {
        total: hits.length,
        shown: hits.length,
        products: hits.map(p => (args.request && checks ? { ...p.search, fit: p.yes } : p.search)),
      };
    }
    if (tool === 'get_pricing') {
      const refs = (args.skus || []).map(String);
      const all = refs.flatMap(ref => products.find(p => p.search.code === ref)?.lines || []);
      return { lines: all.slice(0, 60), truncated: all.length > 60 ? `Showing 60 of ${all.length}` : undefined };
    }
    throw new Error(`unexpected tool ${tool}`);
  };
}

let registry;
let actions;

before(async () => {
  registry = await import('./ai-tools/registry.js');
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
});

const recommend = input => registry.invokeTool(
  registry.getTool('recommend_st1_products'),
  input,
  { scopes: new Set(['pricing:read']) },
);

describe('recommend_st1_products', () => {
  it('searches the whole catalog once with the request; the PIM check leaves the garment out', async () => {
    pim.handler = catalog([LEGACY, ZEBRA, BADEN, UA_SHORT]);
    const out = await recommend({ productType: 'basketball', request: 'I need 20 basketballs', quantity: 20 });
    assert.equal(out.status, 'ok');
    const searches = pim.requests.filter(r => r.tool === 'search_products');
    assert.equal(searches.length, 1);
    assert.equal(searches[0].args.request, 'I need 20 basketballs');
    assert.equal(searches[0].args.query, 'basketball');
    assert.equal(searches[0].args.preferB2b, true);
    assert.equal(searches[0].args.categories, undefined);
    assert.ok(!pim.requests.some(r => r.tool === 'list_categories'));
    const names = out.result.options.map(o => o.name);
    assert.ok(!names.includes('Under Armour 3-Pad Short Basketball'));
    // Zebra is out of stock and 2+ others remain: left out
    assert.deepEqual(names, ['Spalding Legacy TF-1000 Basketball', 'Baden Elite Basketball']);
    assert.equal(out.result.checked, true);
    assert.deepEqual(out.result.options[0].totalRange, { min: 1099, max: 1099 });
    assert.ok(out.limitations.some(l => /no selling price/.test(l)));
  });

  it('keeps a product the PIM checked even when its name matched only as a word', async () => {
    pim.handler = catalog([LEGACY, MACGREGOR]);
    const out = await recommend({ productType: 'basketball', request: 'basketballs' });
    assert.deepEqual(out.result.options.map(o => o.name).sort(), [MACGREGOR.search.name, LEGACY.search.name].sort());
  });

  it('sends a relaxed search a request without the relaxed words', async () => {
    pim.handler = catalog([NIKE_TEE, UA_TEE]);
    const out = await recommend({ productType: 't-shirt', brand: 'Nike', color: 'black', request: 'I need black Nike t-shirts' });
    const requests = pim.requests.filter(r => r.tool === 'search_products').map(r => r.args.request);
    assert.equal(requests[0], 'I need black Nike t-shirts');
    assert.equal(requests[1], 'Nike t-shirt');
    assert.deepEqual(out.result.options.map(o => o.name), ['Nike Legend Tee']);
  });

  it('trusts checked rows and name-matches unchecked ones in the same answer, once per code', async () => {
    pim.handler = (tool, args) => {
      if (tool === 'search_products') {
        return {
          total: 3,
          shown: 3,
          products: [
            { ...MACGREGOR.search, fit: 0.99 },
            { ...MACGREGOR.search, fit: 0.99 },
            { ...UA_SHORT.search, match: 'word', fit: null },
            LEGACY.search,
          ],
        };
      }
      return catalog([LEGACY, MACGREGOR, UA_SHORT])(tool, args);
    };
    const out = await recommend({ productType: 'basketball', request: 'basketballs' });
    const codes = out.result.options.map(o => o.pimCode);
    assert.deepEqual(codes.sort(), ['PIM-00001', 'PIM-00005']);
  });

  it('builds the request from the parts when Scout gave none', async () => {
    pim.handler = catalog([NIKE_TEE]);
    await recommend({ productType: 't-shirt', brand: 'Nike', color: 'navy' });
    assert.equal(pim.requests.find(r => r.tool === 'search_products').args.request, 'navy Nike t-shirt');
  });

  it('falls back to the name match and says so when the PIM could not check', async () => {
    pim.handler = catalog([LEGACY, UA_SHORT, { ...MACGREGOR }], { checks: false });
    const out = await recommend({ productType: 'basketball', request: 'basketballs' });
    // Unchecked: "word" matches are left out as before, the garment (type by name) stays
    assert.ok(!out.result.options.some(o => o.name === MACGREGOR.search.name));
    assert.equal(out.result.checked, false);
    assert.ok(out.limitations.some(l => /could not be checked/.test(l)));
  });

  it('keeps out-of-stock options when fewer than 2 would remain', async () => {
    pim.handler = catalog([LEGACY, ZEBRA]);
    const out = await recommend({ productType: 'basketball' });
    assert.equal(out.result.options.length, 2);
  });

  it('prices a varied set: 2 per brand, 1 per product family', async () => {
    const champro = ['Apex', 'Dura-Grip 230', 'Dura-Grip 230 - Orange', 'Hustle (BB927.5)', 'Hustle (BB928.5)', 'Prime']
      .map((n, i) => fixture({ code: `PIM-1000${i}`, sku: `C-${i}`, name: `Champro ${n} Basketball`, brand: 'Champro', b2b: 20, cost: 10, stock: 'in_stock' }, { score: 58 }));
    const others = ['Baden', 'Molten', 'Wilson'].map((b, i) => fixture({ code: `PIM-2000${i}`, sku: `O-${i}`, name: `${b} Game Basketball`, brand: b, b2b: 30, cost: 15 }, { score: 53 }));
    pim.handler = catalog([...champro, ...others]);
    const out = await recommend({ productType: 'basketball', request: 'basketballs' });
    const brands = out.result.options.map(o => o.brand);
    assert.equal(brands.filter(b => b === 'Champro').length, 2);
    assert.deepEqual(new Set(brands), new Set(['Champro', 'Baden', 'Molten', 'Wilson']));
    const priced = pim.requests.filter(r => r.tool === 'get_pricing').flatMap(r => r.args.skus);
    assert.equal(priced.length, 8);
  });

  it('prices products with many sizes in batches of at most 60 variants, dropping none', async () => {
    const shoes = Array.from({ length: 8 }, (_, i) => fixture(
      { code: `PIM-3000${i}`, sku: `S-${i}`, name: `Brand${i} Shoe ${i}`, brand: `Brand${i}`, b2b: 70, cost: 50, stock: 'in_stock', sizes: Array.from({ length: 16 }, (_, k) => String(6 + k / 2)) },
    ));
    pim.handler = catalog(shoes);
    const out = await recommend({ productType: 'shoe', request: 'shoes' });
    const calls = pim.requests.filter(r => r.tool === 'get_pricing');
    // 16 variants each: 3 per call
    assert.deepEqual(calls.map(c => c.args.skus.length), [3, 3, 2]);
    assert.equal(out.result.options.length, 5);
  });

  it('filters by brand and colour, and prices only the matching variants', async () => {
    pim.handler = catalog([NIKE_TEE, UA_TEE]);
    const out = await recommend({ productType: 't-shirt', brand: 'Nike', color: 'navy' });
    assert.deepEqual(out.result.options.map(o => o.name), ['Nike Legend Tee']);
    assert.equal(pim.requests.find(r => r.tool === 'get_pricing').args.option, 'navy');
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

  it('returns not found with a reason when nothing matches', async () => {
    pim.handler = catalog([UA_SHORT]);
    const out = await recommend({ productType: 'basketball', request: 'basketballs' });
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

describe('variety', () => {
  it('treats colours, sizes and variant suffixes as one family; model numbers as different', () => {
    assert.equal(familyKeyOf('Champro Dura-Grip 230 Basketball - Orange', 'Champro'), familyKeyOf('Champro Dura-Grip 230 Basketball', 'Champro'));
    assert.equal(familyKeyOf('Champro Hustle Basketball (BB927.5)', 'Champro'), familyKeyOf('Champro Hustle Basketball (BB928.5)', 'Champro'));
    assert.equal(familyKeyOf('MacGregor X500 Intermediate Basketball - 28.5 in', 'MacGregor'), familyKeyOf('MacGregor X500 Basketball', 'MacGregor'));
    assert.notEqual(familyKeyOf('MacGregor X500 Basketball', 'MacGregor'), familyKeyOf('MacGregor X6000 Basketball', 'MacGregor'));
  });

  it('keeps models after a brand dash, versions apart, and treats colour pairs as colours', () => {
    assert.notEqual(familyKeyOf('Under Armour - Tech Tee', 'Under Armour'), familyKeyOf('Under Armour - Rival Hoodie', 'Under Armour'));
    assert.notEqual(familyKeyOf('Brooks Ghost 2.0 Shoe', 'Brooks'), familyKeyOf('Brooks Ghost 3.0 Shoe', 'Brooks'));
    assert.equal(familyKeyOf('Nike Tee Royal-Blue', 'Nike'), familyKeyOf('Nike Tee', 'Nike'));
    assert.equal(familyKeyOf('Men’s Tee', null), familyKeyOf("Men's Tee", null));
  });

  it('does not put rows without a brand under one brand limit', () => {
    const rows = ['X Ball', 'Y Ball', 'Z Ball'].map(name => ({ name, brand: null }));
    assert.equal(pickVaried(rows, { count: 3 }).length, 3);
    assert.deepEqual(pickVaried(rows, { count: 3, perBrand: 1 }).map(r => r.name), ['X Ball', 'Y Ball', 'Z Ball']);
  });

  it('adds same-family duplicates only up to fillAnyUpTo', () => {
    const rows = ['Pro Ball', 'Pro Ball - Orange', 'Pro Ball - Red'].map(name => ({ name, brand: 'A' }));
    assert.equal(pickVaried(rows, { count: 8 }).length, 3);
    assert.equal(pickVaried(rows, { count: 8, fillAnyUpTo: 2 }).length, 2);
  });

  it('fills up past the brand limit only when there are not enough others', () => {
    const rows = ['A1', 'A2', 'A3', 'B1'].map(n => ({ name: `${n} Ball`, brand: n[0] }));
    assert.deepEqual(pickVaried(rows, { count: 3 }).map(r => r.name), ['A1 Ball', 'A2 Ball', 'B1 Ball']);
    assert.deepEqual(pickVaried(rows, { count: 4 }).map(r => r.name), ['A1 Ball', 'A2 Ball', 'B1 Ball', 'A3 Ball']);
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

describe('Scout prompt (api/agent.js)', () => {
  const prompt = readFileSync(new URL('../agent.js', import.meta.url), 'utf8');

  it('passes the request, and a quantity only when this message gives one', () => {
    assert.match(prompt, /request = their message in their own words/);
    assert.match(prompt, /Pass quantity only when this message gives a number/);
    assert.match(prompt, /Never carry one over from memory or an earlier question/);
  });

  it('lists only the tool\'s options, sales history only as a separate note', () => {
    assert.match(prompt, /List only the products in options\[\]/);
    assert.match(prompt, /never as an option/);
  });
});
