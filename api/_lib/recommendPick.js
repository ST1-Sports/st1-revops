/**
 * Which search results to price for a recommendation (TODO_scout-product-recommend.md §7):
 * a varied set, so five slots aren't one brand's near-duplicates ("Champro Dura-Grip 230
 * Basketball" and its "- Orange" version). Pure.
 */

const COLOR_WORDS = new Set(
  ('black white navy red royal blue green grey gray charcoal maroon orange yellow purple pink '
    + 'gold silver scarlet cardinal kelly forest columbia carolina vegas cream natural brown tan '
    + 'khaki olive teal aqua multi camo heather graphite anthracite').split(' '),
);
// Words that name a size / version of the same product, not a different one
const SIZE_WORDS = new Set(
  ('in inch inches size sz official intermediate junior jr youth adult mens men womens women '
    + "women's men's mini").split(' '),
);

const wordsOf = text => text
  .split(/[^a-z0-9'.-]+/)
  .map(w => w.replace(/^[-.']+|[-.']+$/g, ''))
  .filter(Boolean);

// A size like 28.5 or 10.5 (not a version like 2.0 / 3.0, which names a different model)
const isDecimalSize = w => /^\d+\.\d+$/.test(w) && !/\.0$/.test(w);
const isColor = w => COLOR_WORDS.has(w) || (w.includes('-') && w.split('-').every(part => COLOR_WORDS.has(part)));
const dropped = w => isColor(w) || SIZE_WORDS.has(w) || isDecimalSize(w);

/**
 * A product family: the name without parenthesised parts, a trailing " - <variant>"
 * (only when what's after the dash is a short variant and what's before it still names a
 * product), colours, decimal sizes and size words, lower-cased. "Champro Dura-Grip 230
 * Basketball - Orange" and "Champro Dura-Grip 230 Basketball" are one family; "Champro
 * Hustle Basketball (BB927.5)" and "(BB928.5)" too; "Under Armour - Men's Tech Tee" keeps
 * its model. Whole-number model codes ("230", "X500") and versions ("2.0") are kept.
 */
export function familyKeyOf(name, brand) {
  let text = String(name || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\([^)]*\)/g, ' ');
  const brandWords = new Set(wordsOf(String(brand || '').toLowerCase()));
  const dash = text.lastIndexOf(' - ');
  if (dash > 0) {
    const before = wordsOf(text.slice(0, dash)).filter(w => !brandWords.has(w) && !dropped(w));
    const after = wordsOf(text.slice(dash + 3)).filter(w => !dropped(w));
    if (before.length >= 2 && after.length <= 2) text = text.slice(0, dash);
  }
  const words = wordsOf(text).filter(w => !dropped(w));
  return `${String(brand || '').toLowerCase()}|${words.join(' ')}`;
}

/**
 * Up to `count` rows in their order, at most `perBrand` per brand and one per family. When
 * that leaves fewer than `count`, the next best fill in: first ignoring the brand limit
 * (still one per family), then (only up to `fillAnyUpTo`) same-family ones. Rows without
 * a brand don't share a brand limit.
 */
export function pickVaried(rows, { count = 8, perBrand = 2, fillAnyUpTo = count, brandOf, familyOf } = {}) {
  const brandKey = (r, i) => String(brandOf ? brandOf(r) : r.brand || '').toLowerCase() || `no-brand:${i}`;
  const familyKey = r => (familyOf ? familyOf(r) : familyKeyOf(r.name, r.brand));
  const picked = [];
  const used = new Set();
  const families = new Set();
  const brands = new Map();
  const take = (r, i) => {
    picked.push(r);
    used.add(i);
    families.add(familyKey(r));
    brands.set(brandKey(r, i), (brands.get(brandKey(r, i)) || 0) + 1);
  };
  rows.forEach((r, i) => {
    if (picked.length >= count) return;
    if (families.has(familyKey(r)) || (brands.get(brandKey(r, i)) || 0) >= perBrand) return;
    take(r, i);
  });
  rows.forEach((r, i) => {
    if (picked.length >= count || used.has(i) || families.has(familyKey(r))) return;
    take(r, i);
  });
  rows.forEach((r, i) => {
    if (picked.length >= Math.min(count, fillAnyUpTo) || used.has(i)) return;
    take(r, i);
  });
  // Varied picks first (in search order), then the fill-ins: the first five shown stay varied
  return picked;
}
