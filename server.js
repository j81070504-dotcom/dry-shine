require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const initSqlJs = require('sql.js');
const bcrypt = require('bcryptjs');
const QRCode = require('qrcode');

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'dryshine.db');

const ALLOWED_ORDER_STATUSES = ['New', 'Confirmed', 'In Progress', 'Completed', 'Cancelled'];
const ALLOWED_PAYMENT_STATUSES = ['Payment Pending', 'Payment Received'];

let db = null;

function persistDb() {
  if (!db) return;
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(db.export()));
  fs.renameSync(tmpPath, DB_PATH);
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function execute(sql, params = []) {
  db.run(sql, params);
  persistDb();
}

function parseServiceRow(row) {
  let included = [];
  let notIncluded = [];
  try { included = JSON.parse(row.included_items || '[]'); } catch { included = []; }
  try { notIncluded = JSON.parse(row.not_included_items || '[]'); } catch { notIncluded = []; }
  return {
    id: row.id,
    service_id: row.service_id,
    name: row.name,
    description: row.description,
    vehicle_type: row.vehicle_type,
    price: Number(row.price),
    duration: row.duration,
    included_items: included,
    not_included_items: notIncluded,
    active: Boolean(row.active),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function normalizeItemsArray(input) {
  if (Array.isArray(input)) return input.map((v) => String(v).trim()).filter(Boolean);
  if (typeof input === 'string') return input.split('\n').map((v) => v.trim()).filter(Boolean);
  return [];
}

function normalizePhone(phone) {
  return String(phone || '').replace(/\D/g, '');
}

function generateOrderId() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `DS-${y}${m}${d}-${crypto.randomInt(1000, 9999)}`;
}

async function initDatabase() {
  const SQL = await initSqlJs();
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  db = fs.existsSync(DB_PATH)
    ? new SQL.Database(fs.readFileSync(DB_PATH))
    : new SQL.Database();

  db.run(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT UNIQUE NOT NULL,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      whatsapp TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      vehicle_model TEXT NOT NULL,
      service_id TEXT,
      service TEXT NOT NULL,
      price REAL NOT NULL,
      booking_date TEXT NOT NULL,
      booking_time TEXT NOT NULL,
      address TEXT NOT NULL,
      notes TEXT DEFAULT '',
      payment_status TEXT NOT NULL DEFAULT 'Payment Pending',
      order_status TEXT NOT NULL DEFAULT 'New',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      price REAL NOT NULL,
      duration TEXT NOT NULL,
      included_items TEXT NOT NULL DEFAULT '[]',
      not_included_items TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS business_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      business_name TEXT NOT NULL,
      whatsapp_number TEXT NOT NULL,
      phone_number TEXT NOT NULL,
      currency_symbol TEXT NOT NULL DEFAULT '₹',
      business_description TEXT NOT NULL,
      working_hours TEXT NOT NULL,
      service_area TEXT NOT NULL,
      business_address TEXT NOT NULL,
      social_instagram TEXT DEFAULT '',
      social_facebook TEXT DEFAULT '',
      social_youtube TEXT DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);

  const now = new Date().toISOString();

  if (!queryOne('SELECT id FROM business_settings WHERE id = 1')) {
    db.run(
      `INSERT INTO business_settings (
        id, business_name, whatsapp_number, phone_number, currency_symbol,
        business_description, working_hours, service_area, business_address,
        social_instagram, social_facebook, social_youtube, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'Dry Shine',
        '+919876543210',
        '+919876543210',
        '₹',
        'Dry Shine brings eco-friendly, studio-grade car washing and detailing directly to your doorstep—at home, apartment, or office.',
        'Mon - Sun: 7:00 AM - 8:00 PM',
        'Bengaluru (Indiranagar, Koramangala, HSR Layout, Whitefield, Jayanagar)',
        'Doorstep Mobile Fleet Hub, Bengaluru, Karnataka',
        'https://instagram.com/dryshine',
        'https://facebook.com/dryshine',
        'https://youtube.com/@dryshine',
        now
      ]
    );
  }

  const adminCount = queryOne('SELECT COUNT(*) AS count FROM admin_users');
  if (!adminCount || adminCount.count === 0) {
    const username = (process.env.ADMIN_USERNAME || 'admin').trim();
    const email = (process.env.ADMIN_EMAIL || 'admin@dryshine.com').trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || 'DryShine@2026';
    db.run(
      'INSERT INTO admin_users (username, email, password_hash, created_at) VALUES (?, ?, ?, ?)',
      [username, email, bcrypt.hashSync(password, 10), now]
    );
  }

  const srvCount = queryOne('SELECT COUNT(*) AS count FROM services');
  if (!srvCount || srvCount.count === 0) {
    const defaults = [
      {
        service_id: 'SRV-EXPRESS-HATCH',
        name: 'Express Waterless Exterior',
        description: 'Quick eco-friendly polymer exterior wash, glass shine, and tyre dressing right in your parking spot.',
        vehicle_type: 'Hatchback',
        price: 399,
        duration: '35 mins',
        included: ['Eco-polymer waterless body wash', 'Microfiber buff & streak-free glass', 'Alloy wheel & tyre wipe-down', 'Mirror & exterior trim shine'],
        not_included: ['Interior deep vacuuming', 'Seat shampoo & stain removal', 'Engine bay degreasing']
      },
      {
        service_id: 'SRV-PRO-SEDAN',
        name: 'Dry Shine Signature Wash',
        description: 'Complete exterior waterless gloss wash paired with full cabin vacuuming and dashboard conditioning.',
        vehicle_type: 'Sedan',
        price: 599,
        duration: '50 mins',
        included: ['Full exterior waterless gloss wash', 'Interior floor & seat vacuuming', 'Dashboard & door panel UV dressing', 'Footmat cleaning & tyre polish'],
        not_included: ['Roof liner & upholstery shampoo', 'Ceramic wax coating', 'Underbody pressure wash']
      },
      {
        service_id: 'SRV-SUV-DEEP',
        name: 'SUV Complete Spa',
        description: 'Tailored full-size SUV & MUV doorstep detailing with deep cabin sanitization, glass clarity, and wax gloss.',
        vehicle_type: 'SUV',
        price: 799,
        duration: '65 mins',
        included: ['Exterior eco wash + carnauba spray wax', '3-row deep interior vacuuming', 'AC vent & cupholder detailing', 'Leather/fabric seat wipe & odour freshener'],
        not_included: ['Heavy mud off-road underbody wash', 'Paint correction / machine rubbing']
      },
      {
        service_id: 'SRV-LUXURY-DETAIL',
        name: 'Showroom Ceramic Refresh',
        description: 'Premium doorstep detailing for luxury vehicles with SiO2 ceramic sealant, leather care, and crisp trim finish.',
        vehicle_type: 'Luxury',
        price: 1299,
        duration: '90 mins',
        included: ['pH-neutral polymer wash & clay prep', 'Hydrophobic SiO2 ceramic spray coat', 'pH-balanced leather seat conditioning', 'Precision interior brush & chrome polish'],
        not_included: ['Multi-stage machine polishing', 'PPF installation']
      }
    ];
    for (const s of defaults) {
      db.run(
        `INSERT INTO services (
          service_id, name, description, vehicle_type, price, duration,
          included_items, not_included_items, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        [s.service_id, s.name, s.description, s.vehicle_type, s.price, s.duration, JSON.stringify(s.included), JSON.stringify(s.not_included), now, now]
      );
    }
  }
  persistDb();
}

function requireAdminApi(req, res, next) {
  if (req.session && req.session.admin) return next();
  return res.status(401).json({ error: 'Unauthorized. Please log in as a Dry Shine administrator.' });
}

function requireAdminPage(req, res, next) {
  if (req.session && req.session.admin) return next();
  return res.redirect('/admin/login');
}

app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(
  session({
    name: 'dryshine.sid',
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 12
    }
  })
);

// Public API
app.get('/api/config', async (req, res) => {
  try {
    const settings = queryOne(
      `SELECT business_name, whatsapp_number, phone_number, currency_symbol,
              business_description, working_hours, service_area, business_address,
              social_instagram, social_facebook, social_youtube
       FROM business_settings WHERE id = 1`
    );
    const origin = `${req.protocol}://${req.get('host')}`;
    const qrDataUrl = await QRCode.toDataURL(`${origin}/#book`, {
      margin: 1,
      width: 160,
      color: { dark: '#0A0A0F', light: '#FFFFFF' }
    });
    res.json({ settings, qrDataUrl });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load configuration.' });
  }
});

app.get('/api/services', (req, res) => {
  try {
    const rows = queryAll('SELECT * FROM services WHERE active = 1 ORDER BY price ASC, id ASC');
    res.json({ services: rows.map(parseServiceRow) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load services.' });
  }
});

app.post('/api/orders', (req, res) => {
  try {
    const b = req.body || {};
    const cleanName = String(b.customer_name || '').trim();
    const cleanPhone = String(b.phone || '').trim();
    const cleanWhatsapp = String(b.whatsapp || cleanPhone).trim();
    const cleanVehicleType = String(b.vehicle_type || '').trim();
    const cleanVehicleModel = String(b.vehicle_model || '').trim();
    const cleanServiceId = String(b.service_id || '').trim();
    const cleanDate = String(b.booking_date || '').trim();
    const cleanTime = String(b.booking_time || '').trim();
    const cleanAddress = String(b.address || '').trim();
    const cleanNotes = String(b.notes || '').trim();

    if (!cleanName || normalizePhone(cleanPhone).length < 7 || normalizePhone(cleanWhatsapp).length < 7 || !cleanVehicleType || !cleanVehicleModel || !cleanServiceId || !cleanDate || !cleanTime || cleanAddress.length < 5) {
      return res.status(400).json({ error: 'Please fill in all required booking details (valid phone, vehicle, service, date, time, and full address).' });
    }

    const serviceRow = queryOne('SELECT * FROM services WHERE service_id = ? AND active = 1', [cleanServiceId]);
    if (!serviceRow) {
      return res.status(400).json({ error: 'Selected service is unavailable. Please refresh and choose an active service.' });
    }

    let orderId = generateOrderId();
    while (queryOne('SELECT id FROM orders WHERE order_id = ?', [orderId])) {
      orderId = generateOrderId();
    }

    const now = new Date().toISOString();
    execute(
      `INSERT INTO orders (
        order_id, customer_name, phone, whatsapp, vehicle_type, vehicle_model,
        service_id, service, price, booking_date, booking_time, address, notes,
        payment_status, order_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Payment Pending', 'New', ?, ?)`,
      [orderId, cleanName, cleanPhone, cleanWhatsapp, cleanVehicleType, cleanVehicleModel, serviceRow.service_id, serviceRow.name, Number(serviceRow.price), cleanDate, cleanTime, cleanAddress, cleanNotes, now, now]
    );

    const created = queryOne('SELECT * FROM orders WHERE order_id = ?', [orderId]);
    res.status(201).json({ order: created });
  } catch (err) {
    res.status(500).json({ error: 'Unable to save booking. Please try again.' });
  }
});

app.get('/api/orders/lookup', (req, res) => {
  try {
    const orderId = String(req.query.orderId || '').trim().toUpperCase();
    const phoneInput = normalizePhone(req.query.phone || '');
    if (!orderId || phoneInput.length < 4) {
      return res.status(400).json({ error: 'Enter both your Order ID and phone number.' });
    }
    const row = queryOne(
      `SELECT order_id, customer_name, phone, whatsapp, vehicle_type, vehicle_model,
              service, price, booking_date, booking_time, address, notes,
              payment_status, order_status, created_at, updated_at
       FROM orders WHERE UPPER(order_id) = ?`,
      [orderId]
    );
    if (!row) return res.status(404).json({ error: 'Order not found. Please check your Order ID.' });
    const p1 = normalizePhone(row.phone);
    const p2 = normalizePhone(row.whatsapp);
    const matches = p1 === phoneInput || p2 === phoneInput || (phoneInput.length >= 6 && (p1.endsWith(phoneInput) || p2.endsWith(phoneInput)));
    if (!matches) return res.status(403).json({ error: 'Phone number does not match this Order ID.' });
    res.json({ order: row });
  } catch (err) {
    res.status(500).json({ error: 'Failed to look up order.' });
  }
});

// Admin Auth & API
app.post('/api/admin/login', (req, res) => {
  try {
    const id = String((req.body && req.body.username) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    if (!id || !password) return res.status(400).json({ error: 'Username/email and password are required.' });
    const admin = queryOne('SELECT * FROM admin_users WHERE LOWER(username) = ? OR LOWER(email) = ?', [id, id]);
    if (!admin || !bcrypt.compareSync(password, admin.password_hash)) {
      return res.status(401).json({ error: 'Invalid administrator credentials.' });
    }
    req.session.regenerate((err) => {
      if (err) return res.status(500).json({ error: 'Could not start session.' });
      req.session.admin = { id: admin.id, username: admin.username, email: admin.email };
      return res.json({ admin: req.session.admin });
    });
  } catch (err) {
    res.status(500).json({ error: 'Login failed.' });
  }
});

app.post('/api/admin/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('dryshine.sid');
    res.json({ ok: true });
  });
});

app.get('/api/admin/me', requireAdminApi, (req, res) => res.json({ admin: req.session.admin }));

app.get('/api/admin/stats', requireAdminApi, (req, res) => {
  const stats = queryOne(`
    SELECT
      COUNT(*) AS total_orders,
      COALESCE(SUM(CASE WHEN order_status = 'New' THEN 1 ELSE 0 END), 0) AS new_orders,
      COALESCE(SUM(CASE WHEN order_status = 'Confirmed' THEN 1 ELSE 0 END), 0) AS confirmed_orders,
      COALESCE(SUM(CASE WHEN order_status = 'In Progress' THEN 1 ELSE 0 END), 0) AS in_progress_orders,
      COALESCE(SUM(CASE WHEN order_status = 'Completed' THEN 1 ELSE 0 END), 0) AS completed_orders,
      COALESCE(SUM(CASE WHEN order_status = 'Cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_orders,
      COALESCE(SUM(CASE WHEN payment_status = 'Payment Pending' THEN 1 ELSE 0 END), 0) AS pending_payments,
      COALESCE(SUM(CASE WHEN payment_status = 'Payment Received' THEN 1 ELSE 0 END), 0) AS received_payments,
      COALESCE(SUM(CASE WHEN payment_status = 'Payment Received' THEN price ELSE 0 END), 0) AS total_revenue
    FROM orders
  `);
  res.json({ stats });
});

app.get('/api/admin/orders', requireAdminApi, (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  const orderStatus = String(req.query.order_status || '').trim();
  const paymentStatus = String(req.query.payment_status || '').trim();
  const conditions = [];
  const params = [];
  if (orderStatus && ALLOWED_ORDER_STATUSES.includes(orderStatus)) { conditions.push('order_status = ?'); params.push(orderStatus); }
  if (paymentStatus && ALLOWED_PAYMENT_STATUSES.includes(paymentStatus)) { conditions.push('payment_status = ?'); params.push(paymentStatus); }
  if (search) {
    conditions.push('(LOWER(order_id) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(phone) LIKE ? OR LOWER(vehicle_model) LIKE ? OR LOWER(service) LIKE ? OR LOWER(address) LIKE ?)');
    const like = `%${search}%`;
    params.push(like, like, like, like, like, like);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  res.json({ orders: queryAll(`SELECT * FROM orders ${whereClause} ORDER BY id DESC`, params) });
});

app.put('/api/admin/orders/:orderId', requireAdminApi, (req, res) => {
  const existing = queryOne('SELECT * FROM orders WHERE order_id = ?', [req.params.orderId]);
  if (!existing) return res.status(404).json({ error: 'Order not found.' });
  const b = req.body || {};
  const customer_name = String(b.customer_name ?? existing.customer_name).trim();
  const phone = String(b.phone ?? existing.phone).trim();
  const whatsapp = String(b.whatsapp ?? existing.whatsapp).trim();
  const vehicle_type = String(b.vehicle_type ?? existing.vehicle_type).trim();
  const vehicle_model = String(b.vehicle_model ?? existing.vehicle_model).trim();
  const service = String(b.service ?? existing.service).trim();
  const price = Number(b.price ?? existing.price);
  const booking_date = String(b.booking_date ?? existing.booking_date).trim();
  const booking_time = String(b.booking_time ?? existing.booking_time).trim();
  const address = String(b.address ?? existing.address).trim();
  const notes = String(b.notes ?? existing.notes).trim();
  const order_status = String(b.order_status ?? existing.order_status).trim();
  const payment_status = String(b.payment_status ?? existing.payment_status).trim();

  if (!customer_name || !phone || !vehicle_type || !vehicle_model || !service || !booking_date || !booking_time || !address) {
    return res.status(400).json({ error: 'Required order fields cannot be empty.' });
  }
  if (Number.isNaN(price) || price < 0) return res.status(400).json({ error: 'Invalid price.' });
  if (!ALLOWED_ORDER_STATUSES.includes(order_status)) return res.status(400).json({ error: 'Invalid order status.' });
  if (!ALLOWED_PAYMENT_STATUSES.includes(payment_status)) return res.status(400).json({ error: 'Invalid payment status.' });

  execute(
    `UPDATE orders SET customer_name=?, phone=?, whatsapp=?, vehicle_type=?, vehicle_model=?, service=?, price=?, booking_date=?, booking_time=?, address=?, notes=?, order_status=?, payment_status=?, updated_at=? WHERE order_id=?`,
    [customer_name, phone, whatsapp, vehicle_type, vehicle_model, service, price, booking_date, booking_time, address, notes, order_status, payment_status, new Date().toISOString(), req.params.orderId]
  );
  res.json({ order: queryOne('SELECT * FROM orders WHERE order_id = ?', [req.params.orderId]) });
});

app.delete('/api/admin/orders/:orderId', requireAdminApi, (req, res) => {
  if (!queryOne('SELECT id FROM orders WHERE order_id = ?', [req.params.orderId])) return res.status(404).json({ error: 'Order not found.' });
  execute('DELETE FROM orders WHERE order_id = ?', [req.params.orderId]);
  res.json({ ok: true });
});

app.get('/api/admin/services', requireAdminApi, (req, res) => {
  res.json({ services: queryAll('SELECT * FROM services ORDER BY id ASC').map(parseServiceRow) });
});

app.post('/api/admin/services', requireAdminApi, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  const description = String(b.description || '').trim();
  const vehicle_type = String(b.vehicle_type || '').trim();
  const price = Number(b.price);
  const duration = String(b.duration || '').trim();
  const included = normalizeItemsArray(b.included_items);
  const notIncluded = normalizeItemsArray(b.not_included_items);
  const active = b.active === false || b.active === 0 ? 0 : 1;
  if (!name || !description || !vehicle_type || Number.isNaN(price) || price < 0 || !duration) {
    return res.status(400).json({ error: 'Name, description, vehicle type, valid price, and duration are required.' });
  }
  const serviceId = `SRV-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  execute(
    `INSERT INTO services (service_id, name, description, vehicle_type, price, duration, included_items, not_included_items, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [serviceId, name, description, vehicle_type, price, duration, JSON.stringify(included), JSON.stringify(notIncluded), active, now, now]
  );
  res.status(201).json({ service: parseServiceRow(queryOne('SELECT * FROM services WHERE service_id = ?', [serviceId])) });
});

app.put('/api/admin/services/:serviceId', requireAdminApi, (req, res) => {
  const existing = queryOne('SELECT * FROM services WHERE service_id = ?', [req.params.serviceId]);
  if (!existing) return res.status(404).json({ error: 'Service not found.' });
  const b = req.body || {};
  const name = String(b.name ?? existing.name).trim();
  const description = String(b.description ?? existing.description).trim();
  const vehicle_type = String(b.vehicle_type ?? existing.vehicle_type).trim();
  const price = Number(b.price ?? existing.price);
  const duration = String(b.duration ?? existing.duration).trim();
  const active = b.active !== undefined ? (b.active ? 1 : 0) : existing.active;
  const included = b.included_items !== undefined ? JSON.stringify(normalizeItemsArray(b.included_items)) : existing.included_items;
  const notIncluded = b.not_included_items !== undefined ? JSON.stringify(normalizeItemsArray(b.not_included_items)) : existing.not_included_items;
  if (!name || !description || !vehicle_type || Number.isNaN(price) || price < 0 || !duration) {
    return res.status(400).json({ error: 'All service fields and valid price are required.' });
  }
  execute(
    `UPDATE services SET name=?, description=?, vehicle_type=?, price=?, duration=?, included_items=?, not_included_items=?, active=?, updated_at=? WHERE service_id=?`,
    [name, description, vehicle_type, price, duration, included, notIncluded, active, new Date().toISOString(), req.params.serviceId]
  );
  res.json({ service: parseServiceRow(queryOne('SELECT * FROM services WHERE service_id = ?', [req.params.serviceId])) });
});

app.delete('/api/admin/services/:serviceId', requireAdminApi, (req, res) => {
  if (!queryOne('SELECT id FROM services WHERE service_id = ?', [req.params.serviceId])) return res.status(404).json({ error: 'Service not found.' });
  execute('DELETE FROM services WHERE service_id = ?', [req.params.serviceId]);
  res.json({ ok: true });
});

app.get('/api/admin/settings', requireAdminApi, (req, res) => {
  res.json({ settings: queryOne('SELECT * FROM business_settings WHERE id = 1') });
});

app.put('/api/admin/settings', requireAdminApi, (req, res) => {
  const existing = queryOne('SELECT * FROM business_settings WHERE id = 1');
  const b = req.body || {};
  const business_name = String(b.business_name ?? existing.business_name).trim() || 'Dry Shine';
  const whatsapp_number = String(b.whatsapp_number ?? existing.whatsapp_number).trim();
  const phone_number = String(b.phone_number ?? existing.phone_number).trim();
  const currency_symbol = String(b.currency_symbol ?? existing.currency_symbol).trim() || '₹';
  const business_description = String(b.business_description ?? existing.business_description).trim();
  const working_hours = String(b.working_hours ?? existing.working_hours).trim();
  const service_area = String(b.service_area ?? existing.service_area).trim();
  const business_address = String(b.business_address ?? existing.business_address).trim();
  const social_instagram = String(b.social_instagram ?? existing.social_instagram).trim();
  const social_facebook = String(b.social_facebook ?? existing.social_facebook).trim();
  const social_youtube = String(b.social_youtube ?? existing.social_youtube).trim();
  if (!whatsapp_number || !phone_number || !business_description || !working_hours || !service_area || !business_address) {
    return res.status(400).json({ error: 'All core business contact and area fields are required.' });
  }
  execute(
    `UPDATE business_settings SET business_name=?, whatsapp_number=?, phone_number=?, currency_symbol=?, business_description=?, working_hours=?, service_area=?, business_address=?, social_instagram=?, social_facebook=?, social_youtube=?, updated_at=? WHERE id=1`,
    [business_name, whatsapp_number, phone_number, currency_symbol, business_description, working_hours, service_area, business_address, social_instagram, social_facebook, social_youtube, new Date().toISOString()]
  );
  res.json({ settings: queryOne('SELECT * FROM business_settings WHERE id = 1') });
});

app.put('/api/admin/password', requireAdminApi, (req, res) => {
  const curr = String((req.body && req.body.currentPassword) || '');
  const nextPw = String((req.body && req.body.newPassword) || '');
  if (!curr || nextPw.length < 8) return res.status(400).json({ error: 'Enter current password and new password (min 8 chars).' });
  const admin = queryOne('SELECT * FROM admin_users WHERE id = ?', [req.session.admin.id]);
  if (!admin || !bcrypt.compareSync(curr, admin.password_hash)) return res.status(401).json({ error: 'Current password is incorrect.' });
  execute('UPDATE admin_users SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(nextPw, 10), admin.id]);
  res.json({ ok: true });
});

// Pages
app.get('/admin/login', (req, res) => {
  if (req.session && req.session.admin) return res.redirect('/admin');
  res.sendFile(path.join(__dirname, 'views', 'admin-login.html'));
});

app.get('/admin', requireAdminPage, (req, res) => {
  res.sendFile(path.join(__dirname, 'views', 'admin.html'));
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

initDatabase()
  .then(() => {
    app.listen(PORT, () => console.log(`Dry Shine running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
