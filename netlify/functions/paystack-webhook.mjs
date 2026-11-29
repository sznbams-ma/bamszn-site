// netlify/functions/paystack-webhook.mjs
//
// Paystack calls this URL every time a payment succeeds:
//   https://www.bamszn.xyz/api/paystack-webhook
// (Paystack Dashboard → Settings → API Keys & Webhooks → Live Webhook URL)
//
// It checks the request really came from Paystack (signed with your
// PAYSTACK_SECRET_KEY), saves the order, lowers stock for what was bought,
// and sends you a Telegram message — plus low-stock / sold-out alerts.

import crypto from 'node:crypto';
import { getDatabase } from '@netlify/database';
import { getProducts } from './utils/catalogue.mjs';
import { sendTelegram, escTg, naira, LOW_STOCK } from './utils/telegram.mjs';

function validSignature(rawBody, signature) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readMetadata(data) {
  let meta = data.metadata || {};
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
  const fields = {};
  for (const f of meta.custom_fields || []) fields[f.variable_name] = f.value;
  // Items as sent by the checkout: [{ id, size, qty }]
  const cart = (Array.isArray(meta.cart) ? meta.cart : [])
    .map(it => ({ id: Number(it.id), size: String(it.size || ''), qty: Math.max(0, Math.floor(Number(it.qty) || 0)) }))
    .filter(it => it.id && it.size && it.qty > 0);
  return { fields, cart };
}

// Saves the order and lowers stock in one transaction. Returns null if this
// reference was already processed (Paystack can send the same event twice).
async function recordOrder(order) {
  const db = getDatabase();
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    const ins = await client.query(
      `INSERT INTO orders (reference, amount_ngn, customer_name, email, phone, delivery_state, address, items)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
       ON CONFLICT (reference) DO NOTHING RETURNING reference`,
      [order.reference, order.amountNGN, order.name, order.email, order.phone, order.state, order.address, JSON.stringify(order.cart)]
    );
    if (!ins.rowCount) { await client.query('ROLLBACK'); return null; }

    const stockChanges = [];
    for (const it of order.cart) {
      const before = await client.query(
        'SELECT quantity FROM stock WHERE product_id = $1 AND size = $2 FOR UPDATE', [it.id, it.size]
      );
      if (!before.rowCount) continue; // this size isn't stock-tracked
      const had = before.rows[0].quantity;
      const left = Math.max(had - it.qty, 0);
      await client.query(
        'UPDATE stock SET quantity = $3, updated_at = NOW() WHERE product_id = $1 AND size = $2', [it.id, it.size, left]
      );
      stockChanges.push({ ...it, had, left, oversold: it.qty > had });
    }
    await client.query('COMMIT');
    return stockChanges;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}


export default async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });

  const raw = await req.text();
  if (!validSignature(raw, req.headers.get('x-paystack-signature'))) {
    return new Response('Invalid signature', { status: 401 });
  }

  let event;
  try { event = JSON.parse(raw); } catch { return new Response('Bad JSON', { status: 400 }); }
  if (event.event !== 'charge.success' || !event.data) return new Response('Ignored', { status: 200 });

  const data = event.data;
  let products = [];
  try { products = await getProducts(req); } catch (err) { console.error('Catalogue load failed:', err); }
  const productName = id => (products.find(p => p.id === id)?.name || `Product #${id}`).trim();
  const { fields, cart } = readMetadata(data);
  const order = {
    reference: String(data.reference),
    amountNGN: Math.round((data.amount || 0) / 100),
    name: fields.customer || [data.customer?.first_name, data.customer?.last_name].filter(Boolean).join(' '),
    email: data.customer?.email || '',
    phone: fields.phone || data.customer?.phone || '',
    state: fields.delivery_state || '',
    address: fields.address || '',
    cart
  };

  let stockChanges = [];
  let dbError = null;
  try {
    stockChanges = await recordOrder(order);
    if (stockChanges === null) return new Response('Already processed', { status: 200 });
  } catch (err) {
    console.error('Saving order failed:', err);
    dbError = err;
    stockChanges = [];
  }

  // Order details (items come from the checkout; prices from the catalogue)
  const itemLines = cart.length
    ? cart.map(it => {
        const p = products.find(x => x.id === it.id);
        return `• ${it.qty} × ${escTg(productName(it.id))} — <b>${escTg(it.size)}</b>${p ? ' (' + naira(p.amountNGN * it.qty) + ')' : ''}`;
      }).join('\n')
    : `• ${escTg(fields.items || 'See Paystack dashboard')}`;

  const expectedSubtotal = cart.reduce((s, it) => s + (products.find(x => x.id === it.id)?.amountNGN || 0) * it.qty, 0);
  const priceWarning = cart.length && order.amountNGN < expectedSubtotal
    ? `\n⚠️ <b>Check this order:</b> paid ${naira(order.amountNGN)} but the items cost ${naira(expectedSubtotal)} before shipping.`
    : '';

  const msg =
`🛍 <b>New order — ${naira(order.amountNGN)}</b>

${itemLines}

👤 ${escTg(order.name || '—')}
📞 ${escTg(order.phone || '—')}
✉️ ${escTg(order.email || '—')}
📍 ${escTg(order.state || '—')}
🏠 ${escTg(order.address || '—')}

Ref: <code>${escTg(order.reference)}</code>${priceWarning}${dbError ? '\n⚠️ Stock was NOT updated for this order (database error) — adjust it on /admin.' : ''}`;

  try { await sendTelegram(msg); } catch (err) { console.error('Order alert failed:', err); }

  // Stock alerts
  for (const c of stockChanges) {
    const label = `${escTg(productName(c.id))} — <b>${escTg(c.size)}</b>`;
    let alert = null;
    if (c.oversold) alert = `🚨 <b>Oversold:</b> ${label}\nOrdered ${c.qty} but only ${c.had} were in stock. Now marked Sold Out.`;
    else if (c.left === 0) alert = `❌ <b>Sold out:</b> ${label}\nThe shop now shows this size as Sold Out.`;
    else if (c.left <= LOW_STOCK) alert = `⚠️ <b>Low stock:</b> ${label}\nOnly ${c.left} left.`;
    if (alert) { try { await sendTelegram(alert); } catch (err) { console.error('Stock alert failed:', err); } }
  }

  return new Response('OK', { status: 200 });
};

export const config = { path: '/api/paystack-webhook' };
