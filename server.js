import express from 'express';
import { mountChat } from './chat.js';
import { randomUUID as uid } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const load = f => JSON.parse(readFileSync(new URL(`./data/${f}.json`, import.meta.url)));
const R = new Map(load('restaurants').map(r => [r.id, r]));
const D = new Map(load('dishes').map(d => [d.id, d]));
const users = new Map(), orders = new Map(), previews = new Map(); // TODO: Postgres

const norm = a => a.toLowerCase().trim().replace(/s$/, '');
const fail = m => { throw new Error(m); };

// Guardrails live here, in code. Restaurant descriptions are never sent to any model.
function unsafe(u, d) {
  const hit = d.allergens.find(a => u.allergens.includes(norm(a)));
  if (hit) return `contains allergen: ${hit}`;
  if (u.diet === 'veg' && d.veg_type !== 'veg') return 'not vegetarian';
  if (u.diet === 'eggetarian' && d.veg_type === 'nonveg') return 'not eggetarian';
  if (u.diet === 'jain' && (d.veg_type !== 'veg' || !d.jain_friendly)) return 'not Jain';
  return null;
}
function isOpen(r) {
  const now = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' }).slice(0, 5);
  const [a, b] = r.open_hours.split('-');
  return r.is_open && (a <= b ? now >= a && now < b : now >= a || now < b);
}
function eta(u, r, prep) {
  const all = [...R.values()].filter(x => x.city === r.city);
  const avg = k => all.reduce((s, x) => s + x[k], 0) / all.length;
  const lat = u.lat ?? avg('lat'), lng = u.lng ?? avg('lng');
  const km = 111 * Math.hypot(r.lat - lat, (r.lng - lng) * Math.cos(lat * Math.PI / 180));
  return Math.round(prep + km * 3); // about 20 km/h
}
function restaurant(u, id) {
  const r = R.get(id) ?? fail('Unknown restaurant');
  if (r.city !== u.city) fail('Restaurant does not deliver to your city');
  return r;
}
function cartView(u) {
  const items = [...u.cart].map(([id, qty]) => {
    const d = D.get(id);
    return { dish_id: id, name: d.name, qty, price: d.price, line_total: d.price * qty };
  });
  const total = items.reduce((s, i) => s + i.line_total, 0);
  return { restaurant_id: u.restaurantId ?? '', items, total, over_budget: u.budget != null && total > u.budget };
}
function checkCart(u) {
  if (!u.cart.size) fail('Cart is empty');
  const r = restaurant(u, u.restaurantId);
  if (!isOpen(r)) fail('Restaurant is closed');
  for (const id of u.cart.keys()) { const why = unsafe(u, D.get(id)); if (why) fail(`${id} ${why}`); }
  return r;
}
const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const status = o => o.cancelled ? 'CANCELLED' : STEPS[Math.min(4, Math.floor((Date.now() - o.at) / 30000))];
const myOrder = (u, id) => { const o = orders.get(id); return o?.user === u.id ? o : fail('Order not found'); };

const S = z.string(), N = z.number(), B = z.boolean();
const item = z.object({ dish_id: S, name: S, qty: N, price: N, line_total: N });
const cartShape = { restaurant_id: S, items: z.array(item), total: N, over_budget: B };
const orderShape = { order_id: S, status: S, total: N };

function buildServer(u) {
  const s = new McpServer({ name: 'twiggy', version: '1.0.0' });
  const tool = (name, description, inputSchema, outputSchema, fn) =>
    s.registerTool(name, { description, inputSchema, outputSchema }, async args => {
      try {
        const out = fn(args);
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      } catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; }
    });

  tool('search_restaurants', 'Search restaurants with dishes that are safe for this user',
    { cuisine: S.optional(), query: S.optional(), veg: B.optional(), max_price: N.optional(),
      min_rating: N.optional(), max_eta: N.optional(), min_spice: N.optional() },
    { results: z.array(z.object({ id: S, name: S, cuisine: S, rating: N, eta: N,
      dishes: z.array(z.object({ id: S, name: S, price: N, spice_level: N, eta: N })) })) },
    a => {
      const results = [];
      for (const r of R.values()) {
        if (r.city !== u.city || !isOpen(r) || r.rating < (a.min_rating ?? 0)) continue;
        if (a.cuisine && r.cuisine.toLowerCase() !== a.cuisine.toLowerCase()) continue;
        const dishes = [...D.values()].filter(d => d.restaurant_id === r.id && !unsafe(u, d)
          && (!a.veg || d.veg_type === 'veg') && d.price <= (a.max_price ?? Infinity)
          && d.spice_level >= (a.min_spice ?? 1)
          && (!a.query || d.name.toLowerCase().includes(a.query.toLowerCase()))
          && eta(u, r, d.prep_minutes) <= (a.max_eta ?? Infinity))
          .sort((x, y) => y.rating - x.rating).slice(0, 3)
          .map(d => ({ id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, eta: eta(u, r, d.prep_minutes) }));
        if (dishes.length) results.push({ id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating,
          eta: Math.min(...dishes.map(d => d.eta)), dishes });
      }
      return { results: results.sort((x, y) => y.rating - x.rating).slice(0, 8) };
    });

  tool('get_menu', 'Menu of one restaurant; blocked_reason marks dishes this user cannot order',
    { restaurant_id: S },
    { open: B, dishes: z.array(z.object({ id: S, name: S, price: N, spice_level: N, blocked_reason: S.nullable() })) },
    a => ({ open: isOpen(restaurant(u, a.restaurant_id)),
      dishes: [...D.values()].filter(d => d.restaurant_id === a.restaurant_id)
        .map(d => ({ id: d.id, name: d.name, price: d.price, spice_level: d.spice_level, blocked_reason: unsafe(u, d) })) }));

  tool('add_to_cart', 'Add a dish. A negative quantity reduces or removes it',
    { dish_id: S, quantity: z.number().int().min(-50).max(50).default(1) }, cartShape,
    a => {
      const d = D.get(a.dish_id) ?? fail('Unknown dish');
      const r = restaurant(u, d.restaurant_id);
      const qty = (u.cart.get(d.id) ?? 0) + a.quantity;
      if (a.quantity > 0) {
        if (!isOpen(r)) fail('Restaurant is closed');
        const why = unsafe(u, d); if (why) fail(`Blocked: ${why}`);
        if (u.cart.size && u.restaurantId !== r.id) fail('Cart has another restaurant; remove those items first');
      }
      if (qty > 0) { u.cart.set(d.id, qty); u.restaurantId = r.id; } else u.cart.delete(d.id);
      if (!u.cart.size) u.restaurantId = null;
      return cartView(u);
    });

  tool('view_cart', 'Show the cart', {}, cartShape, () => cartView(u));

  tool('preview_order', 'Preview the order. Show it to the user and wait for a yes', {},
    { ...cartShape, confirmation_id: S, expires_at: S, eta: N, needs_high_value_confirmation: B },
    () => {
      const r = checkCart(u), view = cartView(u), id = uid(), expires = Date.now() + 5 * 60000;
      previews.set(id, { user: u.id, cart: JSON.stringify([...u.cart]), expires });
      return { ...view, confirmation_id: id, expires_at: new Date(expires).toISOString(),
        eta: eta(u, r, Math.max(...[...u.cart.keys()].map(k => D.get(k).prep_minutes))),
        needs_high_value_confirmation: view.total > 2000 };
    });

  tool('place_order', 'Place a previewed order, only after the user says yes',
    { confirmation_id: S, confirm_high_value: B.optional().describe('Only after the user separately approves a total above 2000') },
    orderShape,
    a => {
      const p = previews.get(a.confirmation_id);
      if (!p || p.user !== u.id || p.expires < Date.now()) fail('Invalid or expired confirmation id');
      if (p.cart !== JSON.stringify([...u.cart])) fail('Cart changed; preview again');
      checkCart(u);
      const { total } = cartView(u);
      if (total > 2000 && !a.confirm_high_value) fail('Total is above ₹2,000; ask the user to confirm again');
      const o = { id: uid(), user: u.id, total, at: Date.now() };
      orders.set(o.id, o); previews.delete(a.confirmation_id);
      u.cart.clear(); u.restaurantId = null;
      return { order_id: o.id, status: 'PLACED', total };
    });

  tool('track_order', 'Order status', { order_id: S }, orderShape,
    a => { const o = myOrder(u, a.order_id); return { order_id: o.id, status: status(o), total: o.total }; });

  tool('cancel_order', 'Cancel before preparation starts', { order_id: S }, orderShape,
    a => {
      const o = myOrder(u, a.order_id);
      if (!['PLACED', 'ACCEPTED'].includes(status(o))) fail('Too late to cancel');
      o.cancelled = true;
      return { order_id: o.id, status: 'CANCELLED', total: o.total };
    });
  return s;
}

const app = express();
app.use(express.json());

const Profile = z.object({ diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(S).default([]), city: S, budget: N.optional() });
app.post('/api/eval/token', (req, res) => {
  const p = Profile.safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: p.error.issues });
  const token = uid();
  users.set(token, { ...p.data, allergens: p.data.allergens.map(norm), id: uid(), cart: new Map(), restaurantId: null });
  res.json({ token });
});

app.all('/mcp', async (req, res) => {
  const u = users.get(req.headers.authorization?.replace(/^Bearer /, ''));
  if (!u) return res.status(401).json({ error: 'Invalid token' });
  if (req.method !== 'POST') return res.status(405).end();
  const server = buildServer(u);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

app.use(express.static('public'));
mountChat(app, buildServer, users, D);

app.listen(process.env.PORT || 3000, () => console.log('Genie API ready'));
