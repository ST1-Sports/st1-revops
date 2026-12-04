/**
 * ST1 PIM (Product HQ) — the catalog Scout (get_st1_pricing / get_st1_product)
 * and Edgar quote from.
 *
 * Reads go through the PIM's read-only MCP server (pimMcp.js): products,
 * sizes/colors, B2B selling price, our landed cost from the preferred vendor,
 * MSRP / MAP, stock and status notes (draft, in review, archived, below cost,
 * stock unknown). When the PIM is unconfigured, errors, times out, or has no
 * match, callers in ai-tools/sources.js fall back to the legacy PriceItem /
 * Supplier tables, so quoting never gets worse than it was before.
 *
 * Prices (decided with the PIM team, TODO_revops-mcp.md §5a): the selling
 * price is the PIM's B2B channel price only. With no B2B price, ourPrice is
 * null — Team Store / Web / MSRP are reference only, never the selling price.
 *
 * Rows are price-item-shaped (one per product) for rankPriceItems and the
 * Scout price card, with the product's variants alongside.
 */

import { callPimTool, isPimMcpConfigured, PIM_MCP_TIMEOUT_MS } from './pimMcp.js';
import { rankPriceItems } from './priceSearch.js';

export const PIM_SOURCE = 'ST1 PIM';
export const PIM_TIMEOUT_MS = PIM_MCP_TIMEOUT_MS;
// Upper bound for one whole lookup (search + pricing).
export const PIM_SEARCH_BUDGET_MS = 12_000;
// Products priced per search: each is one get_pricing call, run in parallel.
const PRICED_PER_SEARCH = 8;
const VARIANTS_PER_ROW = 20;

/** Kept for callers and tests from the sign-in era; MCP keys need no session. */
export function resetPimSessionCache() {}

/**
 * Product ids passed in by tools are PIM codes ("PIM-03326"), base SKUs or
 * variant SKUs. Only plain id characters are accepted — no slashes, dots-dot,
 * query/fragment, percent escapes, whitespace or control characters.
 */
export function isSafePimId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const id = String(value).trim();
  if (!id || id.length > 80) return false;
  if (id.includes('..')) return false;
  return /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(id);
}

export function isPimConfigured() {
  return isPimMcpConfigured();
}

export function numOrNull(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// PIM stock words → the catalog's stockStatus. "unknown" (the vendor sends no
// stock) stays null: never report it as in stock.
const STOCK_STATUS = {
  in_stock: 'instock',
  some_in_stock: 'instock',
  backorder: 'onbackorder',
  out_of_stock: 'outofstock',
  discontinued: 'outofstock',
};

function stockStatusOf(lines, fallback) {
  const words = lines.map(l => l.stock).filter(Boolean);
  if (words.includes('in_stock')) return 'instock';
  if (words.includes('backorder')) return 'onbackorder';
  if (words.length && words.every(w => w === 'out_of_stock' || w === 'discontinued')) return 'outofstock';
  return STOCK_STATUS[fallback] || null;
}

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

/**
 * One price-item row for a product from its search result and its get_pricing
 * lines. Cost and price come from one variant: the cheapest one with a B2B
 * price (else the first), so cost and price always match.
 */
export function mapPimProduct(product, lines = []) {
  const head = product || lines[0]?.product;
  if (!head || (!head.name && !head.sku)) return null;
  const priced = lines.filter(l => l.price?.each != null);
  const rep = [...priced].sort((a, b) => a.price.each - b.price.each)[0] || lines[0] || null;
  const prices = priced.map(l => l.price.each);
  const range = prices.length
    ? { min: Math.min(...prices), max: Math.max(...prices) }
    : head.b2bPrice || null;

  return {
    id: head.code || head.sku,
    dataSource: 'pim',
    pimCode: head.code || null,
    sku: head.sku || null,
    name: head.name || head.sku,
    brand: head.brand || null,
    category: head.category || null,
    unit: 'each',
    cost: numOrNull(rep?.cost?.landed),
    lastCost: numOrNull(rep?.cost?.landed),
    map: numOrNull(rep?.reference?.map),
    msrp: numOrNull(rep?.reference?.msrp),
    // B2B price only (null when PIM has none — never Team Store / MSRP)
    ourPrice: numOrNull(rep?.price?.each ?? (lines.length ? null : range?.min)),
    priceRange: range,
    priceSource: rep?.price?.source || (range ? 'b2b' : 'none'),
    teamStorePrice: numOrNull(rep?.reference?.teamStore),
    gmFloorPct: null,
    inventory: null,
    stockStatus: stockStatusOf(lines, head.stock),
    belowCost: lines.some(l => l.belowCost) || undefined,
    approvalStatus: head.approvalStatus || null,
    lifecycleStatus: head.lifecycleStatus || null,
    notes: uniq([...(head.notes || []), ...lines.flatMap(l => l.notes || [])]),
    url: head.url || null,
    imageUrl: head.image || null,
    description: null,
    supplier: {
      id: null,
      name: rep?.cost?.vendor || 'ST1 PIM',
    },
    otherVendorCosts: rep?.otherVendorCosts || [],
    variants: lines.slice(0, VARIANTS_PER_ROW).map(l => ({
      sku: l.sku,
      options: l.options || {},
      price: numOrNull(l.price?.each),
      cost: numOrNull(l.cost?.landed),
      stock: l.stock || null,
    })),
    updatedAt: null,
  };
}

/**
 * Catalog-card shape for get_st1_product / search_st1_knowledge / brand and
 * vendor lookups. Those tools only need product:read (or brand/vendor:read),
 * so dealer cost and MAP are deliberately left off — cost lives behind
 * pricing:read in get_st1_pricing.
 */
export function mapPimToCatalogProduct(item) {
  if (!item) return null;
  const price = item.ourPrice ?? null;
  // Cost lives behind pricing:read: notes that talk about cost stay off the catalog card
  const notes = (item.notes || []).filter(note => !/\bcost\b/i.test(note));
  return {
    id: item.id,
    name: item.name,
    sku: item.sku,
    slug: null,
    permalink: item.url || null,
    brand: item.brand,
    price,
    regularPrice: item.msrp ?? price,
    salePrice: item.ourPrice,
    onSale: false,
    stockStatus: item.stockStatus,
    inventory: item.inventory,
    shortDescription: item.description || null,
    imageUrl: item.imageUrl,
    categories: item.category ? [item.category] : [],
    tags: [],
    attributes: [],
    modifiedAt: item.updatedAt,
    supplier: item.supplier?.name || null,
    approvalStatus: item.approvalStatus || null,
    notes,
    dataSource: 'pim',
    source: {
      system: PIM_SOURCE,
      recordId: String(item.id),
    },
  };
}

export function mapPimSupplier(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim();
  if (!name) return null;
  return {
    id: String(raw.code ?? raw.id ?? name),
    name,
    category: null,
    rep: null,
    itemCount: numOrNull(raw.itemCount) || 0,
    notes: raw.active === false ? 'Inactive in the PIM' : null,
  };
}

function timeLeft(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    const err = new Error('ST1 PIM lookup ran out of time');
    err.code = 'pim_timeout';
    throw err;
  }
  return Math.min(PIM_TIMEOUT_MS, remaining);
}

/** get_pricing lines grouped into one row per product, in first-seen order. */
function rowsFromLines(lines) {
  const byProduct = new Map();
  for (const line of lines || []) {
    const key = line.product?.code || line.product?.sku || line.sku;
    if (!byProduct.has(key)) byProduct.set(key, []);
    byProduct.get(key).push(line);
  }
  return [...byProduct.values()].map(group => mapPimProduct(null, group)).filter(Boolean);
}

/**
 * Search rows best match first: the PIM returns every product that has all the
 * words (approved first, then by name), so they're ranked by text score here;
 * rows the ranker scores 0 keep the PIM's order after the scored ones.
 */
function rankSearchRows(products, q, sku) {
  const ranked = rankPriceItems(products, q, { sku });
  const position = new Map(ranked.map((row, i) => [row.item, i]));
  return products
    .map((p, i) => ({ p, key: position.has(p) ? position.get(p) : ranked.length + i }))
    .sort((a, b) => a.key - b.key)
    .map(row => row.p);
}

/**
 * Search the PIM and return price-item-shaped rows (cost / ourPrice / MAP /
 * stock / supplier / variants). A SKU or PIM code is looked up directly; text
 * is searched, ranked, and the best PRICED_PER_SEARCH products are priced and
 * returned. `priced: false` skips pricing (catalog cards don't show cost).
 * Throws when the PIM is unconfigured or unreachable; returns [] when it
 * answered but had nothing.
 */
export async function searchPimProducts({ query, sku, productId, limit = 25, priced = true } = {}) {
  if (!isPimConfigured()) {
    const err = new Error('ST1 PIM is not configured (PIM_MCP_URL / PIM_MCP_KEY).');
    err.code = 'pim_not_configured';
    throw err;
  }
  const q = String(query || sku || '').trim();
  const deadline = Date.now() + PIM_SEARCH_BUDGET_MS;

  let ref = null;
  if (productId != null && productId !== '') {
    if (isSafePimId(productId)) ref = String(productId).trim();
    else console.warn('[pim] ignoring unsafe productId');
  }
  const direct = ref || (sku && isSafePimId(sku) ? String(sku).trim() : null);
  if (direct) {
    const pricing = await callPimTool('get_pricing', { skus: [direct] }, { timeoutMs: timeLeft(deadline) });
    const rows = rowsFromLines(pricing?.lines);
    if (rows.length || ref) return rows;
  }
  if (q.length < 2) return [];

  const take = Math.max(5, Math.min(20, Number(limit) || 20));
  const found = await callPimTool('search_products', { query: q, limit: take }, { timeoutMs: timeLeft(deadline) });
  const products = found?.products || [];
  if (!products.length) return [];

  const ranked = rankSearchRows(products, q, sku);
  if (!priced) return ranked.map(p => mapPimProduct(p, [])).filter(Boolean);

  // Only priced rows are returned, so no row claims "no dealer cost" just for not being priced
  const toPrice = ranked.slice(0, PRICED_PER_SEARCH);
  const pricing = await Promise.all(toPrice.map(async p => {
    try {
      return await callPimTool('get_pricing', { skus: [p.sku] }, { timeoutMs: timeLeft(deadline) });
    } catch {
      return null;
    }
  }));
  return toPrice
    .map((p, i) => mapPimProduct(p, pricing[i]?.lines || []))
    .filter(Boolean);
}

/** PIM vendors; inactive ones are left out unless includeInactive. */
export async function listPimSuppliers({ query = '', limit = 40, includeInactive = false } = {}) {
  if (!isPimConfigured()) {
    const err = new Error('ST1 PIM is not configured (PIM_MCP_URL / PIM_MCP_KEY).');
    err.code = 'pim_not_configured';
    throw err;
  }
  const q = String(query || '').trim();
  const data = await callPimTool('list_vendors', q ? { query: q } : {});
  const rows = (data?.vendors || [])
    .filter(v => includeInactive || v.active !== false)
    .map(mapPimSupplier)
    .filter(Boolean);
  return rows.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
}
