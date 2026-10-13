const gate = document.getElementById('subscriptionGate');
const appShell = document.getElementById('appShell');
const accountBar = document.getElementById('accountBar');
const gateStatus = document.getElementById('gateStatus');
const monthlyButton = document.getElementById('monthlySubscribe');
const yearlyButton = document.getElementById('yearlySubscribe');
const showAdminLoginButton = document.getElementById('showAdminLogin');
const adminLoginForm = document.getElementById('adminLoginForm');
const adminLoginStatus = document.getElementById('adminLoginStatus');
const customerAuthForm = document.getElementById('customerAuthForm');
const authStatus = document.getElementById('authStatus');
const authIdentity = document.getElementById('authIdentity');
const logoutAccountButton = document.getElementById('logoutAccount');

let currentIsAdmin = false;
let publicConfig = null;
let authSession = null;
let authUser = null;

function formatPrice(price) {
  if (!price || price.amount == null) return 'Unavailable';
  const amount = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: String(price.currency || 'usd').toUpperCase()
  }).format(price.amount / 100);
  const interval = price.interval ? ` / ${price.interval}` : '';
  return `${amount}${interval}`;
}

function authHeaders() {
  return authSession?.access_token ? { Authorization: `Bearer ${authSession.access_token}` } : {};
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(options.headers || {}) },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

function saveSession(session) {
  authSession = session || null;
  if (authSession) localStorage.setItem('scrapSupabaseSession', JSON.stringify(authSession));
  else localStorage.removeItem('scrapSupabaseSession');
  window.scrapAccount = {
    get session() { return authSession; },
    get user() { return authUser; },
    get config() { return publicConfig?.supabase || null; }
  };
}

async function supabaseFetch(path, options = {}) {
  const config = publicConfig?.supabase;
  if (!config?.url || !config?.publishableKey) throw new Error('Customer accounts are not configured');
  const { accessToken, skipAuth = false, headers: extraHeaders = {}, ...fetchOptions } = options;
  const headers = {
    apikey: config.publishableKey,
    'Content-Type': 'application/json',
    ...extraHeaders
  };
  const token = skipAuth ? '' : (accessToken || authSession?.access_token || '');
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${config.url}${path}`, { ...fetchOptions, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.msg || data.message || data.error_description || data.error || `Account request failed (${response.status})`);
  return data;
}

async function refreshSessionIfNeeded() {
  if (!authSession?.refresh_token) return false;
  const expiresAtMs = Number(authSession.expires_at || 0) * 1000;
  if (expiresAtMs && expiresAtMs - Date.now() > 60000) return true;

  try {
    const data = await supabaseFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: authSession.refresh_token }),
      skipAuth: true
    });
    saveSession(data);
    return true;
  } catch {
    saveSession(null);
    authUser = null;
    return false;
  }
}

async function restoreAccount() {
  try {
    const saved = JSON.parse(localStorage.getItem('scrapSupabaseSession') || 'null');
    if (!saved?.access_token) return false;
    saveSession(saved);
    await refreshSessionIfNeeded();
    if (!authSession?.access_token) return false;
    authUser = await supabaseFetch('/auth/v1/user', { method: 'GET' });
    return Boolean(authUser?.id);
  } catch {
    saveSession(null);
    authUser = null;
    return false;
  }
}

async function customerLogin(email, password) {
  const data = await supabaseFetch('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
    skipAuth: true
  });
  saveSession(data);
  authUser = data.user || await supabaseFetch('/auth/v1/user', { method: 'GET' });
}

async function customerSignup(email, password) {
  const data = await supabaseFetch('/auth/v1/signup', {
    method: 'POST',
    body: JSON.stringify({
      email,
      password,
      options: { email_redirect_to: location.origin }
    }),
    accessToken: null
  });
  if (data.session?.access_token) {
    saveSession(data.session);
    authUser = data.user || await supabaseFetch('/auth/v1/user', { method: 'GET' });
    return true;
  }
  authUser = data.user || null;
  return false;
}

async function customerLogout() {
  try {
    if (authSession?.access_token) {
      await supabaseFetch('/auth/v1/logout', { method: 'POST' });
    }
  } catch {}
  try { await requestJson('/api/billing/logout', { method: 'POST', body: '{}' }); } catch {}
  saveSession(null);
  authUser = null;
  location.reload();
}

async function clearLegacyOfflineAccess() {
  try {
    const registrations = await navigator.serviceWorker?.getRegistrations?.();
    if (registrations) await Promise.all(registrations.map(registration => registration.unregister()));
  } catch {}
  try {
    const names = await caches?.keys?.();
    if (names) await Promise.all(names.map(name => caches.delete(name)));
  } catch {}
}

async function activateCheckoutReturn() {
  const params = new URLSearchParams(location.search);
  const state = params.get('checkout');
  const sessionId = params.get('session_id');

  if (state === 'success' && sessionId) {
    gateStatus.textContent = 'Confirming your subscription...';
    await requestJson('/api/billing/activate', {
      method: 'POST',
      body: JSON.stringify({ sessionId })
    });
    window.scrapAnalytics?.track('subscription_activated', { source: 'stripe_return' });
    history.replaceState({}, '', location.pathname);
    return;
  }

  if (state === 'cancelled') {
    gateStatus.textContent = 'Checkout was cancelled. No charge was completed.';
    history.replaceState({}, '', location.pathname);
  }
}

window.scrapPhotoHandoff = input => {
  const status = document.getElementById('photoHandoffStatus');
  const file = input?.files?.[0];
  if (status) status.textContent = file ? `Photo received: ${file.name} (${Math.ceil(file.size / 1024)} KB). Starting scanner…` : 'Camera returned without a photo. Try choosing an existing image.';
  if (file && typeof window.scrapHandlePhoto === 'function') window.scrapHandlePhoto({ target: input });
  else if (file && status) status.textContent += ' Scanner handler unavailable.';
};

function loadProtectedApp() {
  if (document.querySelector('script[data-protected-app]')) return;
  const script = document.createElement('script');
  script.src = '/app.js?v=24';
  script.dataset.protectedApp = 'true';
  script.onerror = () => {
    const status = document.getElementById('photoHandoffStatus');
    if (status) status.textContent = 'Scanner script could not load (access or network error).';
    gateStatus.textContent = 'Scanner code could not load.';
  };
  document.body.appendChild(script);
}

function analyticsNumber(value) {
  return new Intl.NumberFormat().format(Number(value || 0));
}

function renderAdminAnalytics(summary) {
  const totals = summary?.totals || {};
  const target = document.getElementById('analyticsSummary');
  const detail = document.getElementById('analyticsDetail');
  if (!target || !detail) return;

  const cards = [
    ['Visitors', totals.unique_visitors],
    ['Page views', totals.page_views],
    ['Signups', totals.signups],
    ['Checkout starts', totals.checkout_started],
    ['Subscriptions', totals.subscriptions],
    ['Photo uploads', totals.photo_uploads],
    ['Lens opens', totals.lens_opens],
    ['eBay sold checks', totals.ebay_sold_opens],
    ['Value analyses', totals.value_analyses],
    ['Items saved', totals.items_saved]
  ];

  target.innerHTML = cards.map(([label, value]) =>
    `<div class="metricCard"><span>${label}</span><b>${analyticsNumber(value)}</b></div>`
  ).join('');

  const platforms = Array.isArray(summary?.platforms) ? summary.platforms : [];
  const platformText = platforms.length
    ? platforms.map(x => `${x.platform}: ${analyticsNumber(x.events)}`).join(' • ')
    : 'No platform activity yet.';
  detail.innerHTML = `<b>Last ${summary?.days || 7} days</b><br><span class="tiny">${platformText}</span>`;
}

async function loadAdminAnalytics(days = 7) {
  const status = document.getElementById('analyticsDetail');
  if (status) status.textContent = 'Loading analytics...';
  try {
    const data = await requestJson(`/api/admin/analytics?days=${encodeURIComponent(days)}`);
    renderAdminAnalytics(data.summary);
  } catch (error) {
    if (status) status.textContent = `Analytics error: ${error.message}`;
  }
}

async function showSubscriber(plan, isAdmin = false) {
  currentIsAdmin = Boolean(isAdmin);
  gate.classList.add('hidden');
  appShell.classList.remove('hidden');
  accountBar.classList.remove('hidden');

  const label = currentIsAdmin
    ? 'admin'
    : `${authUser?.email || 'account'} • ${plan || 'subscriber'}`;
  document.getElementById('accountPlan').textContent = label;
  document.getElementById('manageBilling').textContent = currentIsAdmin ? 'Admin Logout' : 'Manage Billing';
  logoutAccountButton.classList.toggle('hidden', currentIsAdmin);
  const analyticsCard = document.getElementById('adminAnalyticsCard');
  if (analyticsCard) analyticsCard.classList.toggle('hidden', !currentIsAdmin);
  if (currentIsAdmin) loadAdminAnalytics(Number(document.getElementById('analyticsDays')?.value || 7));

  if (!currentIsAdmin) {
    await requestJson('/api/access/activate', { method: 'POST', body: '{}' });
  }
  loadProtectedApp();
}

async function updateAuthUi() {
  const signedIn = Boolean(authUser?.id);
  authIdentity.textContent = signedIn ? `Signed in as ${authUser.email}` : 'Sign in or create an account to subscribe.';
  customerAuthForm.classList.toggle('hidden', signedIn);
  document.getElementById('signedInActions').classList.toggle('hidden', !signedIn);
  monthlyButton.disabled = !signedIn || monthlyButton.dataset.available !== 'true';
  yearlyButton.disabled = !signedIn || yearlyButton.dataset.available !== 'true';
}

async function showPaywall() {
  appShell.classList.add('hidden');
  accountBar.classList.add('hidden');
  gate.classList.remove('hidden');

  try {
    const config = await requestJson('/api/billing/config');
    if (!config.configured) {
      gateStatus.textContent = 'Subscription checkout is being configured. Please check back shortly.';
      monthlyButton.disabled = true;
      yearlyButton.disabled = true;
    } else {
      monthlyButton.textContent = config.monthly ? `Subscribe — ${formatPrice(config.monthly)}` : 'Monthly unavailable';
      yearlyButton.textContent = config.yearly ? `Subscribe — ${formatPrice(config.yearly)}` : 'Yearly unavailable';
      monthlyButton.dataset.available = config.monthly ? 'true' : 'false';
      yearlyButton.dataset.available = config.yearly ? 'true' : 'false';
      if (!gateStatus.textContent || gateStatus.textContent === 'Checking subscription...') {
        gateStatus.textContent = authUser ? 'Choose a plan to unlock the full app.' : 'Create an account or sign in first.';
      }
    }
  } catch (error) {
    gateStatus.textContent = `Billing error: ${error.message}`;
  }
  await updateAuthUi();
}

async function subscribe(plan) {
  if (!authUser) {
    authStatus.textContent = 'Sign in or create an account first.';
    return;
  }
  gateStatus.textContent = 'Opening secure checkout...';
  window.scrapAnalytics?.track('checkout_started', { plan });
  try {
    const data = await requestJson('/api/billing/checkout', {
      method: 'POST',
      body: JSON.stringify({ plan })
    });
    location.href = data.url;
  } catch (error) {
    gateStatus.textContent = `Checkout error: ${error.message}`;
  }
}

async function manageBilling() {
  try {
    if (currentIsAdmin) {
      await requestJson('/api/admin/logout', { method: 'POST', body: '{}' });
      location.reload();
      return;
    }
    const data = await requestJson('/api/billing/portal', { method: 'POST', body: '{}' });
    location.href = data.url;
  } catch (error) {
    alert(`${currentIsAdmin ? 'Admin logout' : 'Billing portal'} error: ${error.message}`);
  }
}

function toggleAdminLogin() {
  adminLoginForm.classList.toggle('hidden');
  if (!adminLoginForm.classList.contains('hidden')) {
    document.getElementById('adminUsername').focus();
  }
}

async function adminLogin(event) {
  event.preventDefault();
  const username = document.getElementById('adminUsername').value.trim();
  const password = document.getElementById('adminPassword').value;
  adminLoginStatus.textContent = 'Signing in...';

  try {
    await requestJson('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ username, password })
    });
    adminLoginStatus.textContent = 'Admin access confirmed.';
    document.getElementById('adminPassword').value = '';
    const status = await requestJson('/api/subscription/status');
    await showSubscriber(status.plan, status.admin);
  } catch (error) {
    adminLoginStatus.textContent = error.message;
  }
}

async function handleCustomerAuth(event) {
  event.preventDefault();
  const action = event.submitter?.value || 'login';
  const email = document.getElementById('customerEmail').value.trim();
  const password = document.getElementById('customerPassword').value;
  authStatus.textContent = action === 'signup' ? 'Creating account...' : 'Signing in...';

  try {
    if (action === 'signup') {
      const signedIn = await customerSignup(email, password);
      if (!signedIn) {
        window.scrapAnalytics?.track('signup_success', { confirmation_required: true });
        authStatus.textContent = 'Account created. Check your email to confirm it, then sign in.';
        return;
      }
      authStatus.textContent = 'Account created and signed in.';
      window.scrapAnalytics?.track('signup_success', { confirmation_required: false });
    } else {
      await customerLogin(email, password);
      authStatus.textContent = 'Signed in.';
      window.scrapAnalytics?.track('login_success');
    }

    const status = await requestJson('/api/subscription/status');
    if (status.active) {
      await showSubscriber(status.plan, status.admin);
    } else {
      gateStatus.textContent = 'Account ready. Choose a subscription plan.';
      await showPaywall();
    }
  } catch (error) {
    authStatus.textContent = error.message;
  }
}

monthlyButton.addEventListener('click', () => subscribe('monthly'));
yearlyButton.addEventListener('click', () => subscribe('yearly'));
showAdminLoginButton.addEventListener('click', toggleAdminLogin);
adminLoginForm.addEventListener('submit', adminLogin);
customerAuthForm.addEventListener('submit', handleCustomerAuth);
document.getElementById('manageBilling').addEventListener('click', manageBilling);
logoutAccountButton.addEventListener('click', customerLogout);
document.getElementById('paywallLogout').addEventListener('click', customerLogout);
document.getElementById('refreshAnalytics')?.addEventListener('click', () => {
  loadAdminAnalytics(Number(document.getElementById('analyticsDays')?.value || 7));
});
document.getElementById('analyticsDays')?.addEventListener('change', event => {
  loadAdminAnalytics(Number(event.target.value || 7));
});

(async function boot() {
  await clearLegacyOfflineAccess();

  try {
    publicConfig = await requestJson('/api/public-config');
  } catch (error) {
    gateStatus.textContent = `Account setup error: ${error.message}`;
  }

  await restoreAccount();

  try {
    await activateCheckoutReturn();
  } catch (error) {
    gateStatus.textContent = `Subscription confirmation failed: ${error.message}`;
  }

  try {
    const status = await requestJson('/api/subscription/status');
    if (status.active) {
      await showSubscriber(status.plan, status.admin);
      return;
    }
  } catch {}

  await showPaywall();
})();
