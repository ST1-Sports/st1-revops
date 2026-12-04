/**
 * POST /api/agents/edgar
 * { task: string, input?: { customer?: string, items?: { name, qty }[] } }
 *
 * Reads live product/cost data from the ST1 PIM catalog (falling back to the
 * legacy dealer price lists per item when the PIM is unavailable or has no
 * match), respects GM floors and MAP, and returns a structured quote + prose
 * summary. Each requested item is searched on its own (max 8).
 * All guardrail checks (GM floor, MAP) run server-side after Claude responds.
 */
import { setCors }             from '../_lib/cors.js'
import { prisma }              from '../_lib/prisma.js'
import { recall, logInteraction, recentActivity } from '../_lib/memory.js'
import { findPriceItems }      from '../_lib/ai-tools/sources.js'
import { listPimSuppliers }    from '../_lib/st1Pim.js'
import { quoteSearchTerms }    from '../_lib/quoteSearchTerms.js'
import {
  applyLockedPrices,
  applyQuoteRates,
  formatLockedQuoteBlock,
  hasNamedLineRates,
  matchLockedItem,
  mergeLockedItemsIntoRequest,
  namesMatch,
  numOrNull,
  parseQuoteRates,
  userWantsNewCostSource,
  userWantsReprice,
} from '../../src/lib/quoteLock.js'
import { dealerCostOf, orderQuotePriceRows, productFamilyKey } from '../_lib/priceSearch.js'
import { bindCaller, requireCaller } from '../_lib/agentGate.js'

const COMP_PREFIX   = '__COMPETITOR__:'
const MAX_MATCHED   = 40
const API_KEY       = process.env.ANTHROPIC_KEY
const DEFAULT_FLOOR = 0.20   // 20% GM floor when item has no gmFloorPct

function dec(v) { return v == null ? null : Number(v) }

function normalizePassedRates(rates) {
  if (!rates || typeof rates !== 'object') {
    return { product: null, customization: null, shipping: null, preferredSupplier: null }
  }
  return {
    product: numOrNull(rates.product),
    customization: numOrNull(rates.customization),
    shipping: numOrNull(rates.shipping),
    preferredSupplier: rates.preferredSupplier || null,
  }
}

/**
 * A PIM row carries the preferred vendor's cost and the other vendors' costs. When Matt
 * names a vendor that isn't the preferred one ("cost is from Spalding"), that vendor's
 * cost is used for the row.
 */
export function withNamedSupplierCost(items, name) {
  if (!name || !Array.isArray(items)) return items
  const n = String(name).toLowerCase()
  return items.map(item => {
    if (item?.dataSource !== 'pim') return item
    if (String(item.supplier?.name || '').toLowerCase().includes(n)) return item
    const alt = (item.otherVendorCosts || []).find(c =>
      !c.discontinued && c.landed != null && String(c.vendor || '').toLowerCase().includes(n))
    if (!alt) return item
    return {
      ...item,
      cost: Number(alt.landed),
      lastCost: Number(alt.landed),
      supplier: { id: null, name: alt.vendor },
      notes: [...(item.notes || []), `Cost from ${alt.vendor} as asked (the PIM's preferred vendor is ${item.supplier?.name || 'another vendor'}).`],
    }
  })
}

function preferSupplierRows(items, name) {
  return orderQuotePriceRows(withNamedSupplierCost(items, name), { preferredSupplier: name || null })
}

// ── Price data ────────────────────────────────────────────────────────────────

function itemKey(item) {
  return `${item.dataSource || 'pim'}:${item.id ?? item.sku ?? item.name}`
}

async function listQuoteSuppliers(matchedItems) {
  const pim = await listPimSuppliers({ limit: 40 }).catch(() => [])
  if (pim.length) return pim.map(s => ({ id: s.id, name: s.name }))
  // PIM unavailable: the own-supplier directory exactly as before.
  const listed = await prisma.supplier.findMany({
    where:   { active: true, NOT: { category: { startsWith: COMP_PREFIX } } },
    select:  { id: true, name: true },
    orderBy: { name: 'asc' },
  }).catch(() => [])
  if (listed.length) return listed
  return [...new Set(matchedItems.map(i => i.supplier?.name).filter(Boolean))]
    .map(name => ({ id: name, name }))
}

/**
 * Search each requested item separately (PIM first, price lists as fallback,
 * see findPriceItems) and merge. If no item matched, run the whole request as
 * one combined query — the pre-PIM behaviour — as a last resort.
 */
export async function fetchPriceData(task, { terms, extraNames = [] }) {
  const perItem = Math.max(4, Math.ceil(25 / Math.max(1, terms.length)))
  const perTerm = await Promise.all(
    terms.map(term => findPriceItems({ query: term, limit: perItem }).catch(() => [])),
  )
  const seen = new Set()
  let matchedItems = []
  for (const rows of perTerm) {
    for (const row of rows) {
      const key = itemKey(row)
      if (seen.has(key)) continue
      seen.add(key)
      matchedItems.push(row)
    }
  }
  matchedItems = matchedItems.slice(0, MAX_MATCHED)

  if (!matchedItems.length) {
    const combined = [task, ...extraNames].filter(Boolean).join(' ')
    if (!(terms.length === 1 && terms[0] === combined)) {
      matchedItems = await findPriceItems({ query: combined, limit: 25 }).catch(() => [])
    }
  }

  const ownSuppliers = await listQuoteSuppliers(matchedItems)
  return { ownSuppliers, matchedItems }
}

// ── Account context (Zoho CRM tie-back + interaction history) ─────────────────

async function fetchAccountContext({ contactId, contactEmail }) {
  let contact = null
  if (contactId) {
    contact = await prisma.salesContact.findUnique({ where: { id: contactId } }).catch(() => null)
  }
  if (!contact && contactEmail) {
    contact = await prisma.salesContact.findUnique({ where: { email: contactEmail } }).catch(() => null)
  }
  if (!contact) return { block: '', entityKey: null, state: null }

  const interactions = await recentActivity(`contact:${contact.id}`, 8).catch(() => [])

  const lines = []
  lines.push(`Name: ${[contact.firstName, contact.lastName].filter(Boolean).join(' ') || contact.email}`)
  if (contact.title)       lines.push(`Title: ${contact.title}`)
  if (contact.companyName) lines.push(`School/Company: ${contact.companyName}`)
  if (contact.state)       lines.push(`State: ${contact.state}`)
  lines.push(`Score: ${contact.score} · Segment: ${contact.segment}`)
  lines.push(`In Zoho CRM: ${contact.pushedToZoho ? 'yes' : 'no'}${contact.zohoCrmId ? ` (Contact ID ${contact.zohoCrmId})` : ''}`)
  if (contact.notes) lines.push(`Notes: ${contact.notes}`)

  if (interactions.length) {
    lines.push('Recent activity:')
    for (const i of interactions) {
      const when = i.createdAt.toISOString().slice(0, 10)
      const summary = i.action === 'reply_intent'
        ? `replied with interest${i.output?.assignedName ? ` — assigned to ${i.output.assignedName}` : ''}`
        : i.action === 'quote'
          ? `Edgar quoted ${i.output?.itemCount ?? '?'} item(s), $${i.output?.totalRevenue ?? '?'} total`
          : i.action
      lines.push(`- [${when}] ${i.agentId}: ${summary}`)
    }
  }

  return { block: lines.join('\n'), entityKey: `contact:${contact.id}`, state: contact.state || null }
}

// ── System prompt ─────────────────────────────────────────────────────────────

// Lowest dealer cost per product family, so each requested item gets its own
// BEST DEALER COST marker. The first row's family keeps the original rule
// (rows are already ordered by preferSupplierRows, so a supplier Matt named
// stays the marked one).
function bestCostByFamily(items) {
  const best = new Map()
  if (items.length) {
    const firstCost = dealerCostOf(items[0])
    if (firstCost != null) best.set(productFamilyKey(items[0]), firstCost)
  }
  const topKey = items.length ? productFamilyKey(items[0]) : null
  for (const item of items) {
    if (productFamilyKey(item) === topKey) continue
    const cost = dealerCostOf(item)
    if (cost == null) continue
    const key = productFamilyKey(item)
    if (!best.has(key) || cost < best.get(key)) best.set(key, cost)
  }
  return best
}

function buildSystem(ownSuppliers, matchedItems, memoryBlock, accountBlock, lockBlock = '') {
  const intro =
    'You are Edgar, ST1 Sports\'s quoting agent. ST1 Sports is a nationwide B2B athletic equipment ' +
    'supplier. You build accurate, professional quotes for K-12 athletic directors and coaches. ' +
    'Quote only from the product data below (ST1 PIM catalog; rows tagged [price list] come from ' +
    'the older dealer price lists where the PIM had no match). If a product is not listed, say so — ' +
    'never invent a price.'

  let priceSection = '\n=== SEARCH RESULTS (ranked matches per requested item) ===\n'
  if (matchedItems.length === 0) {
    priceSection += '(no close matches in the ST1 PIM catalog or dealer price lists — do not invent a price)\n'
  } else {
    const bestByFamily = bestCostByFamily(matchedItems)
    for (const item of matchedItems) {
      const cost = dealerCostOf(item)
      const best = cost != null && bestByFamily.get(productFamilyKey(item)) === cost
      priceSection += formatItem(item, item.supplier?.name, { best })
    }
  }

  if (ownSuppliers.length) {
    priceSection += `\n=== SUPPLIERS (${ownSuppliers.length}) ===\n`
    priceSection += ownSuppliers.map(s => s.name).join(', ') + '\n'
    priceSection += 'Quote only from SEARCH RESULTS above. Supplier names are context, not a catalog dump.\n'
  }

  const acctSection = accountBlock ? `\n=== ACCOUNT ON FILE (from CRM/Brad's prospect history) ===\n${accountBlock}\nUse this to inform tone, urgency, and whether to reference prior contact — but only quote real prices from the PIM data above.\n` : ''
  const memSection = memoryBlock ? `\n=== CUSTOMER HISTORY (recalled facts) ===\n${memoryBlock}\n` : ''
  const heldSection = lockBlock ? `\n=== OPEN QUOTE — HOLD THESE PRICES (reference only) ===\n${lockBlock}\nThese are prices to reuse ONLY for a line the current task is still asking for — a SKU/name above that reappears keeps its cost/quotedPrice from this lock. Do not pick a different PIM row for a locked SKU. This is NOT a base line-item list: build lineItems only from what the current task actually requests. If none of these items are part of the current task, ignore this section and do not add any of them to lineItems.\n` : ''

  const rules = `
=== HARD PRICING RULES ===
1. Never invent a sell price that Matt did not set. If Matt names a dollar amount (e.g. "$81.95", "keep it at $81.95", "the program at $81.95"), that IS the quotedPrice on product lines. Warn if it is below cost or MAP — do not raise it.
2. When Matt has not named a price: never quote below dealer cost, MAP, or GM floor. Formula: minimum price = cost ÷ (1 − gmFloor%). Default GM floor = 20% if none listed.
3. Standard price = "Our list price" — already reviewed by Matt. Use it as your default when he has not named a program/override price.
4. Quantity discounts: only if cost is known; stay above GM floor unless Matt named a price.
5. Not found: respond "Not in the ST1 PIM catalog — Matt will confirm pricing."
6. Same model and size from more than one supplier: use the lowest dealer cost, marked BEST DEALER COST. Only use a higher-cost supplier if Matt named that supplier. For ST1 PIM rows the cost shown is the preferred vendor's: use it; "other vendors" are for comparison only unless Matt named one. Include inventory when the PIM has it so Matt knows what we can actually ship.
7. ST1 PIM rows: "B2B $x" is our selling price ("Our list price"); quote it as is, even under MAP or the GM floor (say so in notes). When the B2B price differs by size ("B2B $a–$b by size"), quote each size at its own price from the sizes list — separate lines per price. A row marked NO B2B PRICE has no selling price: unless Matt named a price, set quotedPrice 0 and notes "No B2B price in the ST1 PIM — Matt sets the price". Never use MAP, MSRP or cost-plus-margin as its price.
8. Pass on PIM notes in the line's notes: a DRAFT or IN REVIEW product is not approved yet; an ARCHIVED product is no longer sold — do not quote it (notFound true, notes "Archived in the ST1 PIM").

=== RESPONSE FORMAT ===
Return valid JSON only (no prose outside the JSON):
{
  "summary": "1-2 sentence plain-English summary",
  "customer": "<name or null>",
  "lineItems": [
    {
      "name": "product name",
      "sku": "sku or null",
      "qty": 1,
      "cost": 0.00,
      "ourPrice": 0.00,
      "quotedPrice": 0.00,
      "gmPct": 0.0,
      "map": 0.00,
      "mapFlag": false,
      "notFound": false,
      "notes": "optional"
    }
  ],
  "totalCost": 0.00,
  "totalRevenue": 0.00,
  "overallGmPct": 0.0,
  "warnings": []
}`

  return `${intro}${priceSection}${acctSection}${memSection}${heldSection}${rules}`
}

/** "archived" | "draft" | "in review" | null for a PIM row. */
function pimStatusOf(item) {
  if (item.archived || (item.notes || []).some(n => /^Archived\b/.test(n))) return 'archived'
  if (item.approvalStatus === 'draft') return 'draft'
  if (item.approvalStatus === 'in_review') return 'in review'
  return null
}

export function formatItem(item, supplierName, { best = false } = {}) {
  const cost     = dec(item.cost)
  const ourPrice = dec(item.ourPrice)
  const map      = dec(item.map)
  const floor    = item.gmFloorPct ?? DEFAULT_FLOOR
  let line = `  • ${item.name}`
  if (item.sku)         line += ` [${item.sku}]`
  if (item.brand)       line += ` — ${item.brand}`
  if (item.category)    line += ` (${item.category})`
  if (supplierName)     line += ` [via ${supplierName}]`
  if (item.dataSource === 'price_list') line += ' [price list]'
  const pim = item.dataSource === 'pim'
  if (pim && item.pimCode) line += ` (${item.pimCode})`
  if (cost != null)     line += ` | cost $${cost.toFixed(2)}`
  if (pim) {
    const range = item.priceVaries ? item.priceRange : null
    if (range) {
      line += ` | B2B $${range.min.toFixed(2)}–$${range.max.toFixed(2)} by size`
      const sizes = (item.variants || [])
        .filter(v => v.price != null)
        .slice(0, 12)
        .map(v => `${Object.values(v.options || {}).join('/') || v.sku} $${Number(v.price).toFixed(2)}`)
      if (sizes.length) line += ` | sizes: ${sizes.join(', ')}`
    } else {
      line += ourPrice != null ? ` | B2B $${ourPrice.toFixed(2)}` : ' | NO B2B PRICE'
    }
  } else if (ourPrice != null) {
    line += ` | list $${ourPrice.toFixed(2)}`
  }
  if (map != null)      line += ` | MAP $${map.toFixed(2)}`
  if (item.inventory != null) line += ` | on hand ${item.inventory}`
  else if (item.stockStatus)  line += ` | stock ${item.stockStatus}`
  line += ` | GM floor ${Math.round(floor * 100)}%`
  if (best)             line += ' | BEST DEALER COST'
  if (pim) {
    const status = pimStatusOf(item)
    if (status) line += ` | ${status.toUpperCase()}`
    const others = (item.otherVendorCosts || []).filter(c => !c.discontinued && c.landed != null)
    if (others.length) line += ` | other vendors: ${others.map(c => `${c.vendor} $${Number(c.landed).toFixed(2)}`).join(', ')}`
    if (item.notes?.length) line += ` | notes: ${item.notes.join(' ')}`
  }
  return line + '\n'
}

// ── Server-side guardrail enforcement ─────────────────────────────────────────

// Build name → {map, gmFloorPct} from DB results so guardrails use real values,
// not whatever Claude chose to echo back in its JSON output.
export function buildItemLookup(ownSuppliers, matchedItems) {
  const lookup = new Map()
  const register = (item, supplierName) => {
    const key = item.name.toLowerCase()
    if (!lookup.has(key)) {
      const pim = item.dataSource === 'pim'
      lookup.set(key, {
        pim,
        noB2bPrice:  pim && item.ourPrice == null,
        pimStatus:   pim ? pimStatusOf(item) : null,
        map:         dec(item.map),
        gmFloorPct:  item.gmFloorPct ?? DEFAULT_FLOOR,
        category:    item.category || null,
        // The item's own brand (e.g. "DeMarini") always wins — falling back to
        // the supplier/distributor name only for a list that never captured
        // brand per item, since one supplier can carry many brands.
        brand:       item.brand || supplierName || item.supplier?.name || null,
      })
    }
  }
  for (const item of matchedItems) register(item, item.supplier?.name)
  // The model may not echo the exact name: also find rows by SKU / PIM code
  for (const item of matchedItems) {
    const data = lookup.get(item.name.toLowerCase())
    for (const ref of [item.sku, item.pimCode]) {
      const key = ref ? `sku:${String(ref).toLowerCase()}` : null
      if (key && !lookup.has(key)) lookup.set(key, data)
    }
  }
  return lookup
}

/** The matched row behind a quote line: by exact name, SKU / PIM code, then a close name. */
export function lookupItem(itemLookup, item) {
  if (!itemLookup || !item) return undefined
  const byName = itemLookup.get(String(item.name || '').toLowerCase())
  if (byName) return byName
  const sku = item.sku ? `sku:${String(item.sku).toLowerCase()}` : null
  if (sku && itemLookup.has(sku)) return itemLookup.get(sku)
  for (const [key, data] of itemLookup) {
    if (!key.startsWith('sku:') && item.name && namesMatch(key, item.name)) return data
  }
  return undefined
}

export function enforceGuardrails(quote, itemLookup, { skipLocked = [] } = {}) {
  const warnings = [...(quote.warnings || [])]

  const lineItems = (quote.lineItems || []).map(item => {
    if (item.notFound) return item

    const cost   = item.cost || 0
    const dbData = lookupItem(itemLookup, item)
    const floor  = dbData?.gmFloorPct ?? DEFAULT_FLOOR
    const map    = dbData?.map ?? (item.map || 0)   // DB is authoritative; Claude's echo is fallback

    const minByGm  = cost > 0 ? cost / (1 - floor) : 0
    const minByMap = map > 0 ? map : 0
    const minPrice = Math.max(minByGm, minByMap)
    let   quoted   = item.quotedPrice || item.ourPrice || 0
    // Held = Matt set the price, or an open quote holds a real sell price for this line.
    // A lock made from a price card with no B2B price carries cost only: not a held price.
    const lock = skipLocked.length ? matchLockedItem(item, skipLocked) : null
    const held = item.userPriced || (lock && Number(lock.quotedPrice) > 0)

    if (dbData?.pimStatus === 'archived') {
      warnings.push(`${item.name}: archived in the ST1 PIM — no longer sold, don't quote it.`)
      if (!item.userPriced) {
        return { ...item, notFound: true, quotedPrice: 0, gmPct: null, notes: 'Archived in the ST1 PIM — no longer sold' }
      }
    } else if (dbData?.pimStatus) {
      warnings.push(`${item.name}: ${dbData.pimStatus} in the ST1 PIM — not approved yet, check before sending.`)
    }

    // No B2B price in the PIM: never fill the price in from MAP / cost-plus. Matt sets it.
    if (dbData?.noB2bPrice) {
      if (!held) {
        warnings.push(`${item.name}: no B2B price in the ST1 PIM — set the price before sending.`)
        return { ...item, quotedPrice: 0, gmPct: null }
      }
      warnings.push(`${item.name}: no B2B price in the ST1 PIM — using the price you set ($${Number(quoted).toFixed(2)}).`)
    }

    if (held) {
      if (cost > 0 && quoted > 0 && quoted < cost) {
        warnings.push(`${item.name}: held at $${quoted.toFixed(2)} — below dealer cost $${cost.toFixed(2)}. You set this price.`)
      } else if (minPrice > 0 && quoted < minPrice) {
        warnings.push(`${item.name}: held at $${quoted.toFixed(2)} — below the usual ${Math.round(floor * 100)}% GM floor (min $${minPrice.toFixed(2)}). You set this price.`)
      }
      const gm = quoted > 0 && cost > 0 ? (quoted - cost) / quoted : null
      return {
        ...item,
        quotedPrice: quoted,
        gmPct:       gm != null ? Math.round(gm * 1000) / 10 : item.gmPct,
      }
    }

    if (minPrice > 0 && quoted < minPrice) {
      if (dbData?.pim && quoted > 0) {
        // The PIM's B2B price is the agreed selling price: keep it, flag it
        warnings.push(map > 0 && quoted < map
          ? `${item.name}: B2B price $${quoted.toFixed(2)} is below MAP $${map.toFixed(2)} — check before sending.`
          : `${item.name}: B2B price $${quoted.toFixed(2)} is under the ${Math.round(floor * 100)}% GM floor (min $${minPrice.toFixed(2)}) — check before sending.`)
      } else {
        quoted = Math.round(minPrice * 100) / 100
        if (map > 0 && minByMap >= minByGm) {
          warnings.push(`${item.name}: price set to MAP minimum $${map.toFixed(2)}`)
        } else {
          warnings.push(`${item.name}: price raised to $${quoted.toFixed(2)} to meet ${Math.round(floor * 100)}% GM floor`)
        }
      }
    }

    const gm = quoted > 0 && cost > 0 ? (quoted - cost) / quoted : null
    return {
      ...item,
      quotedPrice: quoted,
      gmPct:       gm != null ? Math.round(gm * 1000) / 10 : item.gmPct,
    }
  })

  const totalCost    = lineItems.reduce((s, i) => s + (i.cost || 0) * (i.qty || 1), 0)
  const totalRevenue = lineItems.reduce((s, i) => s + (i.quotedPrice || 0) * (i.qty || 1), 0)
  const overallGm    = totalRevenue > 0 ? (totalRevenue - totalCost) / totalRevenue : 0

  return {
    ...quote,
    lineItems,
    totalCost:    Math.round(totalCost    * 100) / 100,
    totalRevenue: Math.round(totalRevenue * 100) / 100,
    overallGmPct: Math.round(overallGm   * 1000) / 10,
    warnings,
  }
}

// Aggregate quoted line items by category/brand — feeds Annie's win-rate/margin
// cross-referencing (Session 5, requirement #9).
function buildCategoryBreakdown(lineItems, itemLookup) {
  const byKey = new Map()
  for (const item of lineItems) {
    if (item.notFound) continue
    const dbData   = lookupItem(itemLookup, item)
    const category = dbData?.category || 'Uncategorized'
    const brand    = dbData?.brand || 'Unknown'
    const key      = `${category}::${brand}`
    const qty      = item.qty || 1
    const revenue  = (item.quotedPrice || 0) * qty
    const cost     = (item.cost || 0) * qty
    const entry    = byKey.get(key) || { category, brand, revenue: 0, cost: 0 }
    entry.revenue += revenue
    entry.cost    += cost
    byKey.set(key, entry)
  }
  return [...byKey.values()].map(e => ({
    category: e.category,
    brand:    e.brand,
    revenue:  Math.round(e.revenue * 100) / 100,
    cost:     Math.round(e.cost * 100) / 100,
    gmPct:    e.revenue > 0 ? Math.round(((e.revenue - e.cost) / e.revenue) * 1000) / 10 : null,
  }))
}

// ── Handler ───────────────────────────────────────────────────────────────────

export default async function handler(req, res) {
  setCors(res)
  if (req.method === 'OPTIONS') return res.status(200).end()
  // Agents spend model credits and read company data: signed-in reps (or this deployment's server jobs).
  if (!bindCaller(await requireCaller(req, res))) return
  if (req.method !== 'POST')   return res.status(405).json({ error: 'POST only' })
  if (!API_KEY)                return res.status(500).json({ error: 'ANTHROPIC_KEY not configured' })

  const { task, input = {} } = req.body || {}
  if (!task) return res.status(400).json({ error: 'task is required' })

  const customer     = input.customer || null
  const contactId    = input.contactId || null
  const contactEmail = input.contactEmail || null
  // Scout already parsed the user's message. Do not re-parse `task` when those
  // fields are present — Scout's rewritten task often mentions cost $ first.
  const fromScout    = Object.prototype.hasOwnProperty.call(input, 'quoteRates')
    || Object.prototype.hasOwnProperty.call(input, 'lockSell')
  const quoteRates   = fromScout ? normalizePassedRates(input.quoteRates) : parseQuoteRates(task)
  const reprice      = input.reprice === true || (!fromScout && userWantsReprice(task))
  const preferredSupplier = input.preferredSupplier || quoteRates.preferredSupplier || null
  const newCost      = input.lockCost === false || !!preferredSupplier || (!fromScout && userWantsNewCostSource(task))
  const lockSell     = input.lockSell !== false && quoteRates.product == null
  const lockCost     = !newCost && !reprice
  const lockedItems  = (!reprice && Array.isArray(input.lockedItems)) ? input.lockedItems : []
  const requestItems = mergeLockedItemsIntoRequest(input.items, lockedItems)

  try {
    const extraNames = [
      ...(Array.isArray(requestItems) ? requestItems.map(i => i.sku || i.name) : []),
      ...lockedItems.map(i => i.sku || i.name),
      preferredSupplier,
    ].filter(Boolean)
    const terms = quoteSearchTerms(task, {
      items: Array.isArray(requestItems) ? requestItems : [],
      lockedItems,
      customer,
    })
    const [{ ownSuppliers, matchedItems: rawMatched }, memFacts, accountCtx] = await Promise.all([
      fetchPriceData(task, { terms, extraNames }),
      customer
        ? recall({ entity: `customer:${customer}` }).catch(() => [])
        : Promise.resolve([]),
      fetchAccountContext({ contactId, contactEmail }),
    ])

    const matchedItems = preferSupplierRows(rawMatched, preferredSupplier)

    const memoryBlock = memFacts.length
      ? memFacts.map(f => `- ${f.key}: ${f.value}`).join('\n')
      : ''

    const itemLookup = buildItemLookup(ownSuppliers, matchedItems)
    const lockBlock = lockedItems.length
      ? formatLockedQuoteBlock({ customer, items: lockedItems })
      : ''
    const system = buildSystem(ownSuppliers, matchedItems, memoryBlock, accountCtx.block, lockBlock)

    // Build user message — embed structured items if provided
    let userMsg = task
    if (Array.isArray(requestItems) && requestItems.length) {
      userMsg += '\n\nRequested items:\n' +
        requestItems.map(i => `- ${i.qty || 1}x ${i.name}${i.sku ? ` [${i.sku}]` : ''}`).join('\n')
    }
    if (customer) userMsg += `\n\nCustomer: ${customer}`
    if (lockBlock) {
      userMsg += '\n\nFor any line above that this task still requests, hold its cost and quotedPrice unless Matt named a new rate for that line. Do not add a held line to this quote unless the task actually asks for it.'
    }
    if (hasNamedLineRates(quoteRates)) {
      const bits = [
        quoteRates.product != null ? `product/ball $${quoteRates.product.toFixed(2)}` : null,
        quoteRates.customization != null ? `customization/add-on $${quoteRates.customization.toFixed(2)}` : null,
        quoteRates.shipping != null ? `shipping $${quoteRates.shipping.toFixed(2)}` : null,
      ].filter(Boolean)
      userMsg += `\n\nMatt set these unit prices — apply each to the matching line only, never copy the ball price onto customization: ${bits.join('; ')}. Do not raise them for GM floor.`
    }
    if (preferredSupplier) {
      userMsg += `\n\nUse dealer cost from ${preferredSupplier} PIM/brand rows, not a generic catalog ball.`
    }

    // Call Claude
    const ctrl  = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 35_000)
    let claudeData
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method:  'POST',
        signal:  ctrl.signal,
        headers: {
          'Content-Type':      'application/json',
          'x-api-key':         API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model:      'claude-sonnet-4-6',
          max_tokens: 2000,
          system,
          messages:   [{ role: 'user', content: userMsg }],
        }),
      })
      if (!r.ok) {
        const txt = await r.text()
        throw new Error(`Anthropic ${r.status}: ${txt.slice(0, 200)}`)
      }
      claudeData = await r.json()
    } finally {
      clearTimeout(timer)
    }

    const raw = (claudeData.content || [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')

    // Parse structured quote
    let quote = null
    try {
      const m = raw.match(/\{[\s\S]*\}/s)
      if (m) quote = JSON.parse(m[0])
    } catch {}

    if (!quote) {
      return res.json({ output: raw, metadata: { quote: null, warnings: [] } })
    }

    if (lockedItems.length) {
      quote = {
        ...quote,
        lineItems: applyLockedPrices(quote.lineItems || [], lockedItems, { lockSell, lockCost }),
      }
    }
    if (hasNamedLineRates(quoteRates)) {
      quote = {
        ...quote,
        lineItems: applyQuoteRates(quote.lineItems || [], quoteRates),
      }
    }

    const guarded = enforceGuardrails(quote, itemLookup, {
      skipLocked: lockSell ? lockedItems : [],
    })
    if (hasNamedLineRates(quoteRates)) {
      guarded.warnings = [
        ...(guarded.warnings || []),
        'Applied Matt\'s unit prices per line (ball / customization / shipping). GM floor did not raise them.',
      ]
    } else if (lockedItems.length) {
      guarded.warnings = [
        ...(guarded.warnings || []),
        lockSell
          ? 'Held cost and sell price from the open quote. Say "reprice" or "latest list" to refresh.'
          : 'Held dealer cost from the open quote. Sell price updated as requested.',
      ]
    }

    // Fire-and-forget interaction log
    logInteraction({
      agentId: 'edgar',
      action:  'quote',
      entity:  accountCtx.entityKey || (customer ? `customer:${customer}` : null),
      input:   { task },
      output:  {
        itemCount:        guarded.lineItems?.length ?? 0,
        totalRevenue:     guarded.totalRevenue,
        totalCost:        guarded.totalCost,
        overallGmPct:     guarded.overallGmPct,
        territory:        accountCtx.state || null,
        categoryBreakdown: buildCategoryBreakdown(guarded.lineItems || [], itemLookup),
      },
      outcome: 'pending',
    }).catch(() => {})

    return res.json({
      output:   guarded.summary || raw,
      metadata: { quote: guarded, warnings: guarded.warnings },
    })

  } catch (err) {
    console.error('[agents/edgar]', err.message)
    return res.status(500).json({ ok: false, error: err.message })
  }
}
