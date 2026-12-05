import { prisma } from '../prisma.js';
import { hasScope, requireScope } from './auth.js';
import { cloneJson } from './schema.js';
import { dealerCostOf, minAcceptableScore, tokenizePriceQuery, vendorRatesFor } from '../priceSearch.js';
import { familyKeyOf, pickVaried } from '../recommendPick.js';
import {
  pimCardFieldsOf,
  pricePimSearchRows,
  pricingOptionOf,
  searchPimRanked,
} from '../st1Pim.js';
import {
  AI_TOOL_SAFETY_POLICY,
  CUSTOMER_POLICY,
  POLICY_LIBRARY,
  PRICING_POLICY,
  ST1_BRAND_GUIDANCE,
  fetchZohoItems,
  findPriceItems,
  findProducts,
  findSuppliers,
  getKnowledgeDocuments,
  isPimConfigured,
  mapSalesContact,
  mapZohoContact,
  PIM_SOURCE,
  PRICE_LIST_SOURCE,
  retrievedAt,
  safeLimit,
  searchZohoCrm,
  source,
} from './sources.js';

const PRODUCT_LOOKUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    // Integer catalog ids (the original contract) and string PIM ids are both
    // accepted. String ids are restricted to plain id characters because they
    // are placed in a PIM URL path.
    productId: {
      type: ['integer', 'string'],
      minimum: 1,
      minLength: 1,
      maxLength: 80,
      pattern: '^[A-Za-z0-9_-][A-Za-z0-9._-]*$',
      description: 'Product ID. A number is a synced-catalog product ID; a string is an ST1 PIM product ID (numeric strings also match the synced catalog).',
    },
    sku: { type: 'string', minLength: 1, maxLength: 80, description: 'SKU or vendor item code to look up.' },
    productName: { type: 'string', minLength: 2, maxLength: 160, description: 'Product name or partial name.' },
    query: { type: 'string', minLength: 2, maxLength: 160, description: 'Search text when you do not have a SKU (e.g. basketball).' },
    brand: { type: 'string', minLength: 2, maxLength: 100, description: 'Optional brand filter.' },
  },
  anyOf: [
    { required: ['productId'] },
    { required: ['sku'] },
    { required: ['productName'] },
    { required: ['query'] },
  ],
};

function ok(tool, data) {
  return {
    tool,
    ok: true,
    generatedAt: retrievedAt(),
    ...data,
  };
}

function notFound(tool, query, sources = [], limitations = []) {
  return ok(tool, {
    status: 'not_found',
    query,
    result: null,
    sources,
    limitations,
  });
}

function queryFromProductInput(input) {
  return input.sku || input.productName || input.query || (input.productId ? String(input.productId) : '');
}

function marginPct(cost, price) {
  if (!cost || !price) return null;
  return Number((((price - cost) / price) * 100).toFixed(2));
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Vendor-cost rows for a PIM product. Our cost is the preferred vendor's (marked
 * preferred); `best` marks the lowest cost, which may be another vendor.
 */
function pimVendorRates(item) {
  const rows = [];
  if (item.cost != null) {
    rows.push({ name: item.name, sku: item.sku, brand: item.brand, supplier: item.supplier?.name || PIM_SOURCE, cost: item.cost, ourPrice: item.ourPrice ?? null, map: item.map ?? null, preferred: item.costPreferred !== false });
  }
  for (const other of item.otherVendorCosts || []) {
    if (other.discontinued) continue;
    const cost = numOrNull(other.landed);
    if (cost == null) continue;
    rows.push({ name: item.name, sku: other.vendorSku || item.sku, brand: item.brand, supplier: other.vendor, cost, ourPrice: item.ourPrice ?? null, map: item.map ?? null, preferred: false });
  }
  let bestIndex = -1;
  rows.forEach((row, i) => {
    if (bestIndex < 0 || row.cost < rows[bestIndex].cost) bestIndex = i;
  });
  return rows.map((row, i) => ({ ...row, best: i === bestIndex }));
}

async function getSt1Pricing(input) {
  const query = queryFromProductInput(input);
  if (!query && !input.productId) {
    return notFound('get_st1_pricing', input, [], ['Need a product name, SKU, or product ID.']);
  }
  // findProducts/fetchZohoItems are only used when neither the PIM nor the
  // dealer price lists have a match (findPriceItems falls back PIM → lists).
  const listItems = await findPriceItems({
    query,
    sku: input.sku,
    productId: input.productId,
    limit: 12,
  }).catch(() => []);

  const tokens = tokenizePriceQuery(query);
  const floor = minAcceptableScore(tokens);
  let primaryList = listItems.find(it => (it.searchScore || 0) >= floor) || null;
  if (primaryList) {
    const fromPim = primaryList.dataSource === 'pim';
    let vendorRates;
    if (fromPim) {
      // The PIM already picked our cost (preferred vendor); the others are for comparison.
      vendorRates = pimVendorRates(primaryList);
    } else {
      vendorRates = vendorRatesFor(listItems, primaryList);
      const best = vendorRates.find(row => row.best) || vendorRates[0] || null;
      if (best?.cost != null) {
        const cheaper = listItems.find(it =>
          (it.supplier?.name || 'Unknown list') === best.supplier
          && (it.sku || null) === (best.sku || null)
          && dealerCostOf(it) === best.cost
        );
        if (cheaper) primaryList = cheaper;
      }
    }
    const best = vendorRates.find(row => row.best) || vendorRates[0] || null;
    const sourceName = fromPim ? PIM_SOURCE : PRICE_LIST_SOURCE;
    const rowWord = fromPim ? 'PIM product' : 'price-list row';
    const cost = numOrNull(primaryList.cost ?? primaryList.lastCost);
    const ourPrice = numOrNull(primaryList.ourPrice);
    const mapPrice = numOrNull(primaryList.map);
    const msrp = numOrNull(primaryList.msrp);
    // PIM: the B2B price is the only selling price; MAP / MSRP / Team Store are reference only.
    const customerPrice = fromPim ? ourPrice : (ourPrice ?? mapPrice ?? msrp);
    const bestNote = vendorRates.length > 1 && best?.cost != null
      ? (fromPim && !best.preferred
        ? `Our cost uses the preferred vendor (${primaryList.supplier?.name}); ${best.supplier} is cheaper at $${Number(best.cost).toFixed(2)}.`
        : `Best dealer cost is $${Number(best.cost).toFixed(2)} from ${best.supplier}.`)
      : null;
    return ok('get_st1_pricing', {
      status: 'ok',
      query: input,
      result: {
        name: primaryList.name,
        sku: primaryList.sku || input.sku || null,
        productId: null,
        brand: primaryList.brand || input.brand || null,
        supplier: primaryList.supplier?.name || null,
        currency: 'USD',
        dataSource: primaryList.dataSource || null,
        cost: cost == null ? null : { amount: cost, source: `${sourceName} (dealer cost)` },
        customerPrice: customerPrice == null ? null : { amount: customerPrice, source: fromPim ? `${sourceName} (B2B price)` : ourPrice != null ? `${sourceName} (our price)` : mapPrice != null ? `${sourceName} (MAP)` : `${sourceName} (MSRP)` },
        regularPrice: msrp,
        salePrice: ourPrice,
        onSale: null,
        mapPrice,
        inventory: numOrNull(primaryList.inventory),
        marginPct: marginPct(cost, customerPrice),
        stockStatus: primaryList.stockStatus || null,
        updatedAt: primaryList.updatedAt || null,
        vendorRates,
        ...(fromPim ? {
          pimCode: primaryList.pimCode || null,
          approvalStatus: primaryList.approvalStatus || null,
          priceRange: primaryList.priceRange || null,
          priceVaries: !!primaryList.priceVaries,
          teamStorePrice: primaryList.teamStorePrice ?? null,
          belowCost: !!primaryList.belowCost,
          notes: primaryList.notes || [],
          url: primaryList.url || null,
          variants: primaryList.variants || [],
          ...pimCardFieldsOf(primaryList),
        } : {}),
        matches: listItems.map(it => ({
          name: it.name,
          sku: it.sku,
          brand: it.brand,
          supplier: it.supplier?.name || null,
          cost: numOrNull(it.cost ?? it.lastCost),
          ourPrice: numOrNull(it.ourPrice),
          map: numOrNull(it.map),
          msrp: numOrNull(it.msrp),
          inventory: numOrNull(it.inventory),
          stockStatus: it.stockStatus || null,
          dataSource: it.dataSource || null,
          ...(it.dataSource === 'pim' ? {
            pimCode: it.pimCode || null,
            approvalStatus: it.approvalStatus || null,
            priceRange: it.priceRange || null,
            belowCost: !!it.belowCost,
            notes: it.notes || [],
          } : {}),
        })),
      },
      sources: [source(sourceName, { recordId: primaryList.id, supplier: primaryList.supplier?.name || null })],
      limitations: [
        fromPim ? null : 'From the legacy dealer price lists — the ST1 PIM was unavailable or had no match.',
        cost == null ? `Dealer cost was not set on this ${rowWord}.` : null,
        customerPrice == null
          ? (fromPim
            ? 'No B2B price in the ST1 PIM: there is no selling price to quote. Team Store / MSRP are reference only.'
            : `Our price / MAP / MSRP were not set on this ${rowWord}.`)
          : null,
        bestNote,
        fromPim && primaryList.pimIgnoredWords?.length
          ? `No PIM product matched "${primaryList.pimIgnoredWords.join(' ')}"; these are the closest matches.`
          : null,
        fromPim && primaryList.priceVaries
          ? `The B2B price differs by size/color ($${primaryList.priceRange.min.toFixed(2)}–$${primaryList.priceRange.max.toFixed(2)}): price each one from its variant.`
          : null,
        ...(fromPim ? primaryList.notes || [] : []),
      ].filter(Boolean),
    });
  }

  const [products, zoho] = await Promise.all([
    findProducts({
      query,
      productId: input.productId,
      brand: input.brand,
      limit: input.includeAlternatives ? 5 : 1,
    }),
    fetchZohoItems({ query, sku: input.sku, limit: input.includeAlternatives ? 5 : 1 }).catch(error => ({
      configured: true,
      items: [],
      warning: error.message,
      sources: [source('Zoho Books Items', { status: 'lookup_error' })],
    })),
  ]);

  const primaryZoho = zoho.items?.[0] || null;
  const primaryProduct = products[0] || null;
  if (!primaryZoho && !primaryProduct) {
    return notFound('get_st1_pricing', input, zoho.sources || [], [
      isPimConfigured() ? null : 'ST1 PIM is not configured (PIM_MCP_URL / PIM_MCP_KEY).',
      zoho.configured === false ? 'Zoho Books is not configured for item cost lookup.' : null,
      'No matching item in the ST1 PIM catalog, dealer price lists, product catalog, or Zoho Books.',
    ].filter(Boolean));
  }

  // A PIM catalog card's regularPrice is MSRP: reference only, never the selling price
  const pimCard = primaryProduct?.dataSource === 'pim';
  const customerPrice =
    primaryZoho?.rate ??
    primaryProduct?.salePrice ??
    (pimCard ? null : primaryProduct?.price ?? primaryProduct?.regularPrice) ??
    null;
  const cost = primaryZoho?.purchaseRate ?? null;

  const result = {
    name: primaryZoho?.name || primaryProduct?.name || null,
    sku: primaryZoho?.sku || input.sku || null,
    productId: primaryProduct?.id || null,
    brand: primaryZoho?.brand || primaryProduct?.brand || input.brand || null,
    currency: primaryZoho?.currency || 'USD',
    cost: cost == null ? null : { amount: cost, source: 'Zoho Books purchase rate' },
    customerPrice: customerPrice == null ? null : { amount: customerPrice, source: primaryZoho?.rate != null ? 'Zoho Books rate' : pimCard ? `${PIM_SOURCE} (B2B price)` : 'ST1 product catalog price' },
    // Only set for a PIM card, so the price card never falls back to its MSRP
    ...(pimCard && primaryZoho?.rate == null ? { dataSource: 'pim' } : {}),
    regularPrice: primaryProduct?.regularPrice ?? null,
    salePrice: primaryProduct?.salePrice ?? null,
    onSale: primaryProduct?.onSale ?? null,
    mapPrice: null,
    marginPct: marginPct(cost, customerPrice),
    stockStatus: primaryProduct?.stockStatus || null,
    updatedAt: primaryProduct?.modifiedAt || null,
  };

  return ok('get_st1_pricing', {
    status: 'ok',
    query: input,
    result,
    alternatives: input.includeAlternatives
      ? {
          zohoItems: (zoho.items || []).slice(1),
          products: products.slice(1),
        }
      : undefined,
    sources: [
      primaryZoho?.source,
      primaryProduct?.source,
      ...(zoho.sources || []),
    ].filter(Boolean),
    limitations: [
      cost == null ? 'Authoritative internal cost was not available for this item.' : null,
      zoho.configured === false ? 'Zoho Books is not configured; cost lookup was skipped.' : null,
      zoho.warning || null,
    ].filter(Boolean),
  });
}

async function getSt1Product(input) {
  const products = await findProducts({
    query: queryFromProductInput(input),
    productId: input.productId,
    brand: input.brand,
    limit: input.includeAlternatives ? 10 : 1,
  });
  const product = products[0] || null;
  if (!product) return notFound('get_st1_product', input);

  return ok('get_st1_product', {
    status: 'ok',
    query: input,
    result: product,
    alternatives: input.includeAlternatives ? products.slice(1) : undefined,
    sources: [product.source],
  });
}

async function getSt1Brand(input) {
  const name = input.brandName || input.query || 'ST1';
  if (/^st1(\s+sports)?$/i.test(name)) {
    return ok('get_st1_brand', {
      status: 'ok',
      query: input,
      result: {
        name: 'ST1 Sports',
        positioning: ST1_BRAND_GUIDANCE.summary,
        rules: ST1_BRAND_GUIDANCE.rules,
      },
      sources: [source('ST1 internal policy library', { policyId: ST1_BRAND_GUIDANCE.id })],
    });
  }

  const limit = safeLimit(input.limit, 10, 25);
  const products = await findProducts({ query: name, brand: input.brandName || input.query, limit });
  const brandProducts = products.filter(product => product.brand && product.brand.toLowerCase().includes(name.toLowerCase()));
  if (!brandProducts.length) {
    return notFound('get_st1_brand', input, [], ['No matching brand was found in the synced product catalog.']);
  }

  return ok('get_st1_brand', {
    status: 'ok',
    query: input,
    result: {
      name: brandProducts[0].brand,
      productCountReturned: brandProducts.length,
      products: brandProducts.map(product => ({
        id: product.id,
        name: product.name,
        stockStatus: product.stockStatus,
        price: product.price,
        permalink: product.permalink,
      })),
    },
    sources: [...new Map(brandProducts.map(product => [product.source.recordId, product.source])).values()],
  });
}

async function getSt1Vendor(input) {
  const query = input.vendorName || input.query || input.productSku || '';
  const [products, zoho, suppliers] = await Promise.all([
    findProducts({ query, brand: input.vendorName || input.query, limit: safeLimit(input.limit, 10, 25) }),
    fetchZohoItems({ query, sku: input.productSku, limit: safeLimit(input.limit, 10, 25) }).catch(error => ({
      configured: true,
      items: [],
      warning: error.message,
      sources: [source('Zoho Books Items', { status: 'lookup_error' })],
    })),
    findSuppliers({ query, limit: safeLimit(input.limit, 10, 25) }),
  ]);

  const vendors = new Map();
  for (const supplier of suppliers) {
    vendors.set(supplier.name, {
      id: supplier.id,
      name: supplier.name,
      authority: 'st1_supplier_directory',
      category: supplier.category,
      rep: supplier.rep,
      itemCount: supplier.itemCount,
      notes: supplier.notes,
      matchingItems: [],
      source: supplier.source,
    });
  }
  for (const item of zoho.items || []) {
    const key = item.vendorId || item.vendorName || item.brand || item.name;
    if (!key) continue;
    const existing = vendors.get(item.vendorName || item.brand) || vendors.get(key);
    if (existing) {
      existing.matchingItems.push({ id: item.id, name: item.name, sku: item.sku });
      continue;
    }
    vendors.set(key, {
      id: item.vendorId || null,
      name: item.vendorName || item.brand || null,
      authority: item.vendorName ? 'vendor_from_zoho_books_item' : 'brand_from_zoho_books_item',
      matchingItems: [{
        id: item.id,
        name: item.name,
        sku: item.sku,
      }],
      source: item.source,
    });
  }

  for (const product of products) {
    if (!product.brand) continue;
    const existing = vendors.get(product.brand);
    const match = {
      id: product.id,
      name: product.name,
      sku: null,
    };
    if (existing) {
      existing.matchingItems.push(match);
    } else {
      vendors.set(product.brand, {
        id: null,
        name: product.brand,
        authority: 'brand_field_from_product_catalog',
        matchingItems: [match],
        source: product.source,
      });
    }
  }

  const result = [...vendors.values()];
  if (!result.length) {
    return notFound('get_st1_vendor', input, zoho.sources || [], [
      zoho.configured === false ? 'Zoho Books is not configured for vendor lookup.' : null,
      'No matching supplier in the ST1 PIM directory, dealer price-list suppliers, Zoho Books vendor fields, or product catalog brands.',
    ].filter(Boolean));
  }

  return ok('get_st1_vendor', {
    status: 'ok',
    query: input,
    result: result.length === 1 ? result[0] : result,
    sources: result.map(entry => entry.source).filter(Boolean),
    limitations: [
      'Vendor lookup is read-only: ST1 PIM suppliers first (dealer price-list suppliers if the PIM is unavailable), then Zoho Books item vendor fields and product catalog brands.',
      zoho.warning || null,
    ].filter(Boolean),
  });
}

async function getSt1Customer(input, auth) {
  const includeNotes = Boolean(input.includeNotes);
  if (includeNotes && !hasScope(auth, 'customer:read:notes')) {
    return {
      tool: 'get_st1_customer',
      ok: false,
      error: {
        code: 'permission_denied',
        message: 'includeNotes requires customer:read:notes',
        requiredScope: 'customer:read:notes',
      },
    };
  }

  const limit = safeLimit(input.limit, 10, 25);
  const where = {};
  const or = [];
  if (input.customerId) where.id = input.customerId;
  if (input.email) where.email = { equals: input.email, mode: 'insensitive' };
  if (input.query) {
    or.push(
      { firstName: { contains: input.query, mode: 'insensitive' } },
      { lastName: { contains: input.query, mode: 'insensitive' } },
      { companyName: { contains: input.query, mode: 'insensitive' } },
      { email: { contains: input.query, mode: 'insensitive' } },
    );
  }
  if (or.length) where.OR = or;

  const [localContacts, zoho] = await Promise.all([
    prisma.salesContact.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      take: limit,
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        title: true,
        companyName: true,
        phone: true,
        linkedinUrl: true,
        source: true,
        score: true,
        segment: true,
        status: true,
        notes: includeNotes,
      },
    }),
    input.query || input.email ? searchZohoCrm(input.query || input.email, limit) : Promise.resolve({ configured: true, contacts: [], leads: [] }),
  ]);

  const results = [
    ...localContacts.map(contact => mapSalesContact(contact, includeNotes)),
    ...(zoho.contacts || []).map(record => mapZohoContact(record, 'Contact')),
    ...(zoho.leads || []).map(record => mapZohoContact(record, 'Lead')),
  ];

  const seen = new Map();
  for (const customer of results) {
    const key = customer.email || `${customer.source?.system}:${customer.id}`;
    if (!seen.has(key)) seen.set(key, customer);
  }
  const deduped = [...seen.values()].slice(0, limit);

  if (!deduped.length) {
    return notFound('get_st1_customer', input, [], [
      zoho.configured === false ? 'Zoho CRM is not configured; only local ST1 sales contacts were searched.' : null,
    ].filter(Boolean));
  }

  return ok('get_st1_customer', {
    status: 'ok',
    query: input,
    result: deduped.length === 1 ? deduped[0] : deduped,
    sources: deduped.map(customer => customer.source).filter(Boolean),
    limitations: [
      includeNotes ? null : 'Private notes were not requested and are omitted.',
      zoho.configured === false ? 'Zoho CRM is not configured; only local ST1 sales contacts were searched.' : null,
    ].filter(Boolean),
  });
}

async function getSt1Policy(input) {
  const policyType = input.policyType || 'ai_tool_safety';
  const byType = {
    brand_voice: ST1_BRAND_GUIDANCE,
    ai_tool_safety: AI_TOOL_SAFETY_POLICY,
    pricing: PRICING_POLICY,
    customer_data: CUSTOMER_POLICY,
  };

  if (policyType === 'sponsorship') {
    const config = await prisma.sponsorshipConfig.findUnique({ where: { id: 1 } });
    return ok('get_st1_policy', {
      status: 'ok',
      query: input,
      result: {
        id: 'st1-sponsorship-policy',
        name: 'ST1 sponsorship calculation policy',
        summary: 'Sponsorship calculations use the configured singleton values and do not persist results.',
        config: config ? {
          avgOrderValuePerAthlete: config.avgOrderValuePerAthlete,
          avgEquipmentOrderPerSport: config.avgEquipmentOrderPerSport,
          netMarginPct: config.netMarginPct,
          givebackPct: config.givebackPct,
          teamStoreRevenuePerAthlete: config.teamStoreRevenuePerAthlete,
          purchaseFrequencyPerYear: config.purchaseFrequencyPerYear,
          boosterMultiplier: config.boosterMultiplier,
          updatedAt: config.updatedAt.toISOString(),
        } : null,
      },
      sources: [source('ST1 sponsorship configuration', { recordId: '1' })],
      limitations: config ? [] : ['SponsorshipConfig has not been seeded yet.'],
    });
  }

  if (policyType === 'sales_talk_track') {
    const questions = await prisma.talkTrackQuestion.findMany({
      where: { isActive: true },
      orderBy: [{ phase: 'asc' }, { order: 'asc' }],
      take: 100,
      select: {
        id: true,
        phase: true,
        order: true,
        questionText: true,
        helpText: true,
        inputType: true,
        selectOptions: true,
        isRequired: true,
      },
    });
    return ok('get_st1_policy', {
      status: 'ok',
      query: input,
      result: {
        id: 'st1-sales-talk-track',
        name: 'ST1 sales talk track',
        questions,
      },
      sources: [source('ST1 talk track questions', { count: questions.length })],
    });
  }

  const policy = byType[policyType];
  if (!policy) return notFound('get_st1_policy', input);

  return ok('get_st1_policy', {
    status: 'ok',
    query: input,
    result: policy,
    sources: [source('ST1 internal policy library', { policyId: policy.id })],
  });
}

async function searchSt1Knowledge(input, auth) {
  const domains = input.domains?.length
    ? input.domains
    : ['products', 'pricing', 'vendors', 'brands', 'policies', 'documents'];
  const limit = safeLimit(input.limit, 10, 25);
  const results = {};
  const deniedDomains = [];

  async function ifAllowed(domain, scope, fn) {
    if (!hasScope(auth, scope)) {
      deniedDomains.push({ domain, requiredScope: scope });
      return;
    }
    results[domain] = await fn();
  }

  await Promise.all(domains.map(domain => {
    switch (domain) {
      case 'products':
        return ifAllowed(domain, 'product:read', async () => ({
          items: await findProducts({ query: input.query, limit }),
        }));
      case 'pricing':
        return ifAllowed(domain, 'pricing:read', async () => ({
          item: await getSt1Pricing({ productName: input.query, includeAlternatives: true }),
        }));
      case 'vendors':
        return ifAllowed(domain, 'vendor:read', async () => ({
          item: await getSt1Vendor({ query: input.query, limit }),
        }));
      case 'brands':
        return ifAllowed(domain, 'brand:read', async () => ({
          item: await getSt1Brand({ query: input.query, limit }),
        }));
      case 'customers':
        return ifAllowed(domain, 'customer:read', async () => ({
          item: await getSt1Customer({ query: input.query, limit }, auth),
        }));
      case 'policies':
        return ifAllowed(domain, 'policy:read', async () => ({
          items: POLICY_LIBRARY
            .filter(policy => `${policy.name} ${policy.summary} ${policy.rules.join(' ')}`.toLowerCase().includes(input.query.toLowerCase()))
            .slice(0, limit),
          sources: [source('ST1 internal policy library')],
        }));
      case 'documents':
        return ifAllowed(domain, 'knowledge:read', async () => ({
          items: await getKnowledgeDocuments({ query: input.query, limit }),
        }));
      default:
        return Promise.resolve();
    }
  }));

  return ok('search_st1_knowledge', {
    status: 'ok',
    query: input,
    result: results,
    deniedDomains,
    limitations: deniedDomains.length ? ['Some domains were omitted because the caller lacks the required scope.'] : [],
  });
}

// Most options recommend_st1_products returns, and how many products it prices to get them.
const RECOMMEND_MAX = 5;
const RECOMMEND_PRICED = 8;
// Time for the search (with the PIM's Jev check) and the pricing.
const RECOMMEND_SEARCH_MS = 20_000;
// Matches that say the product IS the type asked for (not an accessory that mentions it).
// Used only when the PIM couldn't check the results against the request (no `fit`).
const TYPE_MATCHES = new Set(['type', 'category']);

function cleanText(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : '';
}

/** One recommended option: the tile's fields plus the totals for the quantity. */
function recommendOptionOf(row, quantity) {
  const range = row.priceRange || null;
  const total = (v) => (quantity && v != null ? Math.round(v * quantity * 100) / 100 : null);
  return {
    name: row.name,
    sku: row.sku || null,
    brand: row.brand || null,
    supplier: row.supplier?.name || null,
    category: row.category || null,
    cost: numOrNull(row.cost),
    b2bPrice: numOrNull(row.ourPrice),
    totalRange: quantity && range ? { min: total(range.min), max: total(range.max) } : null,
    belowCost: !!row.belowCost,
    match: row.pimMatch || null,
    ...pimCardFieldsOf(row),
  };
}

/**
 * Up to 5 products of a type (TODO_scout-product-recommend.md §4, §7): one whole-catalog
 * search with the rep's request, which the PIM uses to check each match with Jev and drop
 * the ones that aren't what was asked for (accessories, garments, gear). Then a varied set
 * (2 per brand, 1 per product family) is priced (for the asked colour / size) and
 * out-of-stock ones are left out unless fewer than 2 remain. A colour or brand nothing
 * matches is relaxed and said so, never dropped silently.
 */
async function recommendSt1Products(input) {
  const productType = cleanText(input.productType, 80);
  if (productType.length < 2) {
    return notFound('recommend_st1_products', input, [], ['Need a product type, e.g. "basketball".']);
  }
  if (!isPimConfigured()) {
    return notFound('recommend_st1_products', input, [], ['The ST1 PIM is not connected: use get_st1_pricing with a product name.']);
  }
  const quantity = Number.isInteger(input.quantity) && input.quantity > 0 ? input.quantity : null;
  const brand = cleanText(input.brand, 100) || undefined;
  const color = cleanText(input.color, 60) || undefined;
  const size = cleanText(input.size, 30) || undefined;
  const maxUnitPrice = numOrNull(input.maxUnitPrice);
  // What the PIM checks each match against: the rep's words, else the parts given. A
  // relaxed search drops the relaxed words too, or the check would reject what it allows.
  const userRequest = cleanText(input.request, 200);
  const requestFor = (filters) => (!filters.relaxed && userRequest)
    || [filters.color, filters.brand, productType].filter(Boolean).join(' ');
  const limitations = [];
  const deadline = Date.now() + RECOMMEND_SEARCH_MS;

  // Filters to try, strictest first: drop the colour, then the brand, then both, only
  // when nothing matched with them
  const filterSets = [{ brand, color, size }];
  if (color) filterSets.push({ brand, size, relaxed: 'color' });
  if (brand) filterSets.push({ color, size, relaxed: 'brand' });
  if (color && brand) filterSets.push({ size, relaxed: 'both' });

  let found = [];
  let usedFilters = filterSets[0];
  let ignored = [];
  let checked = false;
  for (const filters of filterSets) {
    let result;
    try {
      result = await searchPimRanked({
        query: productType,
        brand: filters.brand,
        color: filters.color,
        size: filters.size,
        preferB2b: true,
        request: requestFor(filters),
        limit: 20,
        deadline,
      });
    } catch (err) {
      // Stop: a looser search after a failed strict one would claim the colour / brand
      // had nothing, which was never checked
      console.warn('[recommend] search failed', err?.code || err?.message);
      return notFound('recommend_st1_products', input, [source(PIM_SOURCE)], [
        'The ST1 PIM did not answer the search; try again in a moment.',
      ]);
    }
    ignored = result.ignored;
    // Checked by the PIM (rows carry fit): every row it kept is what was asked for.
    // Unchecked (Jev down / an older PIM): fall back to the name match.
    const isChecked = p => typeof p.fit === 'number';
    const byCode = new Map();
    for (const row of result.rows) {
      const { p } = row;
      if (!p.code || byCode.has(p.code)) continue;
      if (isChecked(p) || !p.match || TYPE_MATCHES.has(p.match)) byCode.set(p.code, row);
    }
    if (byCode.size) {
      found = [...byCode.values()];
      usedFilters = filters;
      checked = result.rows.some(({ p }) => isChecked(p));
      break;
    }
  }
  if (!found.length) {
    return notFound('recommend_st1_products', input, [source(PIM_SOURCE)], [
      `No ${productType} found in the ST1 PIM${brand ? ` from ${brand}` : ''}${color ? ` in ${color}` : ''}. Try another word for it, or ask for a named product.`,
    ]);
  }
  if (!checked) limitations.push('The results could not be checked against the request: some may not be exactly what was asked for.');
  if (usedFilters.relaxed === 'color') {
    limitations.push(`No ${productType}${brand ? ` from ${brand}` : ''} comes in ${color}: these are the closest, in other colours.`);
  } else if (usedFilters.relaxed === 'brand') {
    limitations.push(`No ${brand} ${productType}${color ? ` in ${color}` : ''}: these are from other brands.`);
  } else if (usedFilters.relaxed === 'both') {
    limitations.push(`No ${brand} ${productType}, and none in ${color}: these are other ${productType} options.`);
  }

  // A varied set to price: 2 per brand, 1 per product family (search rows are { p, score })
  const toPrice = pickVaried(found, {
    count: RECOMMEND_PRICED,
    // Same-family duplicates only to reach the options shown, never to fill the priced 8
    fillAnyUpTo: RECOMMEND_MAX,
    perBrand: 2,
    brandOf: r => r.p.brand,
    familyOf: r => familyKeyOf(r.p.name, r.p.brand),
  });

  let rows = await pricePimSearchRows(toPrice, {
    ignored,
    option: pricingOptionOf(usedFilters),
    deadline,
  }).catch(() => []);
  if (maxUnitPrice != null) {
    const within = rows.filter(r => r.ourPrice == null || r.ourPrice <= maxUnitPrice);
    if (within.length) rows = within;
    else limitations.push(`Nothing under $${maxUnitPrice.toFixed(2)} each: these are the closest.`);
  }
  const inStockOrUnknown = rows.filter(r => r.stockStatus !== 'outofstock');
  if (inStockOrUnknown.length >= 2) rows = inStockOrUnknown;
  else if (rows.length > inStockOrUnknown.length) limitations.push('Some options are out of stock at the vendor.');
  if (!rows.length) {
    return notFound('recommend_st1_products', input, [source(PIM_SOURCE)], [
      ...limitations,
      `Found ${productType} in the ST1 PIM, but their pricing did not come back. Try again.`,
    ]);
  }

  const options = rows.slice(0, RECOMMEND_MAX).map(row => recommendOptionOf(row, quantity));
  if (options.some(o => o.b2bPrice == null)) {
    limitations.push('Options without a B2B price have no selling price to quote; Team Store / MSRP are reference only.');
  }
  return ok('recommend_st1_products', {
    status: 'ok',
    query: input,
    result: {
      productType,
      quantity,
      checked,
      filters: { brand: usedFilters.brand || null, color: usedFilters.color || null, size: usedFilters.size || null },
      options,
    },
    sources: [source(PIM_SOURCE)],
    limitations,
  });
}

export const AI_TOOLS = [
  {
    name: 'search_st1_knowledge',
    description: 'Search the safe ST1 knowledge layer across permitted read-only business domains. Use this before answering broad ST1 questions that may require internal product, pricing, vendor, brand, customer, or policy context.',
    permission: 'knowledge:read',
    readOnly: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 2, maxLength: 200, description: 'Business question or search term.' },
        domains: {
          type: 'array',
          maxItems: 7,
          uniqueItems: true,
          description: 'Optional knowledge domains to search. Omit to search safe default domains.',
          items: { type: 'string', enum: ['products', 'pricing', 'vendors', 'brands', 'customers', 'policies', 'documents'] },
        },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'Maximum results per domain.' },
      },
    },
    handler: searchSt1Knowledge,
  },
  {
    name: 'get_st1_pricing',
    description: 'Fast cost / list / MAP / inventory lookup for a NAMED product or model (e.g. "Spalding TF-1000", a SKU) from the ST1 PIM catalog (same source Edgar quotes from), falling back to the dealer price lists and then Zoho Books when the PIM has no match. Returns dealer cost, our price, MAP, stock, and vendorRates. Use this for "what\'s our cost" or "what\'s the price" of a specific product — do not call Edgar unless the user wants a formal quote. For a kind of product ("basketballs", "black Nike t-shirts") use recommend_st1_products instead.',
    permission: 'pricing:read',
    readOnly: true,
    input_schema: {
      ...PRODUCT_LOOKUP_SCHEMA,
      properties: {
        ...PRODUCT_LOOKUP_SCHEMA.properties,
        includeAlternatives: { type: 'boolean', description: 'Return close matches when the first match may not be exact.' },
      },
    },
    handler: getSt1Pricing,
  },
  {
    name: 'recommend_st1_products',
    description: 'Recommend products of a TYPE from the ST1 PIM catalog: "I need 20 basketballs", "black Nike t-shirts", "softballs for 12", "batting helmets under $40". Picks the matching PIM categories, keeps only products that are that type (not accessories), and returns up to 5 options with B2B price each (or a range by size), the total for the quantity, our cost and margin, stock, tier (good/better/best) and status notes. Use this whenever the user names a kind of product rather than a specific model or SKU, or asks for a recommendation. Use get_st1_pricing for a named model or SKU.',
    permission: 'pricing:read',
    readOnly: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['productType'],
      properties: {
        productType: { type: 'string', minLength: 2, maxLength: 80, description: 'The kind of product, singular, without quantity, brand or colour: "basketball", "t-shirt", "batting helmet".' },
        request: { type: 'string', minLength: 2, maxLength: 200, description: "The user's request in their own words, e.g. \"I need 20 basketballs, any recommendation?\". Each product found is checked against it." },
        quantity: { type: 'integer', minimum: 1, maximum: 100000, description: 'How many they need, only if they said a number in this message (never from memory or an earlier question).' },
        brand: { type: 'string', minLength: 2, maxLength: 100, description: 'Brand, if they named one ("Nike").' },
        color: { type: 'string', minLength: 2, maxLength: 60, description: 'Colour, if they named one ("black").' },
        size: { type: 'string', minLength: 1, maxLength: 30, description: 'Size, if they named one ("XL", "29.5").' },
        maxUnitPrice: { type: 'number', minimum: 0, description: 'Budget per unit in USD, if they gave one.' },
      },
    },
    handler: recommendSt1Products,
  },
  {
    name: 'get_st1_product',
    description: 'Look up a product from the ST1 PIM catalog (falling back to the synced product catalog) — name, SKU, price, inventory, supplier — by product ID, SKU, name, or brand. Does not return dealer cost; use get_st1_pricing for cost.',
    permission: 'product:read',
    readOnly: true,
    input_schema: {
      ...PRODUCT_LOOKUP_SCHEMA,
      properties: {
        ...PRODUCT_LOOKUP_SCHEMA.properties,
        includeAlternatives: { type: 'boolean', description: 'Return close product matches.' },
      },
    },
    handler: getSt1Product,
  },
  {
    name: 'get_st1_vendor',
    description: 'Return vendor or supplier context from the ST1 PIM supplier directory, Zoho Books item vendor fields, and product catalog brands. Does not expose credentials.',
    permission: 'vendor:read',
    readOnly: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        vendorName: { type: 'string', minLength: 2, maxLength: 120, description: 'Vendor, supplier, manufacturer, or brand name.' },
        productSku: { type: 'string', minLength: 1, maxLength: 80, description: 'SKU used to infer vendor context from an item.' },
        query: { type: 'string', minLength: 2, maxLength: 160, description: 'General vendor lookup query.' },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      },
      anyOf: [
        { required: ['vendorName'] },
        { required: ['productSku'] },
        { required: ['query'] },
      ],
    },
    handler: getSt1Vendor,
  },
  {
    name: 'get_st1_brand',
    description: 'Return ST1 brand guidance or product-catalog brand context for a named brand. Use ST1 brand guidance for customer-facing copy and positioning questions.',
    permission: 'brand:read',
    readOnly: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        brandName: { type: 'string', minLength: 2, maxLength: 100, description: 'Brand name, such as ST1 Sports or a product brand.' },
        query: { type: 'string', minLength: 2, maxLength: 120, description: 'Brand search term.' },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      },
      anyOf: [
        { required: ['brandName'] },
        { required: ['query'] },
      ],
    },
    handler: getSt1Brand,
  },
  {
    name: 'get_st1_customer',
    description: 'Look up a customer, contact, or lead from permitted ST1 customer sources. Requires customer read scope and omits private notes unless explicitly permitted.',
    permission: 'customer:read',
    readOnly: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        customerId: { type: 'string', minLength: 1, maxLength: 80, description: 'ST1 local customer/contact ID.' },
        email: { type: 'string', minLength: 3, maxLength: 180, description: 'Customer email address.' },
        query: { type: 'string', minLength: 2, maxLength: 160, description: 'Name, organization, or email search term.' },
        includeNotes: { type: 'boolean', description: 'Include private notes. Requires customer:read:notes.' },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      },
      anyOf: [
        { required: ['customerId'] },
        { required: ['email'] },
        { required: ['query'] },
      ],
    },
    handler: getSt1Customer,
  },
  {
    name: 'get_st1_policy',
    description: 'Return an internal ST1 policy or operating guide relevant to AI usage, pricing, brand voice, customer data, sponsorship calculations, or sales talk tracks.',
    permission: 'policy:read',
    readOnly: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['policyType'],
      properties: {
        policyType: {
          type: 'string',
          enum: ['ai_tool_safety', 'pricing', 'brand_voice', 'customer_data', 'sponsorship', 'sales_talk_track'],
          description: 'Policy category to retrieve.',
        },
      },
    },
    handler: getSt1Policy,
  },
];

const TOOL_MAP = new Map(AI_TOOLS.map(tool => [tool.name, tool]));

export const TOOL_USE_GUIDANCE = {
  version: '2026-08-17',
  principle: 'When an authoritative ST1 tool exists for a business question, the AI must call the tool instead of guessing.',
  requiredToolUse: [
    {
      intent: 'Product cost, price, margin, MAP, SKU, or quote-rate lookup',
      tool: 'get_st1_pricing',
    },
    {
      intent: 'Recommend products of a type ("20 basketballs", "black Nike t-shirts"), with prices and totals',
      tool: 'recommend_st1_products',
    },
    {
      intent: 'Product details, availability, catalog link, category, image, or brand field',
      tool: 'get_st1_product',
    },
    {
      intent: 'Vendor, supplier, manufacturer, or source-of-supply context',
      tool: 'get_st1_vendor',
    },
    {
      intent: 'ST1 brand voice, positioning, or brand-specific product context',
      tool: 'get_st1_brand',
    },
    {
      intent: 'Customer, contact, school, lead, or CRM lookup',
      tool: 'get_st1_customer',
    },
    {
      intent: 'Internal policy, AI safety rule, pricing rule, customer-data rule, sponsorship config, or sales talk track',
      tool: 'get_st1_policy',
    },
    {
      intent: 'Uploaded knowledge documents or broad ST1 business search across multiple domains',
      tool: 'search_st1_knowledge',
    },
  ],
  responseRules: [
    'Explain answers in natural language only after receiving tool results.',
    'Cite the returned sources when sources are present.',
    'State limitations from the tool result instead of filling gaps with guesses.',
    'If a tool returns not_found or unavailable, ask a clarifying question or say the authoritative source does not contain the answer.',
    'Do not request or reveal SQL, credentials, tokens, raw upstream responses, or hidden implementation details.',
    'Do not perform writes or propose autonomous writes through this tool layer.',
  ],
};

export function getTool(name) {
  return TOOL_MAP.get(name);
}

export function listToolsForAuth(auth) {
  return AI_TOOLS
    .filter(tool => hasScope(auth, tool.permission))
    .map(tool => publicToolDefinition(tool));
}

export function publicToolDefinition(tool) {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: cloneJson(tool.input_schema),
    permission: tool.permission,
    readOnly: tool.readOnly,
  };
}

export function anthropicToolDefinition(tool) {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: cloneJson(tool.input_schema),
  };
}

export function openAiToolDefinition(tool) {
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: cloneJson(tool.input_schema),
    },
  };
}

export async function invokeTool(tool, input, auth) {
  const permissionError = requireScope(auth, tool.permission);
  if (permissionError) {
    return {
      tool: tool.name,
      ok: false,
      error: permissionError,
    };
  }
  return tool.handler(input, auth);
}

export function listProviderFormats(auth) {
  const permitted = AI_TOOLS.filter(tool => hasScope(auth, tool.permission));
  return {
    neutral: permitted.map(publicToolDefinition),
    anthropic: permitted.map(anthropicToolDefinition),
    openai: permitted.map(openAiToolDefinition),
    mcp: {
      note: 'Expose the neutral tool definitions through an MCP server by registering each name as a read-only tool and forwarding calls to POST /api/ai/tools.',
      tools: permitted.map(publicToolDefinition),
    },
  };
}

export function rawToolCount() {
  return AI_TOOLS.length;
}
