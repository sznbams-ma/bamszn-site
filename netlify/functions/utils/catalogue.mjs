// Reads the product list straight from the live site's assets/site.js,
// so the catalogue only ever lives in one place (the file you edit on GitHub).
import vm from 'node:vm';

let cache = null;
let cachedAt = 0;

export function extractProducts(source) {
  const start = source.indexOf('const products = [');
  if (start === -1) throw new Error('Product list not found in site.js');
  const open = source.indexOf('[', start);
  const end = source.indexOf('\n];', open);
  if (end === -1) throw new Error('Product list end not found in site.js');
  const list = vm.runInNewContext('(' + source.slice(open, end + 2) + ')', {}, { timeout: 200 });
  if (!Array.isArray(list)) throw new Error('Product list is not an array');
  return list;
}

export async function getProducts(req) {
  if (cache && Date.now() - cachedAt < 60_000) return cache;
  const base = process.env.URL || new URL(req.url).origin;
  const res = await fetch(new URL('/assets/site.js', base), { cache: 'no-store' });
  if (!res.ok) throw new Error('Could not load site.js: ' + res.status);
  cache = extractProducts(await res.text());
  cachedAt = Date.now();
  return cache;
}
