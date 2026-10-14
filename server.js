import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import path from 'path';

const app = express();
const PORT = process.env.PORT || 3000;
const PAYWALL_ENABLED = String(process.env.PAYWALL_ENABLED || 'false').toLowerCase() === 'true';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const APP_VERSION = '6.3.1';
const RUN_PROVIDER_SELF_TEST = String(process.env.RUN_PROVIDER_SELF_TEST || '').toLowerCase() === 'true';
const ROOT_DIR = process.cwd();

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const STRIPE_PRICE_MONTHLY = process.env.STRIPE_PRICE_MONTHLY || '';
const STRIPE_PRICE_YEARLY = process.env.STRIPE_PRICE_YEARLY || '';
const APP_URL = String(process.env.APP_URL || '').replace(/\/$/, '');
const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || STRIPE_SECRET_KEY;
const stripeConfigured = Boolean(STRIPE_SECRET_KEY);
const stripeMode = STRIPE_SECRET_KEY.startsWith('sk_live_') ? 'live' : STRIPE_SECRET_KEY.startsWith('sk_test_') ? 'test' : 'unknown';
const STRIPE_CURRENCY = String(process.env.STRIPE_CURRENCY || 'usd').toLowerCase();

const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_PUBLISHABLE_KEY = String(process.env.SUPABASE_PUBLISHABLE_KEY || '');
const ANALYTICS_INGEST_SECRET = String(process.env.ANALYTICS_INGEST_SECRET || '');
const supabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);
const analyticsConfigured = Boolean(supabaseConfigured && ANALYTICS_INGEST_SECRET);
const analyticsAttempts = new Map();

const ADMIN_USERNAME = String(process.env.ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD_SALT = String(process.env.ADMIN_PASSWORD_SALT || '').trim();
const ADMIN_PASSWORD_HASH = String(process.env.ADMIN_PASSWORD_HASH || '').trim();
const JESS_ADMIN_USERNAME = String(process.env.JESS_ADMIN_USERNAME || '').trim();
const JESS_ADMIN_PASSWORD_SALT = String(process.env.JESS_ADMIN_PASSWORD_SALT || '').trim();
const JESS_ADMIN_PASSWORD_HASH = String(process.env.JESS_ADMIN_PASSWORD_HASH || '').trim();

const adminAccounts = [
  { username: ADMIN_USERNAME, salt: ADMIN_PASSWORD_SALT, hash: ADMIN_PASSWORD_HASH },
  { username: JESS_ADMIN_USERNAME, salt: JESS_ADMIN_PASSWORD_SALT, hash: JESS_ADMIN_PASSWORD_HASH }
].filter(account => account.username && account.salt && account.hash);

const adminConfigured = Boolean(adminAccounts.length && ACCESS_TOKEN_SECRET);
const adminAttempts = new Map();

const BRAVE_API_KEY = process.env.BRAVE_API_KEY || '';
const SERPAPI_KEY = process.env.SERPAPI_KEY || '';
const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || '';
const GOOGLE_CX = process.env.GOOGLE_CX || '';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || GOOGLE_API_KEY || '';
const GEMINI_VISION_MODEL = process.env.GEMINI_VISION_MODEL || 'gemini-3.8-flash';
const GEMINI_VISION_MODELS = [...new Set([GEMINI_VISION_MODEL, 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3.1-flash-lite'])];
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || '';
const GROQ_VISION_FALLBACKS = [];
const visionConfigured = Boolean(GROQ_API_KEY);
let activeVisionModel = null;
let localImageClassifierPromise = null;

const providerConfig = {
  serpapi: Boolean(SERPAPI_KEY),
  brave: Boolean(BRAVE_API_KEY),
  googleCustomSearch: Boolean(GOOGLE_API_KEY && GOOGLE_CX)
};

app.use(cors({ origin: ALLOWED_ORIGIN === '*' ? true : ALLOWED_ORIGIN, credentials: true }));

function verifyStripeSignature(rawBody, header, secret, toleranceSeconds = 300) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(String(header).split(',').map(part => part.split('=')));
  const timestamp = Number(parts.t || 0);
  const signature = String(parts.v1 || '');
  if (!timestamp || !signature) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > toleranceSeconds) return false;

  const payload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  if (expected.length !== signature.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripeConfigured || !STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({ ok: false, error: 'Stripe webhook is not configured' });
  }

  try {
    if (!verifyStripeSignature(req.body, req.headers['stripe-signature'], STRIPE_WEBHOOK_SECRET)) {
      return res.status(400).send('Webhook Error: invalid signature');
    }
    const event = JSON.parse(req.body.toString('utf8'));
    if (['checkout.session.completed', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.payment_failed'].includes(event.type)) {
      console.log(`Stripe webhook: ${event.type}`);
    }
    return res.json({ received: true });
  } catch (error) {
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }
});

app.use(express.json({ limit: '5mb' }));



async function stripeRequest(pathname, { method = 'GET', form = null } = {}) {
  if (!STRIPE_SECRET_KEY) throw new Error('Stripe is not configured');
  const headers = {
    Authorization: `Bearer ${STRIPE_SECRET_KEY}`
  };
  let body;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }

  const response = await fetch(`https://api.stripe.com${pathname}`, {
    method,
    headers,
    body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `Stripe request failed (${response.status})`);
  }
  return data;
}


const ANALYTICS_EVENTS = new Set([
  'page_view',
  'login_success',
  'signup_success',
  'checkout_started',
  'subscription_activated',
  'photo_uploaded',
  'photo_identified',
  'lens_opened',
  'ebay_sold_opened',
  'value_analyzed',
  'item_saved'
]);

function analyticsRateAllowed(req) {
  const key = String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const current = analyticsAttempts.get(key);
  if (!current || now - current.startedAt > 60 * 1000) {
    analyticsAttempts.set(key, { startedAt: now, attempts: 1 });
    return true;
  }
  current.attempts += 1;
  return current.attempts <= 120;
}

function sameOriginAnalyticsRequest(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  try {
    return new URL(origin).host === req.get('host');
  } catch {
    return false;
  }
}

function analyticsMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, 12)
      .filter(([key]) => /^[a-zA-Z0-9_]{1,40}$/.test(key))
      .map(([key, raw]) => {
        if (typeof raw === 'boolean' || typeof raw === 'number') return [key, raw];
        return [key, String(raw ?? '').slice(0, 120)];
      })
  );
}

function analyticsReferrerHost(raw) {
  try {
    return raw ? new URL(String(raw)).host.slice(0, 255) : '';
  } catch {
    return '';
  }
}

async function analyticsRpc(functionName, body) {
  if (!analyticsConfigured) throw new Error('Analytics is not configured');
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${functionName}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'Content-Type': 'application/json',
      'x-analytics-key': ANALYTICS_INGEST_SECRET
    },
    body: JSON.stringify(body)
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error(data?.message || data?.error || `Analytics request failed (${response.status})`);
  return data;
}

async function getSupabaseUser(req) {
  if (!supabaseConfigured) return null;
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  if (!token) return null;

  const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      Authorization: `Bearer ${token}`
    }
  });
  if (!response.ok) return null;
  return await response.json();
}

async function findStripeEntitlementForUser(user) {
  if (!stripeConfigured || !user?.id || !user?.email) return null;

  const customers = await stripeRequest(`/v1/customers?email=${encodeURIComponent(user.email)}&limit=100`);
  const customer = (customers.data || []).find(c => c.metadata?.scrap_user_id === user.id);
  if (!customer) return null;

  const subscriptions = await stripeRequest(`/v1/subscriptions?customer=${encodeURIComponent(customer.id)}&status=all&limit=100`);
  const subscription = (subscriptions.data || []).find(subscriptionIsActive);
  if (!subscription) return { active: false, customerId: customer.id };

  const subscriptionPrice = subscription.items?.data?.[0]?.price || {};
  const interval = subscriptionPrice.recurring?.interval || '';
  const plan = interval === 'year' ? 'yearly' : interval === 'month' ? 'monthly' : 'subscriber';
  return {
    active: true,
    user: { id: user.id, email: user.email },
    customerId: customer.id,
    subscription,
    plan
  };
}

function userAccessSignature(payload) {
  if (!ACCESS_TOKEN_SECRET) return '';
  return crypto.createHmac('sha256', ACCESS_TOKEN_SECRET).update(payload).digest('base64url');
}

function makeUserAccessToken(user) {
  const payload = Buffer.from(JSON.stringify({
    id: user.id,
    email: user.email,
    exp: Date.now() + 30 * 60 * 1000
  })).toString('base64url');
  return `${payload}.${userAccessSignature(payload)}`;
}

function readUserAccess(req) {
  const token = parseCookies(req).scrap_user_access || '';
  const splitAt = token.lastIndexOf('.');
  if (splitAt <= 0) return null;
  const payload = token.slice(0, splitAt);
  const signature = token.slice(splitAt + 1);
  const expected = userAccessSignature(payload);
  if (!expected || signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.id || !data?.email || Number(data.exp || 0) < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function setUserAccessCookie(req, res, user) {
  const secure = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = [
    `scrap_user_access=${encodeURIComponent(makeUserAccessToken(user))}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=1800'
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearUserAccessCookie(req, res) {
  const secure = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = ['scrap_user_access=', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function parseCookies(req) {
  const header = String(req.headers.cookie || '');
  return Object.fromEntries(
    header.split(';').map(part => part.trim()).filter(Boolean).map(part => {
      const index = part.indexOf('=');
      return index === -1 ? [part, ''] : [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
    })
  );
}


function adminSignature(username) {
  if (!ACCESS_TOKEN_SECRET) return '';
  return crypto.createHmac('sha256', ACCESS_TOKEN_SECRET).update(`admin:${username}`).digest('base64url');
}

function makeAdminToken(username) {
  return `${username}.${adminSignature(username)}`;
}

function readAdminUsername(req) {
  const token = parseCookies(req).scrap_admin || '';
  const splitAt = token.lastIndexOf('.');
  if (splitAt <= 0) return '';
  const username = token.slice(0, splitAt);
  const signature = token.slice(splitAt + 1);
  const expected = adminSignature(username);
  if (!expected || signature.length !== expected.length) return '';
  const valid = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  return valid && adminAccounts.some(account => account.username === username) ? username : '';
}

function setAdminCookie(req, res, username) {
  const secure = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = [
    `scrap_admin=${encodeURIComponent(makeAdminToken(username))}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=2592000'
  ];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function clearAdminCookie(req, res) {
  const secure = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = ['scrap_admin=', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

function verifyAdminPassword(username, password) {
  if (!adminConfigured) return false;
  const account = adminAccounts.find(candidate => candidate.username === username);
  if (!account) return false;
  try {
    const actual = crypto.scryptSync(String(password || ''), Buffer.from(account.salt, 'hex'), 32).toString('hex');
    if (actual.length !== account.hash.length) return false;
    return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(account.hash));
  } catch {
    return false;
  }
}

function adminRateKey(req) {
  return String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
}

function adminLoginAllowed(req) {
  const key = adminRateKey(req);
  const now = Date.now();
  const current = adminAttempts.get(key);
  if (!current || now - current.startedAt > 15 * 60 * 1000) {
    adminAttempts.set(key, { startedAt: now, attempts: 0 });
    return true;
  }
  return current.attempts < 5;
}

function recordAdminFailure(req) {
  const key = adminRateKey(req);
  const now = Date.now();
  const current = adminAttempts.get(key);
  if (!current || now - current.startedAt > 15 * 60 * 1000) {
    adminAttempts.set(key, { startedAt: now, attempts: 1 });
  } else {
    current.attempts += 1;
  }
}

function clearAdminFailures(req) {
  adminAttempts.delete(adminRateKey(req));
}

function accessSignature(sessionId) {
  if (!ACCESS_TOKEN_SECRET) return '';
  return crypto.createHmac('sha256', ACCESS_TOKEN_SECRET).update(sessionId).digest('base64url');
}

function makeAccessToken(sessionId) {
  return `${sessionId}.${accessSignature(sessionId)}`;
}

function readAccessSessionId(req) {
  const token = parseCookies(req).scrap_access || '';
  const splitAt = token.lastIndexOf('.');
  if (splitAt <= 0) return '';
  const sessionId = token.slice(0, splitAt);
  const signature = token.slice(splitAt + 1);
  const expected = accessSignature(sessionId);
  if (!expected || signature.length !== expected.length) return '';
  const valid = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  return valid ? sessionId : '';
}

function setAccessCookie(req, res, sessionId) {
  const secure = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = [
    `scrap_access=${encodeURIComponent(makeAccessToken(sessionId))}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=31536000'
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAccessCookie(req, res) {
  const secure = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] || '').includes('https');
  const parts = ['scrap_access=', 'HttpOnly', 'SameSite=Lax', 'Path=/', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function subscriptionIsActive(subscription) {
  return Boolean(subscription && ['active', 'trialing'].includes(subscription.status));
}

async function loadEntitlement(req) {
  if (!PAYWALL_ENABLED) return { active: true, admin: false, plan: 'free' };
  const adminUsername = readAdminUsername(req);
  if (adminConfigured && adminUsername) {
    return { active: true, admin: true, plan: 'admin', username: adminUsername };
  }

  const supabaseUser = await getSupabaseUser(req);
  if (supabaseUser) {
    try {
      const linked = await findStripeEntitlementForUser(supabaseUser);
      if (linked?.active) return linked;
      return { active: false, admin: false, user: supabaseUser, reason: 'subscription_inactive' };
    } catch (error) {
      console.warn(`Account entitlement check failed: ${error.message}`);
      return { active: false, admin: false, user: supabaseUser, reason: 'verification_failed' };
    }
  }

  const cachedUser = readUserAccess(req);
  if (cachedUser) {
    return { active: true, admin: false, plan: 'subscriber', user: cachedUser, cached: true };
  }

  if (!stripeConfigured || !ACCESS_TOKEN_SECRET) return { active: false, admin: false, reason: 'billing_not_configured' };
  const sessionId = readAccessSessionId(req);
  if (!sessionId) return { active: false, reason: 'no_access_cookie' };

  try {
    const session = await stripeRequest(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
    if (!session.subscription || !session.customer) return { active: false, reason: 'no_subscription' };
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
    const subscription = await stripeRequest(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
    if (!subscriptionIsActive(subscription)) {
      return { active: false, reason: subscription.status || 'inactive', session, subscription };
    }

    const subscriptionPrice = subscription.items?.data?.[0]?.price || {};
    const priceId = subscriptionPrice.id || '';
    const interval = subscriptionPrice.recurring?.interval || '';
    const plan = interval === 'year'
      ? 'yearly'
      : interval === 'month'
        ? 'monthly'
        : priceId === STRIPE_PRICE_YEARLY
          ? 'yearly'
          : priceId === STRIPE_PRICE_MONTHLY
            ? 'monthly'
            : 'subscriber';
    return { active: true, session, subscription, plan };
  } catch (error) {
    console.warn(`Entitlement check failed: ${error.message}`);
    return { active: false, reason: 'verification_failed' };
  }
}

async function requireSubscription(req, res, next) {
  const entitlement = await loadEntitlement(req);
  if (!entitlement.active) return res.status(402).json({ ok: false, error: 'Active subscription required' });
  req.entitlement = entitlement;
  next();
}

function requestOrigin(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const protocol = forwardedProto || req.protocol || 'https';
  const currentOrigin = `${protocol}://${req.get('host')}`;

  if (!APP_URL) return currentOrigin;
  try {
    return new URL(APP_URL).host === req.get('host') ? APP_URL : currentOrigin;
  } catch {
    return currentOrigin;
  }
}

function numericPlanAmount(rawValue) {
  const raw = String(rawValue || '').trim();
  if (!raw || raw.startsWith('price_')) return null;
  const cleaned = raw.replace(/[^0-9.]/g, '');
  const dollars = Number(cleaned);
  if (!Number.isFinite(dollars) || dollars <= 0) return null;
  return Math.round(dollars * 100);
}

async function publicPlan(rawValue, interval) {
  const raw = String(rawValue || '').trim();
  if (!stripeConfigured || !raw) return null;

  if (raw.startsWith('price_')) {
    const price = await stripeRequest(`/v1/prices/${encodeURIComponent(raw)}`);
    return {
      id: price.id,
      amount: price.unit_amount,
      currency: price.currency,
      interval: price.recurring?.interval || interval,
      intervalCount: price.recurring?.interval_count || 1,
      source: 'price_id'
    };
  }

  const amount = numericPlanAmount(raw);
  if (!amount) return null;
  return {
    id: null,
    amount,
    currency: STRIPE_CURRENCY,
    interval,
    intervalCount: 1,
    source: 'inline'
  };
}

app.get(['/', '/index.html'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

for (const asset of ['style.css', 'gate.js', 'analytics.js', 'manifest.json', 'icon.svg', 'sw.js']) {
  app.get(`/${asset}`, (req, res) => {
    if (asset === 'gate.js' || asset === 'sw.js') res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.sendFile(path.join(ROOT_DIR, asset));
  });
}

app.get('/app.js', requireSubscription, (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.sendFile(path.join(ROOT_DIR, 'app.js'));
});


app.post('/api/admin/login', (req, res) => {
  if (!adminConfigured) {
    return res.status(503).json({ ok: false, error: 'Admin login is not configured' });
  }
  if (!adminLoginAllowed(req)) {
    return res.status(429).json({ ok: false, error: 'Too many login attempts. Try again later.' });
  }

  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const usernameMatch = adminAccounts.some(account => account.username === username);
  const passwordMatch = verifyAdminPassword(username, password);

  if (!usernameMatch || !passwordMatch) {
    recordAdminFailure(req);
    return res.status(401).json({ ok: false, error: 'Invalid admin credentials' });
  }

  clearAdminFailures(req);
  setAdminCookie(req, res, username);
  res.json({ ok: true, admin: true, username });
});

app.post('/api/admin/logout', (req, res) => {
  clearAdminCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/analytics/event', async (req, res) => {
  if (!analyticsConfigured) return res.status(204).end();
  if (!sameOriginAnalyticsRequest(req)) return res.status(403).json({ ok: false, error: 'Cross-origin analytics rejected' });
  if (!analyticsRateAllowed(req)) return res.status(429).json({ ok: false, error: 'Analytics rate limit reached' });

  const eventName = String(req.body?.event || '').trim();
  const sessionKey = String(req.body?.sessionKey || '').trim();
  if (!ANALYTICS_EVENTS.has(eventName)) return res.status(400).json({ ok: false, error: 'Unknown analytics event' });
  if (sessionKey.length < 8 || sessionKey.length > 128) return res.status(400).json({ ok: false, error: 'Invalid analytics session' });

  try {
    const user = await getSupabaseUser(req);
    await analyticsRpc('scrap_analytics_ingest', {
      p_event_name: eventName,
      p_session_key: sessionKey,
      p_user_id: user?.id || null,
      p_path: String(req.body?.path || '').slice(0, 256),
      p_platform: String(req.body?.platform || 'unknown').slice(0, 32),
      p_referrer_host: analyticsReferrerHost(req.body?.referrer),
      p_metadata: analyticsMetadata(req.body?.metadata)
    });
    res.json({ ok: true });
  } catch (error) {
    console.warn(`Analytics ingest failed: ${error.message}`);
    res.status(202).json({ ok: false });
  }
});

app.get('/api/admin/analytics', async (req, res) => {
  if (!readAdminUsername(req)) return res.status(401).json({ ok: false, error: 'Admin access required' });
  if (!analyticsConfigured) return res.status(503).json({ ok: false, error: 'Analytics is not configured' });

  const days = Math.max(1, Math.min(Number(req.query.days || 7), 90));
  try {
    const summary = await analyticsRpc('scrap_analytics_summary', { p_days: days });
    res.json({ ok: true, summary });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/public-config', (req, res) => {
  res.json({
    ok: true,
    supabase: supabaseConfigured ? {
      url: SUPABASE_URL,
      publishableKey: SUPABASE_PUBLISHABLE_KEY
    } : null
  });
});

app.post('/api/access/activate', async (req, res) => {
  try {
    const user = await getSupabaseUser(req);
    if (!user) return res.status(401).json({ ok: false, error: 'Login required' });
    const entitlement = await findStripeEntitlementForUser(user);
    if (!entitlement?.active) return res.status(402).json({ ok: false, error: 'Active subscription required' });
    setUserAccessCookie(req, res, user);
    res.json({ ok: true, plan: entitlement.plan });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/billing/config', async (req, res) => {
  try {
    const [monthly, yearly] = await Promise.all([
      publicPlan(STRIPE_PRICE_MONTHLY, 'month'),
      publicPlan(STRIPE_PRICE_YEARLY, 'year')
    ]);
    res.json({
      ok: true,
      configured: Boolean(stripeConfigured && (monthly || yearly)),
      mode: stripeConfigured ? stripeMode : null,
      monthly,
      yearly
    });
  } catch (error) {
    res.status(500).json({ ok: false, configured: false, error: error.message });
  }
});

app.post('/api/billing/checkout', async (req, res) => {
  try {
    if (!stripeConfigured) return res.status(503).json({ ok: false, error: 'Stripe is not configured' });
    const user = await getSupabaseUser(req);
    if (!user?.id || !user?.email) return res.status(401).json({ ok: false, error: 'Create an account or sign in before subscribing' });

    const plan = String(req.body?.plan || 'monthly').toLowerCase();
    const rawPrice = plan === 'yearly' ? STRIPE_PRICE_YEARLY : STRIPE_PRICE_MONTHLY;
    const interval = plan === 'yearly' ? 'year' : 'month';
    const price = await publicPlan(rawPrice, interval);
    if (!price) return res.status(503).json({ ok: false, error: `${plan} subscription price is not configured` });

    const existingCustomers = await stripeRequest(`/v1/customers?email=${encodeURIComponent(user.email)}&limit=100`);
    let customer = (existingCustomers.data || []).find(c => c.metadata?.scrap_user_id === user.id);
    if (!customer) {
      customer = await stripeRequest('/v1/customers', {
        method: 'POST',
        form: {
          email: user.email,
          'metadata[scrap_user_id]': user.id,
          'metadata[app]': 'scrap_app_ai'
        }
      });
    }

    const origin = requestOrigin(req);
    const form = {
      mode: 'subscription',
      customer: customer.id,
      client_reference_id: user.id,
      'line_items[0][quantity]': '1',
      success_url: `${origin}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/?checkout=cancelled`,
      allow_promotion_codes: 'true'
    };

    if (price.source === 'price_id') {
      form['line_items[0][price]'] = price.id;
    } else {
      form['line_items[0][price_data][currency]'] = price.currency;
      form['line_items[0][price_data][unit_amount]'] = String(price.amount);
      form['line_items[0][price_data][recurring][interval]'] = price.interval;
      form['line_items[0][price_data][product_data][name]'] = `Scrap App AI ${plan === 'yearly' ? 'Yearly' : 'Monthly'}`;
    }

    const session = await stripeRequest('/v1/checkout/sessions', {
      method: 'POST',
      form
    });

    res.json({ ok: true, url: session.url });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/billing/activate', async (req, res) => {
  try {
    if (!stripeConfigured || !ACCESS_TOKEN_SECRET) return res.status(503).json({ ok: false, error: 'Billing access is not configured' });
    const user = await getSupabaseUser(req);
    if (!user?.id) return res.status(401).json({ ok: false, error: 'Login required' });

    const sessionId = String(req.body?.sessionId || '').trim();
    if (!sessionId.startsWith('cs_')) return res.status(400).json({ ok: false, error: 'Invalid checkout session' });

    const session = await stripeRequest(`/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
    if (session.client_reference_id && session.client_reference_id !== user.id) {
      return res.status(403).json({ ok: false, error: 'Checkout session does not belong to this account' });
    }
    if (!session.subscription || !session.customer) return res.status(402).json({ ok: false, error: 'Subscription checkout is not complete' });
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : session.subscription.id;
    const subscription = await stripeRequest(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
    if (!subscriptionIsActive(subscription)) {
      return res.status(402).json({ ok: false, error: `Subscription is ${subscription.status}` });
    }

    setAccessCookie(req, res, sessionId);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get('/api/subscription/status', async (req, res) => {
  const entitlement = await loadEntitlement(req);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    configured: Boolean(stripeConfigured && (STRIPE_PRICE_MONTHLY || STRIPE_PRICE_YEARLY)),
    active: entitlement.active,
    admin: Boolean(entitlement.admin),
    plan: entitlement.active ? entitlement.plan : null,
    reason: entitlement.active ? null : entitlement.reason,
    account: entitlement.user ? { id: entitlement.user.id, email: entitlement.user.email } : null
  });
});

app.post('/api/billing/portal', async (req, res) => {
  try {
    if (!stripeConfigured) return res.status(503).json({ ok: false, error: 'Stripe is not configured' });
    const entitlement = await loadEntitlement(req);
    if (!entitlement.active) return res.status(401).json({ ok: false, error: 'Active subscription required' });
    if (entitlement.admin) return res.status(403).json({ ok: false, error: 'Admin account does not use the billing portal' });

    const customer = entitlement.customerId || (
      typeof entitlement.session?.customer === 'string'
        ? entitlement.session.customer
        : entitlement.session?.customer?.id
    );
    if (!customer) return res.status(409).json({ ok: false, error: 'Billing customer could not be resolved' });
    const portal = await stripeRequest('/v1/billing_portal/sessions', {
      method: 'POST',
      form: {
        customer,
        return_url: requestOrigin(req)
      }
    });
    res.json({ ok: true, url: portal.url });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.post('/api/billing/logout', (req, res) => {
  clearAccessCookie(req, res);
  clearUserAccessCookie(req, res);
  res.json({ ok: true });
});

function cleanPrice(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const match = String(value || '').replace(/,/g, '').match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
  return match ? Number(match[1]) : 0;
}

function extractPrice(text) {
  const s = String(text || '').replace(/,/g, '');
  const matches = [...s.matchAll(/\$\s*(\d+(?:\.\d{1,2})?)/g)].map(m => Number(m[1])).filter(n => n > 0 && n < 50000);
  return matches[0] || 0;
}

function median(numbers) {
  if (!numbers.length) return 0;
  const sorted = [...numbers].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

function priceStats(items) {
  const prices = items.map(x => cleanPrice(x.price)).filter(x => x > 0).sort((a, b) => a - b);
  if (!prices.length) return { low: 0, median: 0, high: 0, average: 0 };
  return {
    low: quantile(prices, 0.2),
    median: median(prices),
    high: quantile(prices, 0.8),
    average: prices.reduce((a, b) => a + b, 0) / prices.length
  };
}

function normalize(items, source) {
  return items.map(item => ({
    source: item.source || source,
    title: item.title || 'Untitled result',
    price: cleanPrice(item.price),
    currency: item.currency || 'USD',
    condition: item.condition || '',
    url: item.url || '',
    image: item.image || '',
    snippet: item.snippet || ''
  })).filter(item => item.title && item.url);
}

async function searchSerpApi(query, limit = 20) {
  if (!SERPAPI_KEY) return [];
  const url = new URL('https://serpapi.com/search.json');
  url.searchParams.set('engine', 'google_shopping');
  url.searchParams.set('q', query);
  url.searchParams.set('gl', 'us');
  url.searchParams.set('hl', 'en');
  url.searchParams.set('num', String(Math.min(Math.max(Number(limit) || 20, 1), 60)));
  url.searchParams.set('api_key', SERPAPI_KEY);

  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || 'SerpApi Google Shopping search failed');

  return normalize((data.shopping_results || []).map(item => ({
    source: 'Google Shopping via SerpApi',
    title: item.title,
    price: item.extracted_price || item.price,
    url: item.link || item.product_link || item.serpapi_product_api,
    image: item.thumbnail,
    condition: item.source || '',
    snippet: item.snippet || item.source || ''
  })), 'Google Shopping via SerpApi');
}

async function searchBrave(query, limit = 20) {
  if (!BRAVE_API_KEY) return [];
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  url.searchParams.set('q', `${query} price for sale marketplace offerup craigslist facebook`);
  url.searchParams.set('count', String(Math.min(Math.max(Number(limit) || 20, 1), 20)));
  url.searchParams.set('country', 'US');
  url.searchParams.set('search_lang', 'en');

  const response = await fetch(url, {
    headers: {
      Accept: 'application/json',
      'X-Subscription-Token': BRAVE_API_KEY
    }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || 'Brave Search failed');

  return normalize((data.web?.results || []).map(item => ({
    source: 'Brave Web Search',
    title: item.title,
    price: extractPrice(`${item.title} ${item.description}`),
    url: item.url,
    image: '',
    snippet: item.description || ''
  })), 'Brave Web Search');
}

async function searchGoogleCustom(query, limit = 10) {
  if (!GOOGLE_API_KEY || !GOOGLE_CX) return [];
  const url = new URL('https://www.googleapis.com/customsearch/v1');
  url.searchParams.set('key', GOOGLE_API_KEY);
  url.searchParams.set('cx', GOOGLE_CX);
  url.searchParams.set('q', `${query} price for sale marketplace offerup craigslist`);
  url.searchParams.set('num', String(Math.min(Math.max(Number(limit) || 10, 1), 10)));

  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'Google Custom Search failed');

  return normalize((data.items || []).map(item => ({
    source: 'Google Custom Search',
    title: item.title,
    price: extractPrice(`${item.title} ${item.snippet}`),
    url: item.link,
    image: item.pagemap?.cse_thumbnail?.[0]?.src || '',
    snippet: item.snippet || ''
  })), 'Google Custom Search');
}


const IDENTIFY_CATEGORIES = new Set(['general', 'tools', 'auto', 'electronics', 'collectibles', 'furniture', 'jewelry', 'scrap']);

function normalizeIdentification(raw = {}) {
  const category = IDENTIFY_CATEGORIES.has(String(raw.category || '').toLowerCase())
    ? String(raw.category).toLowerCase()
    : 'general';
  const visibleText = Array.isArray(raw.visibleText)
    ? raw.visibleText.map(x => String(x).trim()).filter(Boolean).slice(0, 12)
    : [];
  const evidenceSources = Array.isArray(raw.evidenceSources)
    ? raw.evidenceSources.slice(0, 6).map(source => ({
        title: String(source?.title || '').trim().slice(0, 180),
        url: /^https?:\/\//i.test(String(source?.url || '')) ? String(source.url).slice(0, 1000) : ''
      })).filter(source => source.title || source.url)
    : [];
  const lowConfidence = Boolean(raw.lowConfidence);
  const verified = lowConfidence ? false : Boolean(raw.verified);
  const photoVerified = lowConfidence ? false : Boolean(raw.photoVerified);
  const visualConfidence = Math.max(0, Math.min(1, Number(raw.visualConfidence ?? raw.confidence ?? 0)));
  const rawConfidence = Math.max(0, Math.min(1, Number(raw.confidence || visualConfidence || 0)));
  const confidence = verified
    ? Math.min(rawConfidence || 0.5, evidenceSources.length >= 2 ? 0.95 : 0.78)
    : photoVerified
      ? Math.min(Math.max(rawConfidence, visualConfidence), 0.88)
      : Math.min(rawConfidence || 0.25, lowConfidence ? 0.3 : 0.49);
  const itemName = String(raw.itemName || raw.searchQuery || '').trim().slice(0, 180);
  return {
    itemName,
    searchQuery: String(raw.searchQuery || itemName).trim().slice(0, 180),
    brand: String(raw.brand || '').trim().slice(0, 100),
    model: String(raw.model || '').trim().slice(0, 100),
    upc: String(raw.upc || '').replace(/\D/g, '').slice(0, 18),
    category,
    confidence,
    visualConfidence,
    visibleText,
    visualDescription: String(raw.visualDescription || '').trim().slice(0, 700),
    selfVerified: lowConfidence ? false : Boolean(raw.selfVerified),
    lowConfidence,
    lowConfidenceNote: lowConfidence ? 'Low confidence, check manually' : '',
    selfCheck: String(raw.selfCheck || '').trim().slice(0, 700),
    notes: String(raw.notes || '').trim().slice(0, 500),
    verified,
    photoVerified,
    verificationMethod: String(raw.verificationMethod || (verified ? 'web' : photoVerified ? 'photo-self-check' : '')).trim().slice(0, 60),
    verificationReason: String(raw.verificationReason || '').trim().slice(0, 700),
    evidenceSources
  };
}

async function lookupUpcItem(barcode) {
  const upc = String(barcode || '').replace(/\D/g, '');
  if (upc.length < 8 || upc.length > 14) return null;
  const url = new URL('https://api.upcitemdb.com/prod/trial/lookup');
  url.searchParams.set('upc', upc);
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) return null;
  const data = await response.json().catch(() => null);
  const item = data?.items?.[0];
  if (!item?.title) return null;
  return normalizeIdentification({
    itemName: item.title,
    searchQuery: [item.brand, item.title].filter(Boolean).join(' '),
    brand: item.brand || '',
    model: item.model || '',
    upc: item.upc || item.ean || upc,
    category: 'general',
    confidence: 0.98,
    visibleText: [],
    notes: 'Matched from a scanned barcode using UPCitemdb.',
    verified: true,
    verificationReason: 'The scanned barcode returned this catalog item.',
    evidenceSources: [{ title: 'UPCitemdb barcode match', url: 'https://www.upcitemdb.com/' }]
  });
}


function cleanOcrEvidence(value) {
  return String(value || '')
    .replace(/[^a-zA-Z0-9#.+\-_/ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

function meaningfulOcrQuery(value) {
  const cleaned = cleanOcrEvidence(value);
  const tokens = cleaned.split(' ')
    .map(x => x.trim())
    .filter(x => x.length >= 3 && !/^\d+$/.test(x));
  return [...new Set(tokens)].slice(0, 8).join(' ');
}

async function searchUpcItemByText(text) {
  const query = meaningfulOcrQuery(text);
  if (query.length < 3) return null;
  const url = new URL('https://api.upcitemdb.com/prod/trial/search');
  url.searchParams.set('s', query);
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) return null;
  const data = await response.json().catch(() => null);
  const item = data?.items?.[0];
  if (!item?.title) return null;
  return normalizeIdentification({
    itemName: item.title,
    searchQuery: [item.brand, item.model, item.title].filter(Boolean).join(' '),
    brand: item.brand || '',
    model: item.model || '',
    upc: item.upc || item.ean || '',
    category: 'general',
    confidence: 0.78,
    visibleText: cleanOcrEvidence(text).split(' ').slice(0, 12),
    notes: 'Product text produced a catalog candidate; live identity verification is still required.',
    verified: false,
    verificationReason: 'Text-only catalog matching is not enough to verify the physical item.'
  });
}

let discoveredGroqVisionModels = [];
let groqModelDiscoveryAt = 0;
async function groqVisionCandidates() {
  if (!GROQ_API_KEY) return [];
  if (Date.now() - groqModelDiscoveryAt > 15 * 60 * 1000) {
    groqModelDiscoveryAt = Date.now();
    try {
      const response = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${GROQ_API_KEY}` },
        signal: AbortSignal.timeout(7000)
      });
      if (!response.ok) throw new Error(`Model discovery HTTP ${response.status}`);
      const data = await response.json();
      discoveredGroqVisionModels = (data.data || [])
        .filter(model => model.active !== false && /vision|llama-4|llama4|pixtral|vl[-/]/i.test(model.id || ''))
        .map(model => model.id);
      console.log(`Groq model discovery: ${discoveredGroqVisionModels.length} vision candidates`);
    } catch (error) {
      console.warn(`Groq model discovery unavailable: ${error.message}`);
    }
  }
  return [...new Set([...discoveredGroqVisionModels, GROQ_VISION_MODEL, ...GROQ_VISION_FALLBACKS].filter(Boolean))];
}

async function groqVisionRequest(model, imageDataUrl, prompt, maxTokens = 600) {
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      }],
      temperature: 0.1,
      max_completion_tokens: maxTokens,
      reasoning_effort: 'none',
      response_format: { type: 'json_object' }
    }),
    signal: AbortSignal.timeout(15000)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || `Vision identification failed (${response.status})`);
    error.status = response.status;
    error.code = data?.error?.code || '';
    throw error;
  }
  return data;
}

async function identifyWithGroq(imageDataUrl, barcode = '', ocrText = '') {
  if (!GROQ_API_KEY) throw new Error('Automatic visual identification is not configured');
  const prompt = [
    'Analyze this resale-item photo without assuming the first interpretation is correct.',
    'Read every visible logo, word, model number, part number, barcode, control label, and marking you can reliably see.',
    barcode ? `A local barcode detector read: ${barcode}.` : '',
    ocrText ? `Local OCR read: ${ocrText}. Treat OCR as noisy evidence that may contain mistakes.` : '',
    'Describe the physical object before deciding what it is: overall shape, nozzle/ports/openings, buttons, switches, vents, connectors, materials, handles, moving parts, and distinctive construction.',
    'Generate the best candidate identity from those observations, but do not treat the candidate as verified.',
    'Before finalizing, challenge your own first interpretation: name at least one plausible alternative internally, compare it against the visible shape, controls, openings, branding, and markings, and reject the first guess if the physical evidence fits the alternative better.',
    'Return one JSON object only with these keys:',
    'itemName, searchQuery, brand, model, upc, category, confidence, visibleText, visualDescription, selfVerified, selfCheck, notes.',
    'category must be one of: general, tools, auto, electronics, collectibles, furniture, jewelry, scrap.',
    'confidence is only confidence in the visual candidate and must be conservative.',
    'selfVerified must be true only when your contradiction check still supports the final identity from the photo itself.',
    'selfCheck must briefly state what alternative you considered and why the visible physical evidence favors the final identity.',
    'visibleText must contain only text actually visible in the image.',
    'visualDescription must contain observations, not guessed function.',
    'Do not invent a product function, brand, model, UPC, specification, or variant. Use empty strings when unsupported.'
  ].filter(Boolean).join('\n');

  const errors = [];
  for (const model of await groqVisionCandidates()) {
    try {
      const data = await groqVisionRequest(model, imageDataUrl, prompt, 600);
      const content = data?.choices?.[0]?.message?.content;
      if (!content) throw new Error('Vision model returned no identification');
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error('Vision model returned invalid identification data');
      }
      const identification = normalizeIdentification(parsed);
      if (!identification.itemName) throw new Error('Could not identify the item confidently enough');
      activeVisionModel = model;
      return { identification, model };
    } catch (error) {
      errors.push(`${model}: ${error.message}`);
      if (![400, 403, 404].includes(Number(error.status || 0))) break;
    }
  }
  throw new Error(errors.join(' | ') || 'No Groq vision model was available');
}

async function probeGroqVisionModels() {
  if (!GROQ_API_KEY) return null;
  const tinyPng = 'https://console.groq.com/og_cloud.png';
  const prompt = 'Return exactly one JSON object: {"ok":true}';
  for (const model of groqVisionCandidates()) {
    try {
      await groqVisionRequest(model, tinyPng, prompt, 32);
      activeVisionModel = model;
      console.log(`Groq vision self-test: PASS (${model})`);
      return model;
    } catch (error) {
      console.warn(`Groq vision self-test: ${model} unavailable - ${error.message}`);
    }
  }
  console.warn('Groq vision self-test: no permitted vision model found');
  return null;
}


const GROQ_RESEARCH_MODELS = ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'];
let activeResearchModel = null;

function clampText(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function normalizeResearch(raw = {}) {
  let low = cleanPrice(raw.low);
  let high = cleanPrice(raw.high);
  let medianPrice = cleanPrice(raw.median);
  let suggestedListPrice = cleanPrice(raw.suggestedListPrice);
  let quickSalePrice = cleanPrice(raw.quickSalePrice);
  if (low && high && low > high) [low, high] = [high, low];
  if (!medianPrice && low && high) medianPrice = Math.round((low + high) / 2);
  if (!suggestedListPrice && medianPrice) suggestedListPrice = Math.round(medianPrice * 0.95);
  if (!quickSalePrice && low) quickSalePrice = Math.round(low * 0.95);
  const sources = Array.isArray(raw.sources) ? raw.sources.slice(0, 8).map(source => ({
    title: clampText(source?.title, 180),
    url: /^https?:\/\//i.test(String(source?.url || '')) ? String(source.url).slice(0, 1000) : '',
    price: cleanPrice(source?.price),
    status: clampText(source?.status, 60)
  })).filter(source => source.title || source.url) : [];
  const category = IDENTIFY_CATEGORIES.has(String(raw.category || '').toLowerCase())
    ? String(raw.category).toLowerCase()
    : 'general';
  return {
    canonicalName: clampText(raw.canonicalName, 180),
    low,
    high,
    median: medianPrice,
    suggestedListPrice,
    quickSalePrice,
    confidence: Math.max(0, Math.min(1, Number(raw.confidence || 0))),
    basis: clampText(raw.basis, 600),
    title: clampText(raw.title, 80),
    description: clampText(raw.description, 1800),
    category,
    sources
  };
}


function decodeXmlText(value = '') {
  return String(value)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function bingRssSearch(query, limit = 10) {
  const url = new URL('https://www.bing.com/search');
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'rss');

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; ScrapAppAI/1.0)',
      Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'
    },
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error(`Fallback search failed (${response.status})`);
  const xml = await response.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, limit).map(match => {
    const block = match[1];
    const title = decodeXmlText((block.match(/<title>([\s\S]*?)<\/title>/i) || [,''])[1]);
    const link = decodeXmlText((block.match(/<link>([\s\S]*?)<\/link>/i) || [,''])[1]);
    const description = decodeXmlText((block.match(/<description>([\s\S]*?)<\/description>/i) || [,''])[1]);
    return { title, url: /^https?:\/\//i.test(link) ? link : '', description };
  }).filter(item => item.title || item.url || item.description);
  return items;
}

function searchWords(value = '') {
  const stop = new Set([
    'the','and','for','with','from','this','that','used','new','good','item','product',
    'scale','camo','black','white','green','red','blue','handheld','wireless','electric',
    'brand','model','general','resale','vintage'
  ]);
  return [...new Set(String(value).toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(word => word.length >= 3 && !stop.has(word)))];
}

function extractDollarPrices(value = '') {
  const text = String(value);
  const prices = [];
  const patterns = [
    /\$\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/g,
    /(?:usd|us\$)\s*([0-9]{1,6}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)/gi
  ];
  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      const value = Number(String(match[1]).replace(/,/g, ''));
      if (Number.isFinite(value) && value >= 2 && value <= 100000) prices.push(value);
    }
  }
  return prices;
}

function sourceDomain(url = '') {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); }
  catch { return ''; }
}

function deterministicIdentityVerification(candidate, items = []) {
  const itemTokens = searchWords(candidate.itemName || candidate.searchQuery);
  const brandTokens = searchWords(candidate.brand);
  const modelTokens = searchWords(candidate.model);
  const required = [...new Set([...brandTokens, ...modelTokens, ...itemTokens])].slice(0, 10);
  const evidence = [];
  const supportingDomains = new Set();

  for (const item of items) {
    const haystack = `${item.title || ''} ${item.description || ''}`.toLowerCase();
    const matched = required.filter(token => haystack.includes(token));
    const brandMatch = !brandTokens.length || brandTokens.every(token => haystack.includes(token));
    const modelMatch = !modelTokens.length || modelTokens.every(token => haystack.includes(token));
    const itemCoverage = itemTokens.length ? matched.filter(token => itemTokens.includes(token)).length / itemTokens.length : 0;
    const strong = (brandTokens.length && modelTokens.length && brandMatch && modelMatch)
      || (brandMatch && itemCoverage >= 0.6 && matched.length >= 2)
      || (!brandTokens.length && itemCoverage >= 0.75 && matched.length >= 2);

    if (strong) {
      const domain = sourceDomain(item.url);
      if (domain) supportingDomains.add(domain);
      evidence.push({ title: item.title || domain || 'Search result', url: item.url || '' });
    }
  }

  const verified = supportingDomains.size >= 2 || (
    supportingDomains.size >= 1 &&
    brandTokens.length > 0 &&
    modelTokens.length > 0 &&
    evidence.length >= 1
  );

  const confidence = verified
    ? Math.min(0.9, 0.66 + supportingDomains.size * 0.08 + (modelTokens.length ? 0.08 : 0))
    : 0;

  return normalizeIdentification({
    ...candidate,
    verified,
    confidence,
    verificationReason: verified
      ? `Matched the candidate against ${supportingDomains.size} independent live web source${supportingDomains.size === 1 ? '' : 's'}.`
      : 'The photo produced a plausible candidate, but live web evidence was not strong enough to verify it.',
    evidenceSources: evidence.slice(0, 6),
    notes: verified
      ? 'Identity verified from live search-result evidence without using a second AI model.'
      : 'Candidate kept editable; pricing can still be run manually from the current item name.'
  });
}

function deterministicResaleResearch(itemName, context = {}, items = []) {
  const tokens = searchWords(itemName);
  const relevant = items.filter(item => {
    const haystack = `${item.title || ''} ${item.description || ''}`.toLowerCase();
    if (!tokens.length) return true;
    const matches = tokens.filter(token => haystack.includes(token)).length;
    return matches >= Math.max(1, Math.ceil(tokens.length * 0.5));
  });

  const priced = [];
  for (const item of relevant) {
    const prices = extractDollarPrices(`${item.title || ''} ${item.description || ''}`);
    for (const price of prices) {
      priced.push({
        price,
        title: clampText(item.title || 'Search result', 180),
        url: /^https?:\/\//i.test(String(item.url || '')) ? item.url : '',
        status: /sold|completed/i.test(`${item.title} ${item.description}`) ? 'sold/completed evidence' : 'current/search evidence'
      });
    }
  }

  const uniquePrices = [...new Set(priced.map(x => x.price))].sort((a,b) => a-b);
  const values = uniquePrices.slice(0, 20);
  let low = 0, high = 0, median = 0;
  if (values.length) {
    const trimmed = values.length >= 5 ? values.slice(1, -1) : values;
    low = trimmed[0] || values[0];
    high = trimmed[trimmed.length - 1] || values[values.length - 1];
    const mid = Math.floor(trimmed.length / 2);
    median = trimmed.length % 2 ? trimmed[mid] : Math.round((trimmed[mid - 1] + trimmed[mid]) / 2);
  }

  const condition = clampText(context.condition || 'Good', 60);
  const suggested = median ? Math.max(1, Math.round(median * 0.95)) : 0;
  const quick = low ? Math.max(1, Math.round(low * 0.9)) : 0;
  const sourceRows = relevant.slice(0, 8).map(item => {
    const itemPrices = extractDollarPrices(`${item.title || ''} ${item.description || ''}`);
    return {
      title: clampText(item.title || 'Search result', 180),
      url: /^https?:\/\//i.test(String(item.url || '')) ? item.url : '',
      price: itemPrices[0] || 0,
      status: /sold|completed/i.test(`${item.title} ${item.description}`) ? 'sold/completed evidence' : 'current/search evidence'
    };
  });

  return normalizeResearch({
    canonicalName: itemName,
    low,
    high,
    median,
    suggestedListPrice: suggested,
    quickSalePrice: quick,
    confidence: values.length >= 4 ? 0.72 : values.length >= 2 ? 0.55 : 0.3,
    basis: values.length
      ? `Fallback search found ${values.length} usable price point${values.length === 1 ? '' : 's'} in live search snippets. These are not guaranteed sold comps unless the source explicitly says sold/completed.`
      : 'Fallback search found relevant live sources but no trustworthy dollar prices in the snippets. Open the evidence links or retry with a more specific item name.',
    title: clampText(itemName, 80),
    description: `${itemName}. Condition: ${condition}. See photos for actual condition and included accessories. Local pickup preferred.`,
    category: context.category || 'general',
    sources: sourceRows
  });
}

async function bingFallbackResearch(itemName, context = {}, originalPrompt = '') {
  const cleanName = clampText(itemName, 220);
  const queries = [
    cleanName,
    `"${cleanName}" price`,
    `"${cleanName}" ebay OR mercari OR marketplace`,
    `"${cleanName}" sold OR completed`
  ];

  const settled = await Promise.allSettled(queries.map(query => bingRssSearch(query, 10)));
  const merged = [];
  const seen = new Set();
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    for (const item of result.value) {
      const key = item.url || `${item.title}|${item.description}`;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= 24) break;
    }
    if (merged.length >= 24) break;
  }

  if (!merged.length) throw new Error('Fallback web search returned no results');

  const evidence = merged.map((item, index) =>
    `[${index + 1}] ${item.title}\nURL: ${item.url}\nSnippet: ${item.description}`
  ).join('\n\n');

  return { text: evidence, items: merged, model: 'bing-rss', fallback: true };
}

async function groqBrowserResearch(itemName, context = {}, customPrompt = '') {
  if (!GROQ_API_KEY) throw new Error('Live resale research is not configured');
  const condition = clampText(context.condition || 'used / good', 80);
  const category = clampText(context.category || 'general', 80);
  const visible = clampText((context.visibleText || []).join(' '), 300);
  const prompt = customPrompt || [
    'You are the live resale-research engine for a storage-unit flipping app.',
    `Research the exact item: "${itemName}".`,
    `Condition: ${condition}. Category hint: ${category}.`,
    visible ? `Visible text from the item photo: ${visible}.` : '',
    'Search the current US web for relevant resale evidence. Prioritize eBay current listings and sold/completed evidence when publicly accessible, then other resale marketplaces and retailer/product pages.',
    'Reject unrelated products, bundles, different models, different functions, premium substitutes, and obvious mismatches.',
    'Report at least 4 relevant comparable prices when possible. Distinguish sold/completed from active asking prices.',
    'Include full source URLs in plain text.',
    'Do not invent sold prices, source URLs, condition, accessories, or specifications.',
    'End with a concise factual market summary.'
  ].filter(Boolean).join('\n');

  const errors = [];
  for (const model of GROQ_RESEARCH_MODELS) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.2,
          max_completion_tokens: 1800,
          reasoning_effort: 'low',
          tool_choice: 'required',
          tools: [{ type: 'browser_search' }]
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        const err = new Error(data?.error?.message || `Web research failed (${response.status})`);
        err.status = response.status;
        throw err;
      }
      const text = data?.choices?.[0]?.message?.content || '';
      if (!text.trim()) throw new Error('Web research returned no content');
      activeResearchModel = model;
      return { text, model };
    } catch (error) {
      errors.push(`${model}: ${error.message}`);
      if (![400, 403, 404].includes(Number(error.status || 0))) break;
    }
  }
  try {
    return await bingFallbackResearch(itemName, context, customPrompt || prompt);
  } catch (fallbackError) {
    const primary = errors.join(' | ') || 'Groq browser search unavailable';
    throw new Error(`${primary} | fallback: ${fallbackError.message}`);
  }
}

async function structureResaleResearch(itemName, researchText, context = {}) {
  const condition = clampText(context.condition || 'used / good', 80);
  const prompt = [
    'Convert the following live resale research into one JSON object only.',
    `Exact item requested: ${itemName}`,
    `Condition: ${condition}`,
    'Required keys: canonicalName, low, high, median, suggestedListPrice, quickSalePrice, confidence, basis, title, description, category, sources.',
    'low/high/median/list prices must be numeric US-dollar amounts or 0 if unsupported.',
    'Use realistic comparable prices only. Prefer sold/completed evidence over active asks when available.',
    'title must be a clean marketplace title under 80 characters.',
    'description must be ready to paste into a local marketplace listing, concise and factual, and must not claim accessories/specifications not supported by the evidence.',
    'category must be one of general, tools, auto, electronics, collectibles, furniture, jewelry, scrap.',
    'sources must be an array of up to 8 objects with title, url, price, status.',
    'Do not invent URLs. Preserve only URLs actually present in the research.',
    'RESEARCH:',
    researchText.slice(0, 12000)
  ].join('\n');

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: activeVisionModel || GROQ_VISION_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      max_completion_tokens: 1200,
      reasoning_effort: 'none',
      response_format: { type: 'json_object' }
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Research normalization failed (${response.status})`);
  const content = data?.choices?.[0]?.message?.content || '';
  let parsed;
  try { parsed = JSON.parse(content); }
  catch { throw new Error('Research model returned invalid structured data'); }
  return normalizeResearch(parsed);
}

app.post('/api/research', requireSubscription, async (req, res) => {
  try {
    const itemName = clampText(req.body?.itemName, 180);
    if (!itemName) return res.status(400).json({ ok: false, error: 'Item name is required' });
    const context = {
      condition: clampText(req.body?.condition, 80),
      category: clampText(req.body?.category, 80),
      visibleText: Array.isArray(req.body?.visibleText) ? req.body.visibleText.slice(0, 12) : []
    };
    const live = await groqBrowserResearch(itemName, context);
    const research = live.fallback
      ? deterministicResaleResearch(itemName, context, live.items || [])
      : await structureResaleResearch(itemName, live.text, context);
    return res.json({
      ok: true,
      provider: live.fallback ? 'bing-rss-direct' : 'groq-browser-search',
      researchModel: live.model,
      research,
      researchText: live.text.slice(0, 12000)
    });
  } catch (error) {
    return res.status(502).json({ ok: false, error: 'Current web research is temporarily unavailable. Retry shortly or use a more specific item name.' });
  }
});

async function probeResearchModel() {
  if (!GROQ_API_KEY) return null;
  try {
    const live = await groqBrowserResearch('common cordless drill', { condition: 'used / good', category: 'tools' });
    console.log(`Groq resale research self-test: PASS (${live.model})`);
    return live.model;
  } catch (error) {
    console.warn(`Groq resale research self-test: unavailable - ${error.message}`);
    return null;
  }
}


function photoEvidenceCanStandAlone(candidate) {
  const vc = Number(candidate?.visualConfidence ?? candidate?.confidence ?? 0);
  if (!candidate?.selfVerified || !candidate?.itemName || !candidate?.visualDescription) return false;

  const haystack = [
    candidate.itemName,
    candidate.brand,
    candidate.model
  ].filter(Boolean).join(' ').toLowerCase();

  const modelText = String(candidate.model || '').trim().toLowerCase();
  const brandText = String(candidate.brand || '').trim().toLowerCase();
  const textMatch = (candidate.visibleText || []).some(value => {
    const t = String(value || '').trim().toLowerCase();
    if (t.length < 3) return false;
    return haystack.includes(t)
      || (modelText.length >= 3 && (t.includes(modelText) || modelText.includes(t)))
      || (brandText.length >= 3 && (t.includes(brandText) || brandText.includes(t)));
  });

  const detailedPhoto = String(candidate.visualDescription || '').trim().length >= 80;
  return (vc >= 0.78 && textMatch) || (vc >= 0.9 && detailedPhoto);
}

function acceptPhotoEvidence(candidate, reason = '') {
  return normalizeIdentification({
    ...candidate,
    verified: false,
    photoVerified: true,
    confidence: Math.max(Number(candidate.visualConfidence || candidate.confidence || 0), 0.72),
    verificationMethod: 'photo-self-check',
    verificationReason: reason || 'The photo analysis passed an internal contradiction check. Live web verification was unavailable or inconclusive.',
    notes: 'Photo identity accepted so the workflow can continue; live web evidence can still refine it.'
  });
}

async function verifyIdentityCandidate(candidate, ocrText = '') {
  if (!GROQ_API_KEY) {
    return normalizeIdentification({
      ...candidate,
      verified: false,
      confidence: Math.min(Number(candidate.confidence || 0), 0.35),
      verificationReason: 'Live identity verification is not configured.'
    });
  }

  const observedText = [...new Set([
    ...(candidate.visibleText || []),
    cleanOcrEvidence(ocrText)
  ].filter(Boolean))].join(' ').slice(0, 500);

  const querySeed = [
    candidate.brand,
    candidate.model,
    observedText,
    candidate.visualDescription
  ].filter(Boolean).join(' ').slice(0, 700) || candidate.itemName;

  const verifyPrompt = [
    'You are verifying the identity of an unknown physical resale item from image-derived evidence.',
    'The vision model produced a CANDIDATE. Assume that candidate may be wrong.',
    `Candidate name: ${candidate.itemName || '(unknown)'}`,
    candidate.brand ? `Candidate brand: ${candidate.brand}` : '',
    candidate.model ? `Candidate model: ${candidate.model}` : '',
    candidate.visualDescription ? `Observed physical features: ${candidate.visualDescription}` : '',
    observedText ? `Visible/OCR text: ${observedText}` : '',
    `Search seed: ${querySeed || candidate.itemName}`,
    'Search the live web for manufacturer pages, retailer listings, manuals, catalogs, image/product pages, resale listings, and other evidence that can confirm or contradict the candidate.',
    'Do not merely search for the candidate phrase and accept matching words. Check whether the documented product shape, controls, openings/nozzles, function, visible branding, and model identifiers fit the observed object.',
    'If the candidate is wrong, identify the strongest evidence-backed alternative.',
    'If evidence is insufficient, explicitly say that identity is unverified instead of guessing.',
    'Include source URLs and distinguish direct evidence from inference.',
    'End with a concise verification conclusion.'
  ].filter(Boolean).join('\n');

  const live = await groqBrowserResearch(
    querySeed || candidate.itemName || observedText || 'unknown item',
    {
      condition: 'identity verification only',
      category: candidate.category || 'general',
      visibleText: candidate.visibleText || []
    },
    verifyPrompt
  ).catch(() => null);

  if (live?.fallback) {
    return deterministicIdentityVerification(candidate, live.items || []);
  }

  let verificationText = live?.text || '';
  if (!verificationText) {
    // Direct browser-search call with a verification-specific prompt.
    const errors = [];
    for (const model of GROQ_RESEARCH_MODELS) {
      try {
        const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${GROQ_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: verifyPrompt }],
            temperature: 0.1,
            max_completion_tokens: 1800,
            reasoning_effort: 'medium',
            tool_choice: 'required',
            tools: [{ type: 'browser_search' }]
          })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const err = new Error(data?.error?.message || `Identity verification failed (${response.status})`);
          err.status = response.status;
          throw err;
        }
        verificationText = data?.choices?.[0]?.message?.content || '';
        if (!verificationText.trim()) throw new Error('Identity verification returned no content');
        activeResearchModel = model;
        break;
      } catch (error) {
        errors.push(error.message);
        if (![400, 403, 404].includes(Number(error.status || 0))) break;
      }
    }
    if (!verificationText) throw new Error(errors.join(' | ') || 'Identity verification could not run');
  }

  const structurePrompt = [
    'Convert the identity-verification research below into one JSON object only.',
    'Required keys: verified, itemName, searchQuery, brand, model, category, confidence, verificationReason, evidenceSources, alternatives.',
    'verified may be true ONLY if live evidence supports the product function/type and visible branding or model evidence.',
    'If only the brand is confirmed but the exact product type is not, verified must be false.',
    'If the product family is confirmed but exact model is unknown, leave model empty rather than inventing one.',
    'confidence must reflect evidence strength, not image-model confidence. Use <=0.49 when verified=false.',
    'category must be one of general, tools, auto, electronics, collectibles, furniture, jewelry, scrap.',
    'evidenceSources must be up to 6 objects with title and URL, using only URLs actually present in the research.',
    'alternatives may be an array of up to 3 short candidate strings.',
    `Original visual candidate: ${JSON.stringify(candidate)}`,
    'LIVE VERIFICATION RESEARCH:',
    verificationText.slice(0, 12000)
  ].join('\n');

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: activeVisionModel || GROQ_VISION_MODEL,
      messages: [{ role: 'user', content: structurePrompt }],
      temperature: 0.05,
      max_completion_tokens: 1000,
      reasoning_effort: 'none',
      response_format: { type: 'json_object' }
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error?.message || `Identity verification normalization failed (${response.status})`);
  const content = data?.choices?.[0]?.message?.content || '';
  let parsed;
  try { parsed = JSON.parse(content); }
  catch { throw new Error('Identity verifier returned invalid structured data'); }

  const merged = normalizeIdentification({
    ...candidate,
    ...parsed,
    visibleText: candidate.visibleText || [],
    visualDescription: candidate.visualDescription || '',
    notes: parsed.verified
      ? 'Identity was cross-checked against live web evidence.'
      : 'The app could not verify the visual candidate strongly enough to price or list it safely.'
  });

  if (!merged.verified) {
    if (photoEvidenceCanStandAlone(candidate)) {
      return acceptPhotoEvidence(candidate, merged.verificationReason || 'Live web evidence was inconclusive, but the photo passed the internal contradiction check.');
    }
    merged.confidence = Math.min(merged.confidence, 0.49);
  }
  return merged;
}



async function getLocalImageClassifier() {
  if (localImageClassifierPromise) return localImageClassifierPromise;
  localImageClassifierPromise = (async () => {
    const { pipeline } = await import('@huggingface/transformers');
    return pipeline(
      'image-classification',
      'onnx-community/mobilenet_v2_1.0_224',
      { dtype: 'q8' }
    );
  })().catch(error => {
    localImageClassifierPromise = null;
    throw error;
  });
  return localImageClassifierPromise;
}

async function classifyImageOnServer(imageDataUrl) {
  const match = String(imageDataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
  if (!match) return [];
  try {
    const [, mimeType, base64] = match;
    const { RawImage } = await import('@huggingface/transformers');
    const classifier = await getLocalImageClassifier();
    const blob = new Blob([Buffer.from(base64, 'base64')], { type: mimeType });
    const image = await RawImage.fromBlob(blob);
    const output = await Promise.race([
      classifier(image, { top_k: 7 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Local image classifier timed out')), 18000))
    ]);
    return (Array.isArray(output) ? output : [])
      .filter(x => Number(x?.score || 0) >= 0.03)
      .map(x => String(x?.label || '').trim())
      .filter(Boolean)
      .slice(0, 10);
  } catch (error) {
    console.warn(`Local image classifier unavailable: ${error.message}`);
    return [];
  }
}

async function identifyWithGemini(imageDataUrl, ocrText = '') {
  if (!GEMINI_API_KEY) return null;
  const match = String(imageDataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
  if (!match) return null;
  const [, mimeType, base64] = match;

  const prompt = [
    'Identify this physical resale item as accurately as possible.',
    'Read visible brand names, logos, model numbers, part numbers, packaging text, and controls.',
    ocrText ? `Noisy OCR hint: ${ocrText}` : '',
    'Challenge your first interpretation before answering.',
    'Return JSON only with keys: itemName, searchQuery, brand, model, upc, category, confidence, visibleText, visualDescription, selfVerified, selfCheck, notes.',
    'category must be one of: general, tools, auto, electronics, collectibles, furniture, jewelry, scrap.',
    'Do not invent a model or function when the image does not support it.'
  ].filter(Boolean).join('\n');

  try {
    let response, data, lastErr;
    for (const geminiModel of GEMINI_VISION_MODELS) {
      try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
      {
        method:'POST',
        headers:{
          'x-goog-api-key':GEMINI_API_KEY,
          'Content-Type':'application/json'
        },
        body:JSON.stringify({
          contents:[{
            role:'user',
            parts:[
              { inline_data:{ mime_type:mimeType, data:base64 } },
              { text:prompt }
            ]
          }],
          generationConfig:{
            responseMimeType:'application/json',
            temperature:0.1,
            maxOutputTokens:1200
          }
        }),
        signal:AbortSignal.timeout(30000)
      }
    );
        data=await response.json().catch(()=>({}));
        if(response.ok) { console.log(`Gemini vision OK via ${geminiModel}`); break; }
        lastErr=new Error(data?.error?.message || `Gemini vision failed (${response.status})`);
        console.warn(`Gemini ${geminiModel} failed: ${lastErr.message}`);
        if (response.status===400 && !/model/i.test(lastErr.message)) break;
      } catch (e) { lastErr=e; console.warn(`Gemini ${geminiModel} error: ${e.message}`); }
      response=null;
    }
    if(!response || !response.ok) throw lastErr || new Error('Gemini vision failed');
    const text=(data?.candidates?.[0]?.content?.parts || []).map(x=>x?.text || '').join('').trim();
    if(!text) throw new Error('Gemini returned no identification');
    const parsed=JSON.parse(text);
    return normalizeIdentification({
      ...parsed,
      visualConfidence:Number(parsed.confidence || 0),
      photoVerified:Boolean(parsed.selfVerified) && Number(parsed.confidence || 0) >= 0.65 && !/unidentifiable|blank image|no (physical |visible )?(item|object)|cannot identify|unknown item/i.test(String(parsed.itemName || '')),
      verificationMethod:'gemini-photo',
      verificationReason:'Identified by Gemini image understanding as a fallback when the primary vision model was unavailable.'
    });
  } catch(error) {
    console.warn(`Gemini vision fallback unavailable: ${error.message}`);
    console.warn('Gemini failure recorded; attempting local fallback');
    return null;
  }
}

function inferFallbackCategory(labels = [], text = '') {
  const haystack = [...labels, text].join(' ').toLowerCase();
  if (/car|truck|vehicle|jeep|automobile|tire|wheel|engine|motorcycle/.test(haystack)) return 'auto';
  if (/backpack|bag|purse|luggage|clothing|shoe|jacket|shirt/.test(haystack)) return 'general';
  if (/drill|saw|tool|wrench|hammer|torch|flashlight|detector|meter/.test(haystack)) return 'tools';
  if (/camera|phone|laptop|computer|speaker|headphone|television|radio|electronic/.test(haystack)) return 'electronics';
  if (/coin|figure|toy|model|collectible|vintage|card/.test(haystack)) return 'collectibles';
  if (/chair|table|sofa|furniture|lamp|cabinet/.test(haystack)) return 'furniture';
  if (/ring|necklace|watch|bracelet|jewelry/.test(haystack)) return 'jewelry';
  return 'general';
}

function cleanSearchTitle(title = '') {
  return String(title)
    .replace(/\s*[|–—-]\s*(eBay|Amazon|Walmart|Mercari|Etsy|Facebook|OfferUp|Target|Best Buy).*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
}

function rankFallbackCandidates(items = [], evidenceTokens = []) {
  const tokens = [...new Set(evidenceTokens.flatMap(searchWords))].filter(Boolean).slice(0, 16);
  return items.map(item => {
    const hay = `${item.title || ''} ${item.description || ''}`.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (hay.includes(token)) score += token.length >= 6 ? 3 : 2;
    }
    if (/ebay|mercari|walmart|amazon|target|bestbuy|best buy/i.test(item.url || item.title || '')) score += 1;
    return { item, score };
  }).sort((a,b) => b.score - a.score);
}

async function identifyWithoutCloudVision(ocrText = '', localLabels = []) {
  const labels = Array.isArray(localLabels)
    ? localLabels.map(x => String(x || '').trim()).filter(Boolean).slice(0, 8)
    : [];
  const cleanedOcr = cleanOcrEvidence(ocrText);
  const usefulOcr = meaningfulOcrQuery(cleanedOcr);

  if (usefulOcr) {
    const catalog = await searchUpcItemByText(usefulOcr).catch(() => null);
    if (catalog?.itemName) {
      return normalizeIdentification({
        ...catalog,
        verified: false,
        photoVerified: false,
        lowConfidence: true,
        confidence: 0.3,
        visualConfidence: 0.3,
        selfVerified: false,
        selfCheck: 'Visible text from the photo produced a matching retail catalog candidate.',
        verificationMethod: 'device-text+catalog',
        verificationReason: 'Cloud vision was unavailable; the item was resolved from device-read text and a product catalog match.',
        notes: 'Fallback identity produced without another AI request.'
      });
    }
  }

  // Generic ImageNet labels alone cannot identify a resale product or its brand/model.
  // Searching them can return unrelated films, websites and businesses as false products.
  if (!usefulOcr) throw new Error('No readable product markings or barcode; visual category labels are not enough to establish an item identity.');

  const seedParts = [usefulOcr, ...labels].filter(Boolean);
  if (!seedParts.length) throw new Error('The device could not extract enough visual or text evidence from this photo.');

  const seed = seedParts.join(' ').slice(0, 220);
  const queries = [
    seed,
    usefulOcr ? `"${usefulOcr}" ${labels.slice(0,3).join(' ')}` : seed,
    `${seed} product model brand`
  ];
  const settled = await Promise.allSettled(queries.map(q => bingRssSearch(q, 10)));
  const items=[]; const seen=new Set();
  for(const result of settled){
    if(result.status!=='fulfilled') continue;
    for(const item of result.value){
      const key=item.url || item.title;
      if(!key || seen.has(key)) continue;
      seen.add(key); items.push(item);
      if(items.length>=24) break;
    }
    if(items.length>=24) break;
  }
  if(!items.length) throw new Error('Fallback web search returned no usable identity evidence.');

  const ranked=rankFallbackCandidates(items,[usefulOcr,...labels]);
  const top=ranked[0];
  if(!top || top.score<2) throw new Error('Fallback search could not resolve a reliable product candidate.');

  const candidateName=cleanSearchTitle(top.item.title);
  const topThree=ranked.filter(x=>x.score>0).slice(0,6);
  const domains=new Set(topThree.map(x=>sourceDomain(x.item.url)).filter(Boolean));
  const corroborating=topThree.filter(x=>cleanSearchTitle(x.item.title).toLowerCase().includes(candidateName.toLowerCase().split(' ').slice(0,2).join(' '))).length;
  const photoVerified=(domains.size>=2 && top.score>=4) || (Boolean(usefulOcr) && top.score>=5);
  const category=inferFallbackCategory(labels, `${cleanedOcr} ${candidateName}`);

  return normalizeIdentification({
    itemName:candidateName || seed,
    searchQuery:candidateName || seed,
    brand:'',
    model:'',
    category,
    confidence:0.3,
    visualConfidence:0.3,
    lowConfidence:true,
    visibleText:cleanedOcr ? cleanedOcr.split(' ').slice(0,12) : [],
    visualDescription:labels.length ? `On-device visual labels: ${labels.join(', ')}` : '',
    selfVerified:false,
    selfCheck:photoVerified
      ? 'Device-side visual/text evidence was corroborated by multiple live search results.'
      : 'Device-side evidence produced a plausible candidate but not enough corroboration for high confidence.',
    verified:false,
    photoVerified:false,
    verificationMethod:'device-vision+web',
    verificationReason:photoVerified
      ? 'Cloud vision was unavailable, so the app used device-side visual classification/text plus independent web evidence.'
      : 'Cloud vision was unavailable and fallback evidence was only partially corroborated.',
    evidenceSources:topThree.map(x=>({title:x.item.title||'Search result',url:x.item.url||''})).slice(0,6),
    notes:'Quota-independent fallback identity.'
  });
}

app.post('/api/identify/fallback', requireSubscription, async (req,res)=>{
  try{
    const imageDataUrl=String(req.body?.imageDataUrl||'');
    const ocrText=String(req.body?.ocrText||'').slice(0,800);

    const gemini = await identifyWithGemini(imageDataUrl, ocrText);
    if (gemini?.itemName) {
      return res.json({ok:true,provider:'gemini-vision-fallback',model:GEMINI_VISION_MODEL,identification:gemini});
    }

    const localLabels=await classifyImageOnServer(imageDataUrl);
    const identification=await identifyWithoutCloudVision(ocrText,localLabels);
    return res.json({
      ok:true,
      provider:'render-local-vision+catalog+bing',
      model:'onnx-community/mobilenet_v2_1.0_224',
      identification,
      localLabels
    });
  }catch(error){
    console.warn(`Fallback identifier failed: ${error.message}`);
    return res.status(422).json({
      ok:false,
      error:'The fallback identifier could not resolve this photo yet. Try a clearer angle showing logos, labels, controls, or model markings.'
    });
  }
});

app.post('/api/identify', requireSubscription, async (req, res) => {
  try {
    const imageDataUrl = String(req.body?.imageDataUrl || '');
    const barcode = String(req.body?.barcode || '').replace(/\D/g, '').slice(0, 18);
    const ocrText = cleanOcrEvidence(req.body?.ocrText || '');
    if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,/i.test(imageDataUrl)) {
      return res.status(400).json({ ok: false, error: 'A JPEG, PNG, or WebP photo is required' });
    }
    if (imageDataUrl.length > 4_500_000) {
      return res.status(413).json({ ok: false, error: 'Photo is too large to identify' });
    }

    if (barcode) {
      const barcodeMatch = await lookupUpcItem(barcode).catch(() => null);
      if (barcodeMatch) {
        return res.json({ ok: true, provider: 'upcitemdb', model: null, barcode, identification: barcodeMatch });
      }
    }

    if (!visionConfigured && ocrText) {
      const textMatch = await searchUpcItemByText(ocrText).catch(() => null);
      if (textMatch) {
        return res.json({ ok: true, provider: 'ocr+upcitemdb', model: null, barcode: barcode || textMatch.upc || '', identification: textMatch });
      }

      const fallbackName = meaningfulOcrQuery(ocrText);
      if (fallbackName) {
        return res.json({
          ok: true,
          provider: 'local-ocr',
          model: null,
          barcode,
          identification: normalizeIdentification({
            itemName: fallbackName,
            searchQuery: fallbackName,
            brand: '',
            model: '',
            upc: barcode,
            category: 'general',
            confidence: 0.25,
            visibleText: ocrText.split(' ').slice(0, 12),
            notes: 'OCR produced a text candidate only. This is not a verified identity.',
            verified: false,
            verificationReason: 'OCR alone cannot verify what the physical item is.'
          })
        });
      }
    }

    // Use the configured Gemini model first; the current Groq account rejects its vision model.
    const primaryGemini = await identifyWithGemini(imageDataUrl, ocrText);
    if (primaryGemini?.itemName) {
      return res.json({ok:true,provider:'gemini-vision',model:GEMINI_VISION_MODEL,barcode:barcode || primaryGemini.upc || '',identification:primaryGemini});
    }

    try {
      const groqResult = await identifyWithGroq(imageDataUrl, barcode, ocrText);
      let identification;
      try {
        identification = await verifyIdentityCandidate(groqResult.identification, ocrText);
      } catch (verifyError) {
        identification = photoEvidenceCanStandAlone(groqResult.identification)
          ? acceptPhotoEvidence(groqResult.identification, 'The photo passed the internal contradiction check; live web verification was temporarily unavailable.')
          : normalizeIdentification({
              ...groqResult.identification,
              verified: false,
              confidence: Math.min(Number(groqResult.identification.confidence || 0), 0.35),
              verificationReason: 'Automatic verification was temporarily unavailable. The visual candidate is shown for review.',
              notes: 'Visual candidate only; pricing and listing generation are withheld until identity is verified.'
            });
      }
      return res.json({
        ok: true,
        provider: 'groq+browser-verification',
        model: groqResult.model,
        barcode: barcode || identification.upc || '',
        identification
      });
    } catch (visionError) {
      // Prefer a second photo-capable model before degrading to OCR-only guesses.
      let gemini;
      let geminiError = null;
      try { gemini = await identifyWithGemini(imageDataUrl, ocrText); }
      catch (error) { geminiError = error; }
      if (gemini?.itemName) {
        return res.json({
          ok: true,
          provider: 'gemini-vision-fallback',
          model: GEMINI_VISION_MODEL,
          barcode: barcode || gemini.upc || '',
          identification: gemini
        });
      }
      if (ocrText) {
        const textMatch = await searchUpcItemByText(ocrText).catch(() => null);
        if (textMatch) {
          return res.json({ ok: true, provider: 'ocr+upcitemdb', model: null, barcode: barcode || textMatch.upc || '', identification: textMatch });
        }
        const fallbackName = meaningfulOcrQuery(ocrText);
        if (fallbackName) {
          return res.json({
            ok: true,
            provider: 'local-ocr',
            model: null,
            barcode,
            identification: normalizeIdentification({
              itemName: fallbackName,
              searchQuery: fallbackName,
              brand: '',
              model: '',
              upc: barcode,
              category: 'general',
              confidence: 0.25,
              visibleText: ocrText.split(' ').slice(0, 12),
              notes: 'Cloud vision failed; OCR produced only an unverified text candidate.',
              verified: false,
              verificationReason: 'OCR alone cannot verify what the physical item is.'
            })
          });
        }
      }
      // Last resort: attempt existing local image classifier and independent catalog search.
      // Do not claim a verified identity without corroborating evidence.
      try {
        const localLabels = await Promise.race([
          classifyImageOnServer(imageDataUrl),
          new Promise(resolve => setTimeout(() => resolve([]), 12000))
        ]);
        const identification = await Promise.race([
          identifyWithoutCloudVision(ocrText, localLabels),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Local verification timed out')), 12000))
        ]);
        if (identification?.itemName) {
          return res.json({ok:true,provider:'local-vision+catalog',model:'onnx-community/mobilenet_v2_1.0_224',barcode,identification});
        }
      } catch (localError) {
        console.warn(`Local recognition fallback unavailable: ${localError.message}`);
      }
      throw new Error(`Cloud vision unavailable: ${visionError.message}. Gemini returned no identification. Local fallback found no supported identity.`);
    }
  } catch (error) {
    const status = !visionConfigured ? 503 : 502;
    res.status(status).json({ ok: false, error: error.message, visionConfigured });
  }
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    version: APP_VERSION,
    providers: providerConfig,
    liveSearchReady: Object.values(providerConfig).some(Boolean),
    visionConfigured,
    visionModel: activeVisionModel || (visionConfigured ? GROQ_VISION_MODEL : null),
    geminiVisionConfigured: Boolean(GEMINI_API_KEY),
    geminiVisionModel: GEMINI_API_KEY ? GEMINI_VISION_MODEL : null,
    localVisionFallback: true,
    resaleResearchConfigured: Boolean(GROQ_API_KEY),
    resaleResearchModel: activeResearchModel || (GROQ_API_KEY ? GROQ_RESEARCH_MODELS[0] : null),
    billingConfigured: Boolean(stripeConfigured && (STRIPE_PRICE_MONTHLY || STRIPE_PRICE_YEARLY)),
    billingMode: stripeConfigured ? stripeMode : null,
    adminConfigured,
    supabaseConfigured,
    analyticsConfigured
  });
});

app.get('/api/compare', requireSubscription, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Number(req.query.limit || 20);
    if (!q) return res.status(400).json({ ok: false, error: 'Missing q query parameter' });

    const providers = String(req.query.providers || 'serpapi,brave,google').split(',').map(x => x.trim().toLowerCase());
    const tasks = [];
    if (providers.includes('serpapi')) tasks.push(searchSerpApi(q, limit));
    if (providers.includes('brave')) tasks.push(searchBrave(q, limit));
    if (providers.includes('google')) tasks.push(searchGoogleCustom(q, Math.min(limit, 10)));

    const settled = await Promise.allSettled(tasks);
    const items = settled.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason.message);

    if (!items.length && errors.length) throw new Error(errors.join(' | '));
    if (!items.length) throw new Error('No search provider keys are configured. Add BRAVE_API_KEY, SERPAPI_KEY, or GOOGLE_API_KEY + GOOGLE_CX.');

    res.json({
      ok: true,
      query: q,
      items: items.slice(0, 50),
      priceStats: priceStats(items),
      errors,
      note: 'Live results come from non-eBay search providers. Prices extracted from shopping APIs/snippets should be verified before listing.'
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

async function providerSelfTest() {
  const configured = Object.entries(providerConfig).filter(([, enabled]) => enabled).map(([name]) => name);
  console.log(`Provider config: ${configured.length ? configured.join(', ') : 'NONE'}`);

  if (!RUN_PROVIDER_SELF_TEST) {
    console.log('Provider self-test: skipped (set RUN_PROVIDER_SELF_TEST=true to enable)');
    return;
  }

  const checks = [];
  if (providerConfig.serpapi) checks.push(['serpapi', () => searchSerpApi('Milwaukee M18 drill', 3)]);
  if (providerConfig.brave) checks.push(['brave', () => searchBrave('Milwaukee M18 drill', 3)]);
  if (providerConfig.googleCustomSearch) checks.push(['googleCustomSearch', () => searchGoogleCustom('Milwaukee M18 drill', 3)]);

  for (const [name, run] of checks) {
    try {
      const items = await run();
      console.log(`Provider self-test ${name}: PASS (${items.length} results)`);
    } catch (error) {
      console.error(`Provider self-test ${name}: FAIL - ${error.message}`);
    }
  }
}

async function billingSelfTest() {
  if (!stripeConfigured) {
    console.log('Billing self-test: skipped (Stripe secret key missing)');
    return;
  }
  try {
    const [monthly, yearly] = await Promise.all([
      publicPlan(STRIPE_PRICE_MONTHLY, 'month'),
      publicPlan(STRIPE_PRICE_YEARLY, 'year')
    ]);
    const summarize = price => price ? `${(price.amount / 100).toFixed(2)} ${String(price.currency).toUpperCase()}/${price.interval || 'once'}` : 'not configured';
    console.log(`Billing self-test: PASS (${stripeMode}) monthly=${summarize(monthly)} yearly=${summarize(yearly)}`);
  } catch (error) {
    console.error(`Billing self-test: FAIL - ${error.message}`);
  }
}

app.listen(PORT, () => {
  console.log(`Value Scanner v${APP_VERSION} running on port ${PORT}`);
  console.log(`Subscription billing: ${stripeConfigured && (STRIPE_PRICE_MONTHLY || STRIPE_PRICE_YEARLY) ? `CONFIGURED (${stripeMode})` : 'NOT CONFIGURED'}`);
  console.log(`Admin login: ${adminConfigured ? 'CONFIGURED' : 'NOT CONFIGURED'}`);
  console.log(`Customer accounts: ${supabaseConfigured ? 'CONFIGURED' : 'NOT CONFIGURED'}`);
  console.log(`Automatic vision identification: ${visionConfigured ? `CONFIGURED (preferred ${GROQ_VISION_MODEL})` : 'NOT CONFIGURED'}`);
  console.log(`Gemini vision fallback: ${GEMINI_API_KEY ? `CONFIGURED (${GEMINI_VISION_MODEL})` : 'NOT CONFIGURED'}`);
  console.log('Local image fallback: CONFIGURED (MobileNet q8 on Render)');
  billingSelfTest().catch(error => console.error(`Billing self-test failed: ${error.message}`));
  providerSelfTest().catch(error => console.error(`Provider self-test failed: ${error.message}`));
});
