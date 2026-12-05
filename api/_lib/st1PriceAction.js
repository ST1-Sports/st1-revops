import { vendorRatesFor } from './priceSearch.js';

function vendorRatesFromPricing(p) {
  if (Array.isArray(p.vendorRates) && p.vendorRates.length) return p.vendorRates;
  // A PIM product's vendor costs are its own; other matches are different products
  if (p.dataSource === 'pim') return [];
  const winner = {
    name: p.name,
    sku: p.sku,
    brand: p.brand,
    cost: p.cost?.amount ?? p.cost ?? null,
    supplier: p.supplier,
  };
  return vendorRatesFor([winner, ...(p.matches || [])], winner);
}

/**
 * The product tile's PIM fields (TODO_scout-product-recommend.md §4a): links, image, tier,
 * status, stock, ranges over the variants in play, per-variant rows and vendor links.
 */
function pimTileFieldsOf(p) {
  if (p?.dataSource !== 'pim' && !p?.pimCode) return {};
  return {
    pimCode: p.pimCode || null,
    imageUrl: p.imageUrl || null,
    url: p.url || null,
    vendorUrl: p.vendorUrl || null,
    tier: p.tier || null,
    approvalStatus: p.approvalStatus || null,
    stockStatus: p.stockStatus || null,
    stockCounts: p.stockCounts || null,
    costRange: p.costRange || null,
    mapRange: p.mapRange || null,
    gmRange: p.gmRange || null,
    exactVariant: !!p.exactVariant,
    variantLabel: p.variantLabel || null,
    variantCount: p.variantCount ?? null,
    variants: Array.isArray(p.variants) ? p.variants.slice(0, 60) : [],
    notes: Array.isArray(p.notes) ? p.notes.slice(0, 6) : [],
    vendors: Array.isArray(p.vendors) ? p.vendors.slice(0, 6) : [],
  };
}

/**
 * A price-list (non-PIM) result on the tile: the competing dealer-list costs as vendors
 * and the other close matches, which the old card showed.
 */
function legacyTileFieldsOf(p) {
  if (p?.dataSource === 'pim' || p?.pimCode) return {};
  const rates = vendorRatesFromPricing(p).filter(r => r.cost != null).slice(0, 6);
  return {
    vendors: rates.length >= 2
      ? rates.map(r => ({ name: r.supplier || 'Price list', cost: r.cost, url: null, preferred: false, cheapest: !!r.best }))
      : [],
    closeMatches: (Array.isArray(p.matches) ? p.matches : [])
      .filter(m => m && (m.sku || m.name) && m.sku !== p.sku)
      .slice(0, 3)
      .map(m => m.sku || m.name),
  };
}

/** Compact Scout price-card payload from a get_st1_pricing tool result. */
export function st1PriceActionFromPricing(output) {
  const p = output?.result;
  if (!p || output?.status === 'not_found') return null;
  if (!p.name && !p.sku && p.cost?.amount == null && p.customerPrice?.amount == null) return null;
  const cost = p.cost?.amount ?? null;
  // PIM: the B2B price is the only selling price; no B2B price means no list price
  // (MSRP is reference only and must not reach the card or a quote lock).
  const list = p.dataSource === 'pim'
    ? (p.customerPrice?.amount ?? null)
    : (p.customerPrice?.amount ?? p.salePrice ?? p.regularPrice ?? null);
  return {
    type: 'st1_price',
    item: {
      name: p.name,
      sku: p.sku || null,
      brand: p.brand || null,
      supplier: p.supplier || null,
      cost,
      list,
      map: p.mapPrice ?? null,
      marginPct: p.marginPct ?? null,
      // Sizes / colors at different prices: `list` is the lowest ("from")
      priceVaries: !!p.priceVaries,
      listMax: p.priceVaries ? (p.priceRange?.max ?? null) : null,
      source: p.customerPrice?.source || p.cost?.source || 'ST1 PIM',
      ...pimTileFieldsOf(p),
      ...legacyTileFieldsOf(p),
    },
    matches: Array.isArray(p.matches) ? p.matches : [],
    vendorRates: vendorRatesFromPricing(p),
  };
}

/** One product tile per recommend_st1_products option, in the tool's order. */
export function st1PriceActionsFromRecommend(output) {
  if (output?.status === 'not_found') return [];
  const options = output?.result?.options;
  if (!Array.isArray(options)) return [];
  const quantity = output.result.quantity || null;
  return options.filter(o => o && (o.name || o.sku)).map(o => ({
    type: 'st1_price',
    item: {
      name: o.name,
      sku: o.sku || null,
      brand: o.brand || null,
      supplier: o.supplier || null,
      cost: o.cost ?? null,
      // B2B only: no B2B price means no list price (never MSRP / Team Store)
      list: o.b2bPrice ?? null,
      map: o.mapRange?.min ?? null,
      marginPct: o.gmRange && o.gmRange.min === o.gmRange.max ? o.gmRange.min : null,
      priceVaries: !!o.priceVaries,
      listMax: o.priceVaries ? (o.priceRange?.max ?? null) : null,
      quantity,
      totalRange: o.totalRange || null,
      source: 'ST1 PIM (B2B price)',
      dataSource: 'pim',
      ...pimTileFieldsOf({ ...o, dataSource: 'pim' }),
    },
    matches: [],
    vendorRates: [],
  }));
}

/** Tool cards win. Drop empty model echoes and the same SKU twice. */
export function mergeScoutActions(toolActions, proposedActions, parsedActions) {
  const parsed = (parsedActions || []).filter(a => a?.type !== 'st1_price' && a?.type !== 'edgar_quote');
  const seen = new Set();
  return [...(toolActions || []), ...(proposedActions || []), ...parsed].filter(a => {
    if (!a || typeof a !== 'object') return false;
    if (a.type === 'st1_price') {
      const item = a.item || {};
      if (!item.name && !item.sku && item.cost == null && item.list == null) return false;
      const key = `st1:${String(item.sku || item.name || '').toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  });
}

// Variants each product shows the model; the UI tile gets them all.
const MODEL_VARIANTS = 12;

/** A product row as the model sees it: at most MODEL_VARIANTS variants, and how many there are. */
function trimVariants(row) {
  if (!row || !Array.isArray(row.variants) || row.variants.length <= MODEL_VARIANTS) return row;
  return {
    ...row,
    variants: row.variants.slice(0, MODEL_VARIANTS),
    variantsShown: `${MODEL_VARIANTS} of ${row.variants.length}${row.variantCount > row.variants.length ? ` (${row.variantCount} in PIM)` : ''}`,
  };
}

/**
 * What a knowledge tool's result looks like to the model: pricing / recommend results
 * keep every field but list fewer variants per product, so five options with 60 sizes
 * each don't flood the context.
 */
export function modelViewOfToolOutput(name, output) {
  if (!output?.result || (name !== 'get_st1_pricing' && name !== 'recommend_st1_products')) return output;
  // Copies only: the UI tile is built from the untouched output
  const result = { ...trimVariants(output.result) };
  if (Array.isArray(result.options)) result.options = result.options.map(trimVariants);
  return { ...output, result };
}
