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
// Upper bound for one whole lookup (search + pricing).
export const PIM_SEARCH_BUDGET_MS = 12_000;
// Products priced per search: each is one get_pricing call, run in parallel.
const PRICED_PER_SEARCH = 8;
// Variants one get_pricing call returns at most (the PIM's MCP_MAX_VARIANTS)
export const PIM_PRICING_MAX_VARIANTS = 60;
// A search the PIM checks against the request (Jev, up to 1,000 questions, its own 4 s
// budget) may take longer than an ordinary call: it gets up to this, and its timeout never
// marks the PIM down for the other tools.
export const PIM_CHECKED_SEARCH_MS = 15_000;
// get_pricing returns at most 60 variants a call, so a row never has more
const VARIANTS_PER_ROW = 60;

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
  some_in_stock: 'some_in_stock',
  backorder: 'onbackorder',
  out_of_stock: 'outofstock',
  discontinued: 'outofstock',
};

function stockStatusOf(lines, fallback) {
  const words = lines.map(l => l.stock).filter(Boolean);
  if (words.includes('in_stock')) return words.every(w => w === 'in_stock') ? 'instock' : 'some_in_stock';
  if (words.includes('backorder')) return 'onbackorder';
  if (words.length && words.every(w => w === 'out_of_stock' || w === 'discontinued')) return 'outofstock';
  return STOCK_STATUS[fallback] || null;
}

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

function rangeOfNums(values) {
  const set = values.filter(v => v != null && Number.isFinite(v));
  if (!set.length) return null;
  return { min: Math.min(...set), max: Math.max(...set) };
}

/** Margin % of each variant: its own B2B price against its own cost (never mixed). */
function gmPctOf(price, cost) {
  if (price == null || cost == null || !(price > 0)) return null;
  return Math.round(((price - cost) / price) * 1000) / 10;
}

/** "Black · XL" from a variant's options. */
export function optionLabelOf(options) {
  return Object.values(options || {}).filter(Boolean).join(' · ');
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
    // Sizes / colors at different B2B prices: one price can't be quoted for all of them
    priceVaries: !!range && range.min !== range.max,
    // Ranges over the variants in play (all active ones, or those a colour / size filter
    // kept): one value when they're all the same. GM is per variant, never min price vs max cost.
    costRange: rangeOfNums(lines.map(l => numOrNull(l.cost?.landed))),
    mapRange: rangeOfNums(lines.map(l => numOrNull(l.reference?.map))),
    gmRange: rangeOfNums(lines.map(l => gmPctOf(numOrNull(l.price?.each), numOrNull(l.cost?.landed)))),
    stockCounts: lines.length
      ? { inStock: lines.filter(l => l.stock === 'in_stock').length, total: lines.length }
      : null,
    // Priced for one variant only (a variant SKU, or a filter left one): exact values
    exactVariant: lines.length === 1,
    // All active variants the PIM has (rows list at most 60)
    variantCount: numOrNull(head.variantCount) ?? (lines.length || null),
    variantLabel: lines.length === 1 ? optionLabelOf(lines[0].options) : null,
    tier: head.tier || null,
    categoryPath: head.categoryPath || null,
    b2bEnabled: head.b2bEnabled ?? null,
    priceSource: rep?.price?.source || (range ? 'b2b' : 'none'),
    teamStorePrice: numOrNull(rep?.reference?.teamStore),
    gmFloorPct: null,
    inventory: null,
    stockStatus: stockStatusOf(lines, head.stock),
    belowCost: lines.some(l => l.belowCost) || undefined,
    approvalStatus: head.approvalStatus || null,
    lifecycleStatus: head.lifecycleStatus || null,
    archived: head.archived || null,
    notes: uniq([...(head.notes || []), ...lines.flatMap(l => l.notes || [])]),
    url: head.url || null,
    imageUrl: head.image || head.images?.[0] || lines.find(l => l.product?.image)?.product?.image || null,
    // The cost-source item's page on the vendor's site, when the PIM has one
    vendorUrl: rep?.cost?.vendorUrl || null,
    description: null,
    supplier: {
      id: null,
      name: rep?.cost?.vendor || 'ST1 PIM',
    },
    // false when the PIM had no preferred vendor with a cost and took the cheapest
    costPreferred: rep?.cost ? rep.cost.preferred !== false : null,
    otherVendorCosts: rep?.otherVendorCosts || [],
    variants: lines.slice(0, VARIANTS_PER_ROW).map(l => ({
      sku: l.sku,
      options: l.options || {},
      price: numOrNull(l.price?.each),
      cost: numOrNull(l.cost?.landed),
      map: numOrNull(l.reference?.map),
      gmPct: gmPctOf(numOrNull(l.price?.each), numOrNull(l.cost?.landed)),
      stock: l.stock || null,
    })),
    updatedAt: null,
  };
}

/**
 * What the Scout product tile shows for a PIM row (TODO_scout-product-recommend.md §4a):
 * links, image, tier, status, stock, ranges over the variants in play and every vendor's
 * cost with its link. Cost is in here: only for pricing:read tools.
 */
export function pimCardFieldsOf(row) {
  if (!row) return {};
  const vendors = [];
  if (row.cost != null) {
    vendors.push({ name: row.supplier?.name || PIM_SOURCE, cost: row.cost, url: row.vendorUrl || null, preferred: row.costPreferred !== false });
  }
  for (const other of row.otherVendorCosts || []) {
    const cost = numOrNull(other.landed);
    if (other.discontinued || cost == null) continue;
    vendors.push({ name: other.vendor, cost, url: other.vendorUrl || null, preferred: false });
  }
  const cheapest = vendors.reduce((best, v, i) => (best < 0 || v.cost < vendors[best].cost ? i : best), -1);
  return {
    pimCode: row.pimCode || null,
    imageUrl: row.imageUrl || null,
    url: row.url || null,
    vendorUrl: row.vendorUrl || null,
    tier: row.tier || null,
    approvalStatus: row.approvalStatus || null,
    stockStatus: row.stockStatus || null,
    stockCounts: row.stockCounts || null,
    priceRange: row.priceRange || null,
    priceVaries: !!row.priceVaries,
    costRange: row.costRange || null,
    mapRange: row.mapRange || null,
    gmRange: row.gmRange || null,
    exactVariant: !!row.exactVariant,
    variantLabel: row.variantLabel || null,
    variantCount: row.variantCount ?? null,
    variants: row.variants || [],
    notes: row.notes || [],
    vendors: vendors.map((v, i) => ({ ...v, cheapest: vendors.length > 1 && i === cheapest })),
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
  return Math.min(PIM_MCP_TIMEOUT_MS, remaining);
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
 * Search rows best match first, with their text score: the PIM returns every
 * product that has all the words (approved first, then by name), so they're
 * ranked here; rows the ranker scores 0 keep the PIM's order after the others.
 */
function rankSearchRows(products, q, sku) {
  const ranked = rankPriceItems(products, q, { sku });
  const scored = new Map(ranked.map((row, i) => [row.item, { i, score: row.score }]));
  return products
    .map((p, i) => ({
      p,
      key: scored.has(p) ? scored.get(p).i : ranked.length + i,
      score: scored.get(p)?.score ?? 0,
    }))
    .sort((a, b) => a.key - b.key)
    .map(({ p, score }) => ({ p, score }));
}

/** Words search_products dropped, minus a leading quantity ("15 spalding …"). */
function ignoredWordsOf(found, q) {
  const first = String(q).trim().split(/\s+/)[0];
  return (found?.ignoredWords || []).filter(w => !(/^\d+$/.test(w) && w === first));
}

/**
 * Products grouped into get_pricing calls of at most `max` variants each (by the search
 * row's variantCount; unknown counts as 1). A product with more variants than that gets a
 * call of its own.
 */
export function pricingBatchesOf(products, max = PIM_PRICING_MAX_VARIANTS) {
  const batches = [];
  let current = [];
  let size = 0;
  for (const p of products) {
    const n = Math.max(1, numOrNull(p.variantCount) || 1);
    if (current.length && size + n > max) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(p);
    size += n;
  }
  if (current.length) batches.push(current);
  return batches;
}

/**
 * get_pricing lines per PIM code (by PIM code: unique, and never another product's variant
 * SKU). Products go in batches of at most 60 variants (the PIM's cap per call), all at
 * once, so a product with many sizes is never cut off. Only when a batch comes back
 * truncated (a variant count was off) are its cut product and the ones after it asked for
 * once more, each on its own; a single product's truncated answer keeps its first 60
 * variants. A product with no lines for the option ("black XL") or a failed call is not
 * retried. Products whose pricing never comes back are simply missing from the map.
 */
async function priceProducts(products, deadline, option) {
  const linesByCode = new Map();
  /** Asks for a batch; returns the codes worth asking again (cut off by truncation). */
  const ask = async (batch) => {
    const codes = batch.map(p => p.code);
    let pricing;
    try {
      const args = option ? { skus: codes, option } : { skus: codes };
      pricing = await callPimTool('get_pricing', args, { timeoutMs: timeLeft(deadline) });
    } catch {
      return [];
    }
    const got = new Map();
    const lines = pricing?.lines || [];
    for (const line of lines) {
      const code = line.product?.code;
      if (!code || !codes.includes(code)) continue;
      if (!got.has(code)) got.set(code, []);
      got.get(code).push(line);
    }
    let retry = [];
    if (pricing?.truncated && codes.length > 1) {
      const cut = lines[lines.length - 1]?.product?.code;
      if (cut) got.delete(cut);
      const from = cut ? codes.indexOf(cut) : codes.length;
      retry = codes.slice(Math.max(0, from)).filter(code => !got.has(code));
    }
    for (const [code, list] of got) linesByCode.set(code, list);
    return retry;
  };
  const withCode = [...new Map(products.filter(p => p.code).map(p => [p.code, p])).values()];
  const again = (await Promise.all(pricingBatchesOf(withCode).map(ask))).flat();
  if (again.length) await Promise.all(again.map(code => ask([{ code }])));
  return linesByCode;
}

function requirePim() {
  if (!isPimConfigured()) {
    const err = new Error('ST1 PIM is not configured (PIM_MCP_URL / PIM_MCP_KEY).');
    err.code = 'pim_not_configured';
    throw err;
  }
}

/** search_products filters, only the ones set. */
function searchFiltersOf({ categories, color, size, brand, preferB2b, request } = {}) {
  const out = {};
  const paths = (categories || []).map(c => String(c || '').trim()).filter(Boolean).slice(0, 10);
  if (paths.length) out.categories = paths;
  if (color && String(color).trim()) out.color = String(color).trim().slice(0, 60);
  if (size && String(size).trim()) out.size = String(size).trim().slice(0, 30);
  if (brand && String(brand).trim()) out.brand = String(brand).trim().slice(0, 100);
  if (preferB2b) out.preferB2b = true;
  // The PIM checks each match against the rep's request (Jev) and leaves out the misfits
  if (request && String(request).trim()) out.request = String(request).trim().slice(0, 200);
  return out;
}

/** The get_pricing option filter for a colour / size: "black XL". */
export function pricingOptionOf({ color, size } = {}) {
  const words = [color, size].map(v => String(v || '').trim()).filter(Boolean);
  return words.length ? words.join(' ').slice(0, 100) : undefined;
}

/**
 * Search rows best match first, with a score. The PIM ranks by relevance (rows carry
 * `match` / `score`): its order is kept, and a "partial" match (the word only inside a
 * longer word or a code) scores 0 so callers can tell a weak match. An older PIM without
 * ranking: ranked here by shared words.
 */
function orderedSearchRows(products, q, sku) {
  if (products.some(p => p && p.match !== undefined)) {
    return products.map(p => ({ p, score: !p.match || p.match === 'partial' ? 0 : (numOrNull(p.score) ?? 1) }));
  }
  return rankSearchRows(products, q, sku);
}

/**
 * One search_products call, ranked: { rows: [{ p, score }], ignored, total }. Rows are the
 * PIM's raw search results; price them with pricePimSearchRows.
 */
export async function searchPimRanked({ query, sku, limit = 20, deadline, ...filters } = {}) {
  requirePim();
  const q = String(query || sku || '').trim();
  const end = deadline || Date.now() + PIM_SEARCH_BUDGET_MS;
  const take = Math.max(5, Math.min(20, Number(limit) || 20));
  const args = { query: q, limit: take, ...searchFiltersOf(filters) };
  const checked = !!args.request;
  const found = await callPimTool('search_products', args, checked
    ? { timeoutMs: Math.min(PIM_CHECKED_SEARCH_MS, Math.max(timeLeft(end), end - Date.now())), timeoutMarksDown: false }
    : { timeoutMs: timeLeft(end) });
  const products = (found?.products || []).filter(Boolean);
  return {
    rows: products.length ? orderedSearchRows(products, q, sku) : [],
    ignored: ignoredWordsOf(found, q),
    total: numOrNull(found?.total) ?? products.length,
  };
}

/**
 * Prices ranked search rows in one batched call (by PIM code) and maps them; a product
 * whose pricing never comes back is left out, so no row goes without its cost. `option`
 * limits pricing to the variants with that colour / size.
 */
export async function pricePimSearchRows(rows, { ignored = [], option, deadline } = {}) {
  const end = deadline || Date.now() + PIM_SEARCH_BUDGET_MS;
  const linesByCode = await priceProducts(rows.map(({ p }) => p), end, option);
  return rows
    .filter(({ p }) => linesByCode.has(p.code))
    .map(({ p, score }) => tagSearchRow(mapPimProduct(p, linesByCode.get(p.code)), p, score, ignored))
    .filter(Boolean);
}

function tagSearchRow(row, p, score, ignored) {
  return row && Object.assign(row, { matchScore: score, pimMatch: p.match || null, pimIgnoredWords: ignored });
}

/**
 * Search the PIM and return price-item-shaped rows (cost / ourPrice / MAP /
 * stock / supplier / variants). A SKU or PIM code is looked up directly; text
 * is searched, ranked, and the best PRICED_PER_SEARCH products are priced in
 * one call and returned (a product whose pricing fails is left out, so no row
 * goes without its cost). Search rows carry `matchScore`, `pimMatch` and
 * `pimIgnoredWords` so callers can tell a weak match. `priced: false` (catalog
 * cards) prices nothing. Optional filters (categories, color, size, brand,
 * preferB2b) go to the PIM's search; a colour / size also narrows pricing.
 * Throws when the PIM is unconfigured or unreachable; returns [] when it
 * answered but had nothing.
 */
export async function searchPimProducts({ query, sku, productId, limit = 25, priced = true, ...filters } = {}) {
  requirePim();
  const q = String(query || sku || '').trim();
  const deadline = Date.now() + PIM_SEARCH_BUDGET_MS;

  let ref = null;
  if (productId != null && productId !== '') {
    if (isSafePimId(productId)) ref = String(productId).trim();
    else console.warn('[pim] ignoring unsafe productId');
  }
  const direct = ref || (sku && isSafePimId(sku) ? String(sku).trim() : null);
  if (direct) {
    if (priced) {
      const pricing = await callPimTool('get_pricing', { skus: [direct] }, { timeoutMs: timeLeft(deadline) });
      const rows = rowsFromLines(pricing?.lines);
      if (rows.length || ref) return rows;
    } else {
      const product = await callPimTool('get_product', { ref: direct }, { timeoutMs: timeLeft(deadline) });
      if (product && !product.notFound) return [mapPimProduct(product, [])].filter(Boolean);
      if (ref) return [];
    }
  }
  if (q.length < 2) return [];

  const { rows: ranked, ignored } = await searchPimRanked({ query: q, sku, limit, deadline, ...filters });
  if (!ranked.length) return [];
  if (!priced) return ranked.map(({ p, score }) => tagSearchRow(mapPimProduct(p, []), p, score, ignored)).filter(Boolean);
  return pricePimSearchRows(ranked.slice(0, PRICED_PER_SEARCH), {
    ignored,
    option: pricingOptionOf(filters),
    deadline,
  });
}

/** PIM vendors; inactive ones are left out unless includeInactive. */
export async function listPimSuppliers({ query = '', limit = 40, includeInactive = false } = {}) {
  requirePim();
  const q = String(query || '').trim();
  const data = await callPimTool('list_vendors', q ? { query: q } : {});
  const rows = (data?.vendors || [])
    .filter(v => includeInactive || v.active !== false)
    .map(mapPimSupplier)
    .filter(Boolean);
  return rows.slice(0, Math.max(1, Math.min(100, Number(limit) || 40)));
}
