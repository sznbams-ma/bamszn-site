// netlify/functions/stock.mjs
// Public, read-only: GET /api/stock → { stock: { "<productId>": { "<size>": qty } } }
// The shop uses this to mark sizes Sold Out. Sizes not listed aren't tracked.
import { getDatabase } from '@netlify/database';

export default async (req) => {
  if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 });
  try {
    const rows = await getDatabase().sql`SELECT product_id, size, quantity FROM stock`;
    const stock = {};
    for (const r of rows) (stock[r.product_id] ||= {})[r.size] = r.quantity;
    return Response.json({ stock }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.error('Reading stock failed:', err);
    return Response.json({ stock: {} }, { status: 500 });
  }
};

export const config = { path: '/api/stock' };
