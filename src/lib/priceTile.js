/**
 * What the Scout product tile shows (TODO_scout-product-recommend.md §4a). Pure: no React.
 *
 * A tile is for one variant when the result pointed at exactly one (item.exactVariant):
 * exact values. Otherwise it's for a product, and each figure is a range over the variants
 * in play: "from $x" in the compact tile, "$x–$y" when expanded, one value when they're
 * all the same.
 */
import { money } from './chatDisplay.js';

const pct = v => `${Math.round(v * 10) / 10}%`;

/** Only http(s) links are shown (PIM data could hold anything). */
export function safeHref(url) {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** "Showing 60 of 72 variants" when the tile can't list them all, else null. */
export function variantsShownNote(item = {}) {
  const shown = item.variants?.length || 0;
  const total = item.variantCount || item.stockCounts?.total || 0;
  return shown && total > shown ? `Showing ${shown} of ${total} variants: ask Scout for a size or colour.` : null;
}

/** A min/max range as text: one value when equal; "from $x" (compact) or "$x–$y". */
export function rangeText(range, { compact = false, format = money } = {}) {
  if (!range || range.min == null) return null;
  if (range.max == null || range.min === range.max) return format(range.min);
  return compact ? `from ${format(range.min)}` : `${format(range.min)}–${format(range.max)}`;
}

const rangeOrValue = (range, value) => range || (value != null ? { min: value, max: value } : null);

/** The B2B price range of a tile (the list price, up to listMax when it varies). */
function b2bRangeOf(item) {
  if (item.list == null) return null;
  const max = item.priceVaries && item.listMax != null ? item.listMax : item.list;
  return { min: Number(item.list), max: Number(max) };
}

/**
 * The tile's figures, each { compact, full } text or null:
 * b2b, total (×quantity, only with a quantity), cost, gm, map (only when set).
 */
export function tileFigures(item = {}) {
  const both = (range, format) => (range
    ? { compact: rangeText(range, { compact: true, format }), full: rangeText(range, { format }) }
    : null);
  const b2b = b2bRangeOf(item);
  const total = item.totalRange
    || (item.quantity && b2b ? { min: b2b.min * item.quantity, max: b2b.max * item.quantity } : null);
  const gm = rangeOrValue(item.gmRange, item.marginPct);
  return {
    b2b: both(b2b),
    total: item.quantity ? both(total) : null,
    cost: both(rangeOrValue(item.costRange, item.cost != null ? Number(item.cost) : null)),
    gm: both(gm, pct),
    map: both(rangeOrValue(item.mapRange, item.map > 0 ? Number(item.map) : null)),
  };
}

const STOCK_WORDS = {
  instock: { text: 'In stock', tone: 'good' },
  some_in_stock: { text: 'Some sizes in stock', tone: 'warn' },
  onbackorder: { text: 'Backorder', tone: 'warn' },
  outofstock: { text: 'Out of stock', tone: 'bad' },
};

/** Stock as a short line and a tone (good / warn / bad / muted). Unknown is never "in stock". */
export function stockLine(item = {}) {
  const counts = item.stockCounts;
  if (!item.exactVariant && counts && counts.total > 1 && counts.inStock > 0) {
    const all = counts.inStock === counts.total;
    return { text: all ? 'In stock' : `${counts.inStock} of ${counts.total} in stock`, tone: all ? 'good' : 'warn' };
  }
  return STOCK_WORDS[item.stockStatus] || { text: 'Stock unknown', tone: 'muted' };
}

/** "Black · XL · AC-1" for one variant; "12 variants" for a product. */
export function variantLine(item = {}) {
  if (item.exactVariant) return [item.variantLabel, item.sku].filter(Boolean).join(' · ') || null;
  const count = item.stockCounts?.total || item.variants?.length || 0;
  return count > 1 ? `${count} variants` : null;
}

const STATUS_TAGS = { draft: 'Draft', in_review: 'In review' };
export const statusTagOf = item => STATUS_TAGS[item?.approvalStatus] || null;
export const tierTagOf = item => (item?.tier ? String(item.tier).toUpperCase() : null);

/** "Black · XL" */
export const optionLabelOf = options => Object.values(options || {}).filter(Boolean).join(' · ');

/** Why the quote button can't quote yet, or null. */
export function quoteBlockReason(item = {}, variant = null) {
  if (variant) return variant.price == null ? 'This size has no B2B price' : null;
  if (item.list == null) return 'No B2B price';
  if (item.priceVaries && !item.exactVariant) return 'Pick a size first: the price differs by size';
  return null;
}

/** The item to quote: the picked variant's price, cost and SKU when one is picked. */
export function quoteItemFor(item = {}, variant = null) {
  if (!variant) return item;
  const label = optionLabelOf(variant.options);
  return {
    ...item,
    sku: variant.sku || item.sku,
    list: variant.price,
    cost: variant.cost ?? item.cost,
    name: label ? `${item.name} — ${label}` : item.name,
    priceVaries: false,
    listMax: null,
    exactVariant: true,
    variantLabel: label || null,
    // That variant's own figures, not the product's ranges
    costRange: null,
    gmRange: null,
    mapRange: null,
    totalRange: null,
    marginPct: variant.gmPct ?? null,
    map: variant.map ?? null,
  };
}
