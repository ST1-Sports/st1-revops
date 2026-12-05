/** The Scout product tile's figures (TODO_scout-product-recommend.md §4a). */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteBlockReason,
  quoteItemFor,
  rangeText,
  safeHref,
  variantsShownNote,
  statusTagOf,
  stockLine,
  tileFigures,
  variantLine,
} from './priceTile.js';

describe('rangeText', () => {
  it('shows one value, "from" when compact, or the full range', () => {
    assert.equal(rangeText({ min: 5, max: 5 }), '$5.00');
    assert.equal(rangeText({ min: 5, max: 7 }, { compact: true }), 'from $5.00');
    assert.equal(rangeText({ min: 5, max: 7 }), '$5.00–$7.00');
    assert.equal(rangeText(null), null);
  });
});

describe('tileFigures', () => {
  it('uses ranges over the variants for a product', () => {
    const fig = tileFigures({
      list: 54.95, listMax: 62, priceVaries: true, quantity: 20,
      costRange: { min: 41.2, max: 44.8 }, gmRange: { min: 24, max: 27.5 }, mapRange: null,
    });
    assert.equal(fig.b2b.compact, 'from $54.95');
    assert.equal(fig.b2b.full, '$54.95–$62.00');
    assert.equal(fig.total.full, '$1,099.00–$1,240.00');
    assert.equal(fig.cost.full, '$41.20–$44.80');
    assert.equal(fig.gm.full, '24%–27.5%');
    assert.equal(fig.map, null);
  });

  it('shows exact values for one variant, no total without a quantity', () => {
    const fig = tileFigures({ list: 10, cost: 8, marginPct: 20, map: 9.99 });
    assert.equal(fig.b2b.compact, '$10.00');
    assert.equal(fig.total, null);
    assert.equal(fig.gm.full, '20%');
    assert.equal(fig.map.full, '$9.99');
    assert.equal(tileFigures({ list: null }).b2b, null);
  });
});

describe('stock and labels', () => {
  it('counts sizes in stock, and never calls unknown stock in stock', () => {
    assert.deepEqual(stockLine({ stockCounts: { inStock: 8, total: 12 } }), { text: '8 of 12 in stock', tone: 'warn' });
    assert.deepEqual(stockLine({ stockCounts: { inStock: 2, total: 2 } }), { text: 'In stock', tone: 'good' });
    assert.equal(stockLine({ stockStatus: null }).text, 'Stock unknown');
    assert.equal(stockLine({ exactVariant: true, stockStatus: 'outofstock', stockCounts: { inStock: 0, total: 1 } }).text, 'Out of stock');
  });

  it('names the variant or counts them', () => {
    assert.equal(variantLine({ exactVariant: true, variantLabel: 'Black · XL', sku: 'T-1' }), 'Black · XL · T-1');
    assert.equal(variantLine({ stockCounts: { total: 12 } }), '12 variants');
    assert.equal(statusTagOf({ approvalStatus: 'in_review' }), 'In review');
    assert.equal(statusTagOf({ approvalStatus: 'approved' }), null);
  });
});

describe('quoting from a tile', () => {
  const item = { name: 'Ball', sku: 'B', list: 50, listMax: 60, priceVaries: true, cost: 30 };

  it('asks for a size when the price differs by size', () => {
    assert.match(quoteBlockReason(item), /Pick a size/);
    assert.equal(quoteBlockReason({ ...item, list: null }), 'No B2B price');
    assert.equal(quoteBlockReason({ ...item, priceVaries: false }), null);
  });

  it("quotes the picked variant's price, cost and SKU", () => {
    const variant = { sku: 'B-29', options: { Size: '29.5"' }, price: 60, cost: 35 };
    assert.equal(quoteBlockReason(item, variant), null);
    const q = quoteItemFor(item, variant);
    assert.equal(q.list, 60);
    assert.equal(q.cost, 35);
    assert.equal(q.sku, 'B-29');
    assert.equal(q.name, 'Ball — 29.5"');
    assert.equal(q.priceVaries, false);
    assert.match(quoteBlockReason(item, { ...variant, price: null }), /no B2B price/);
  });

  it("shows the picked variant's own figures, not the product's ranges", () => {
    const product = {
      ...item, quantity: 20, costRange: { min: 30, max: 35 }, gmRange: { min: 40, max: 45 },
      mapRange: { min: 45, max: 55 }, totalRange: { min: 1000, max: 1200 },
    };
    const fig = tileFigures(quoteItemFor(product, { sku: 'B-29', options: { Size: '29.5"' }, price: 60, cost: 35, gmPct: 41.7, map: 55 }));
    assert.equal(fig.cost.full, '$35.00');
    assert.equal(fig.gm.full, '41.7%');
    assert.equal(fig.map.full, '$55.00');
    assert.equal(fig.total.full, '$1,200.00');
  });
});

describe('links and variant counts', () => {
  it('allows only http(s) links', () => {
    assert.equal(safeHref('https://pim.test/products/1'), 'https://pim.test/products/1');
    assert.equal(safeHref('javascript:alert(1)'), null);
    assert.equal(safeHref(''), null);
  });

  it('says when not every variant is listed', () => {
    assert.match(variantsShownNote({ variants: [{}, {}], variantCount: 72 }), /Showing 2 of 72/);
    assert.equal(variantsShownNote({ variants: [{}, {}], variantCount: 2 }), null);
  });
});
