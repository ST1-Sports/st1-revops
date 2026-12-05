/**
 * Pick the PIM categories a product-type question is about ("basketballs",
 * "black Nike t-shirts" → t-shirts), so the search can look inside them
 * (TODO_scout-product-recommend.md §4).
 *
 * 1. Words: the product type's words against category names. A category with no
 *    subcategories that matches is taken as is ("Basketballs").
 * 2. Model: when no category name matches, or only a parent one does ("Basketball"
 *    holds balls and knee pads), a small model picks up to 3 paths from the tree
 *    (or from under that parent). Only paths that exist are kept.
 * 3. Anything else (no key, timeout, error): the word match if there was one, else no
 *    category; the PIM's relevance ranking still applies.
 */

import { listPimCategories } from './st1Pim.js';

export const CATEGORY_MODEL = process.env.PIM_CATEGORY_MODEL || 'claude-haiku-5-5';
const MODEL_TIMEOUT_MS = 4_000;
const MAX_PICKS = 3;
const MAX_PATHS_FOR_MODEL = 600;

/** "T shirts" → "t-shirt"; lower case; single letters dropped. */
export function typeWordsOf(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\btee[\s-]+shirts?\b/g, 't-shirt')
    .replace(/\bt[\s-]?shirts?\b/g, 't-shirt')
    .split(/[^a-z0-9-]+/)
    .map(w => w.replace(/^-+|-+$/g, ''))
    .filter(w => w.length > 1);
}

/** A word and its singular forms: "batteries" → batterie, battery; "boxes" → box. */
function formsOf(word) {
  const out = [word];
  if (word.length > 3 && !/\d/.test(word) && !/(ss|us|is)$/.test(word)) {
    if (word.endsWith('ies') && word.length > 4) out.push(word.slice(0, -1), `${word.slice(0, -3)}y`);
    else if (/(sses|xes|zes|ches|shes)$/.test(word)) out.push(word.slice(0, -1), word.slice(0, -2));
    else if (word.endsWith('s')) out.push(word.slice(0, -1));
  }
  if (word === 't-shirt' || word === 'tee' || word === 'tees') out.push('t-shirt', 'tee', 'tshirt');
  return out.filter(f => f.length >= 3);
}

const squash = s => s.replace(/[\s-]/g, '');

/** True when every product-type word is a word of the category name (plural or not). */
function nameMatches(name, words) {
  const nameForms = new Set(typeWordsOf(name).flatMap(formsOf).map(squash));
  return words.length > 0 && words.every(w => formsOf(w).some(f => nameForms.has(squash(f))));
}

const hasChildren = (cat, all) => all.some(o => o.path.startsWith(`${cat.path}/`));

/**
 * Categories whose name has every word of the product type, deepest first. Colour and
 * brand words never name a category, so callers pass the type alone.
 */
export function matchCategoriesByName(productType, categories) {
  const words = typeWordsOf(productType);
  if (!words.length) return [];
  return (categories || [])
    .filter(c => nameMatches(c.name, words))
    .sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0) || (b.productCount ?? 0) - (a.productCount ?? 0));
}

/** The model's pick from `paths`, only paths that exist; [] on any failure. */
export async function askModelForCategories(productType, paths, { apiKey, fetchImpl = fetch, timeoutMs = MODEL_TIMEOUT_MS } = {}) {
  if (!apiKey || !paths.length) return [];
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: CATEGORY_MODEL,
        max_tokens: 1024,
        // A short pick from a list: no thinking, so it can't eat the token budget or time
        thinking: { type: 'disabled' },
        output_config: {
          effort: 'low',
          format: {
            type: 'json_schema',
            schema: {
              type: 'object',
              properties: { paths: { type: 'array', items: { type: 'string' } } },
              required: ['paths'],
              additionalProperties: false,
            },
          },
        },
        system: 'You map a product type a sales rep asked for to the categories of a sporting-goods catalog. Reply with the 1-3 category paths, copied exactly from the list, that hold products of that type itself (a ball, not ball accessories). Prefer the most specific path. If none fits, reply with an empty list.',
        messages: [{
          role: 'user',
          content: `Product type: ${String(productType).slice(0, 120)}\n\nCategory paths:\n${paths.slice(0, MAX_PATHS_FOR_MODEL).join('\n')}`,
        }],
      }),
    });
    if (!res.ok) {
      console.warn('[categoryPick] model call failed', res.status);
      return [];
    }
    const data = await res.json();
    if (data?.stop_reason !== 'end_turn') {
      console.warn('[categoryPick] model stopped early', data?.stop_reason);
      if (data?.stop_reason === 'refusal' || data?.stop_reason === 'max_tokens') return [];
    }
    const text = (data?.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const match = text.match(/\{[\s\S]*\}/);
    const picked = match ? JSON.parse(match[0])?.paths : [];
    const known = new Set(paths);
    return [...new Set((Array.isArray(picked) ? picked : []).map(p => String(p).trim()))]
      .filter(p => known.has(p))
      .slice(0, MAX_PICKS);
  } catch (err) {
    console.warn('[categoryPick] model call failed', err?.name === 'AbortError' ? 'timeout' : err?.message);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Category paths to search for a product type: { paths, via, tree } with via
 * 'words' | 'model' | 'none'. `tree` is the category list it used (for widening).
 */
export async function pickCategories(productType, {
  apiKey = process.env.ANTHROPIC_KEY,
  fetchImpl = fetch,
  loadCategories = listPimCategories,
} = {}) {
  let tree = [];
  try {
    tree = await loadCategories();
  } catch (err) {
    console.warn('[categoryPick] no category list', err?.message);
    return { paths: [], via: 'none', tree: [] };
  }
  if (!tree.length) return { paths: [], via: 'none', tree };

  const named = matchCategoriesByName(productType, tree);
  const leaves = named.filter(c => !hasChildren(c, tree));
  if (leaves.length) return { paths: leaves.slice(0, MAX_PICKS).map(c => c.path), via: 'words', tree };

  // Only parent categories match: let the model choose inside them, else search them whole
  const scope = named.length
    ? tree.filter(c => named.some(n => c.path === n.path || c.path.startsWith(`${n.path}/`)))
    : tree;
  const fromModel = await askModelForCategories(productType, scope.map(c => c.path), { apiKey, fetchImpl });
  if (fromModel.length) return { paths: fromModel, via: 'model', tree };
  if (named.length) return { paths: named.slice(0, MAX_PICKS).map(c => c.path), via: 'words', tree };
  return { paths: [], via: 'none', tree };
}

/** The parents of category paths ("/basketball/balls" → "/basketball"); roots are dropped. */
export function parentPathsOf(paths) {
  return [...new Set((paths || []).map(p => p.replace(/\/[^/]+$/, '')).filter(Boolean))];
}
