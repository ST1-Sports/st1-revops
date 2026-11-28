function trimSlash(value = "") {
  return value.replace(/\/+$/, "");
}

function joinPath(base, path) {
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimSlash(base)}${cleanPath}`;
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(String(value).replace(/[$,]/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function pickCategory(product) {
  const category = product.category || product.productCategory || product.type;
  if (category) return [{ name: String(category) }];
  if (Array.isArray(product.categories)) {
    return product.categories.map(item => typeof item === "string" ? { name: item } : item);
  }
  return [];
}

export function normalizePimProduct(product) {
  const sourceId = String(product.id ?? product.productId ?? product.sku ?? product.slug ?? "");
  const price = toNumber(product.price ?? product.listPrice ?? product.regular_price ?? product.msrp);
  const salePrice = toNumber(product.salePrice ?? product.sale_price);
  const cost = toNumber(product.cost ?? product.unitCost);
  const mapPrice = toNumber(product.map ?? product.mapPrice);
  const inventoryQuantity = toNumber(product.stock ?? product.stockQuantity ?? product.stock_quantity);
  const images = Array.isArray(product.images) ? product.images : [];
  const firstImage = product.imageUrl || product.mainImageUrl || images[0]?.url || images[0]?.src || null;

  return {
    sourceId,
    sku: product.sku ? String(product.sku) : null,
    name: String(product.name || product.title || product.sku || "Untitled product"),
    slug: product.slug || null,
    permalink: product.url || product.permalink || null,
    price: price === null ? null : String(price),
    regular_price: price === null ? null : String(price),
    sale_price: salePrice === null ? null : String(salePrice),
    on_sale: Boolean(product.onSale ?? product.on_sale ?? salePrice),
    stock_status: product.stockStatus || product.stock_status || (inventoryQuantity === 0 ? "outofstock" : "instock"),
    stock_quantity: inventoryQuantity,
    short_description: product.description || product.shortDescription || product.short_description || null,
    main_image_url: firstImage,
    images,
    categories: pickCategory(product),
    tags: Array.isArray(product.tags) ? product.tags : [],
    attributes: product.attributes && typeof product.attributes === "object" ? product.attributes : {},
    brand: product.brand || null,
    cost: cost === null ? null : String(cost),
    map_price: mapPrice === null ? null : String(mapPrice),
    source: "pim",
    date_modified: product.updatedAt || product.modifiedAt || product.date_modified
      ? new Date(product.updatedAt || product.modifiedAt || product.date_modified)
      : null,
    pimUpdatedAt: product.updatedAt || product.modifiedAt
      ? new Date(product.updatedAt || product.modifiedAt)
      : null,
  };
}

export function productIdFromSource(sourceId) {
  const numeric = Number(sourceId);
  if (Number.isInteger(numeric) && numeric > 0 && numeric <= 2147483647) return numeric;

  let hash = 0;
  for (const char of String(sourceId || "")) {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  }
  return Math.abs(hash) || 1;
}

export async function fetchPimProducts({ search = "", page = 1, pageSize = 100 } = {}) {
  const baseUrl = process.env.PIM_BASE_URL || process.env.PIM_API_BASE_URL;
  const productsPath = process.env.PIM_PRODUCTS_PATH || "/api/products";
  const token = process.env.PIM_API_TOKEN;

  if (!baseUrl) {
    throw new Error("PIM_BASE_URL not configured");
  }

  const url = new URL(joinPath(baseUrl, productsPath));
  if (search) url.searchParams.set("q", search);
  url.searchParams.set("page", String(page));
  url.searchParams.set("pageSize", String(pageSize));

  const res = await fetch(url, {
    headers: {
      Accept: "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    throw new Error(`PIM products endpoint returned ${contentType || "non-JSON content"}`);
  }

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || data.message || `PIM products endpoint returned ${res.status}`);
  }

  const rows = Array.isArray(data)
    ? data
    : data.products || data.items || data.data || [];

  return rows.map(normalizePimProduct).filter(product => product.sourceId && product.name);
}
