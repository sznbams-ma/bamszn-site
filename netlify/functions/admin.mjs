// netlify/functions/admin.mjs
// Private API for the /admin stock page. Every request must send the
// ADMIN_PASSWORD (set in Netlify environment variables) as a Bearer token.
//
//   GET  /api/admin                         → { products, stock, orders } (latest 50 orders)
//   POST /api/admin { action: 'save', items: [{ productId, size, quantity|null }] }
//        quantity null/'' = stop tracking that size
//   POST /api/admin { action: 'test' }      → sends a test Telegram message
import crypto from 'node:crypto';
import { getDatabase } from '@netlify/database';
import { getProducts } from './utils/catalogue.mjs';
import { sendTelegram } from './utils/telegram.mjs';

function authorised(req) {
  const pw = process.env.ADMIN_PASSWORD;
  const given = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!pw || !given) return false;
  const a = crypto.createHash('sha256').update(pw).digest();
  const b = crypto.createHash('sha256').update(given).digest();
  return crypto.timingSafeEqual(a, b);
}

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export default async (req) => {
  if (!process.env.ADMIN_PASSWORD) return json({ error: 'ADMIN_PASSWORD is not set in Netlify' }, 500);
  if (!authorised(req)) return json({ error: 'Wrong password' }, 401);

  const db = getDatabase();
  const products = await getProducts(req);

  if (req.method === 'GET') {
    const rows = await db.sql`SELECT product_id, size, quantity FROM stock`;
    const stock = {};
    for (const r of rows) (stock[r.product_id] ||= {})[r.size] = r.quantity;
    const orders = await db.sql`
      SELECT reference, amount_ngn, customer_name, phone, delivery_state, items, created_at
      FROM orders ORDER BY created_at DESC LIMIT 50`;
    return json({ products, stock, orders });
  }

  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  let body;
  try { body = await req.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }

  if (body.action === 'test') {
    try {
      await sendTelegram('✅ <b>Bam.szn alerts are working.</b>\nYou will get a message here for every paid order and when stock runs low.');
      return json({ ok: true });
    } catch (err) {
      return json({ error: err.message }, 502);
    }
  }

  if (body.action === 'save') {
    const items = Array.isArray(body.items) ? body.items : [];
    let saved = 0;
    for (const it of items) {
      const productId = Number(it.productId);
      const size = String(it.size || '');
      const p = products.find(x => x.id === productId);
      if (!p || !p.sizes.includes(size)) continue;
      const empty = it.quantity === null || it.quantity === '' || it.quantity === undefined;
      if (empty) {
        await db.sql`DELETE FROM stock WHERE product_id = ${productId} AND size = ${size}`;
      } else {
        const q = Math.floor(Number(it.quantity));
        if (!Number.isFinite(q) || q < 0) continue;
        await db.sql`
          INSERT INTO stock (product_id, size, quantity) VALUES (${productId}, ${size}, ${q})
          ON CONFLICT (product_id, size) DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()`;
      }
      saved++;
    }
    return json({ ok: true, saved });
  }

  return json({ error: 'Unknown action' }, 400);
};

export const config = { path: '/api/admin' };
