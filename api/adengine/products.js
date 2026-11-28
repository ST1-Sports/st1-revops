import { prisma } from '../_lib/prisma.js';
import { setCors } from '../_lib/cors.js';
import { fetchPimProducts, productIdFromSource } from '../_lib/pim-client.js';

export default async function handler(req, res) {
  setCors(res, 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // ── LIST ────────────────────────────────────────────────────────────────────
  if (req.method === 'GET') {
    const { search, page = '1', pageSize = '60' } = req.query;
    const where = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { sku: { contains: search, mode: 'insensitive' } },
            { short_description: { contains: search, mode: 'insensitive' } },
            { brand: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};
    const [products, total] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: { name: 'asc' },
        skip: (parseInt(page) - 1) * parseInt(pageSize),
        take: parseInt(pageSize),
        select: {
          id: true,
          sourceId: true,
          source: true,
          sku: true,
          name: true,
          slug: true,
          price: true,
          regular_price: true,
          sale_price: true,
          cost: true,
          map_price: true,
          on_sale: true,
          stock_status: true,
          stock_quantity: true,
          short_description: true,
          main_image_url: true,
          categories: true,
          brand: true,
          pimUpdatedAt: true,
        },
      }),
      prisma.product.count({ where }),
    ]);
    return res.json({ products, total });
  }

  // ── SYNC FROM PIM ────────────────────────────────────────────────────────────
  if (req.method === 'POST') {
    const { search = "" } = req.body || {};
    let page = 1;
    let synced = 0;
    let errors = 0;

    while (true) {
      let products;
      try {
        products = await fetchPimProducts({ search, page, pageSize: 100 });
      } catch (e) {
        return res.status(400).json({
          ok: false,
          synced,
          errors,
          error: e.message,
          setup: "Set PIM_BASE_URL, optional PIM_PRODUCTS_PATH, and optional PIM_API_TOKEN in Vercel.",
        });
      }

      if (!products.length) break;

      for (const p of products) {
        try {
          const id = productIdFromSource(p.sourceId);
          const existing = await prisma.product.findFirst({
            where: { OR: [{ sourceId: p.sourceId }, { id }] },
            select: { id: true },
          });
          if (existing) {
            await prisma.product.update({ where: { id: existing.id }, data: p });
          } else {
            await prisma.product.create({ data: { id, ...p } });
          }
          synced++;
        } catch (e) {
          console.error(`PIM product ${p.sourceId} upsert failed:`, e.message);
          errors++;
        }
      }
      page++;
      if (products.length < 100) break;
    }

    return res.json({ ok: true, synced, errors, source: "pim" });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}
