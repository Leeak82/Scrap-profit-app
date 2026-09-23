const gate = document.getElementById('subscriptionGate');
const appShell = document.getElementById('appShell');
const accountBar = document.getElementById('accountBar');
const gateStatus = document.getElementById('gateStatus');
const monthlyButton = document.getElementById('monthlySubscribe');
const yearlyButton = document.getElementById('yearlySubscribe');

function formatPrice(price) {
  if (!price || price.amount == null) return 'Unavailable';
  const amount = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: String(price.currency || 'usd').toUpperCase()
  }).format(price.amount / 100);
  const interval = price.interval ? ` / ${price.interval}` : '';
  return `${amount}${interval}`;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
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
    history.replaceState({}, '', location.pathname);
    return;
  }

  if (state === 'cancelled') {
    gateStatus.textContent = 'Checkout was cancelled. No charge was completed.';
    history.replaceState({}, '', location.pathname);
  }
}

function loadProtectedApp() {
  if (document.querySelector('script[data-protected-app]')) return;
  const script = document.createElement('script');
  script.src = '/app.js?v=6';
  script.dataset.protectedApp = 'true';
  script.onerror = () => {
    gateStatus.textContent = 'Your subscription is active, but the app failed to load. Refresh the page.';
  };
  document.body.appendChild(script);
}

async function showSubscriber(plan) {
  gate.classList.add('hidden');
  appShell.classList.remove('hidden');
  accountBar.classList.remove('hidden');
  document.getElementById('accountPlan').textContent = plan ? `${plan} plan` : 'active subscription';
  loadProtectedApp();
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
      return;
    }

    monthlyButton.textContent = config.monthly ? `Subscribe — ${formatPrice(config.monthly)}` : 'Monthly unavailable';
    yearlyButton.textContent = config.yearly ? `Subscribe — ${formatPrice(config.yearly)}` : 'Yearly unavailable';
    monthlyButton.disabled = !config.monthly;
    yearlyButton.disabled = !config.yearly;
    if (!gateStatus.textContent) gateStatus.textContent = 'Choose a plan to unlock the full app.';
  } catch (error) {
    gateStatus.textContent = `Billing error: ${error.message}`;
    monthlyButton.disabled = true;
    yearlyButton.disabled = true;
  }
}

async function subscribe(plan) {
  gateStatus.textContent = 'Opening secure checkout...';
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
    const data = await requestJson('/api/billing/portal', { method: 'POST', body: '{}' });
    location.href = data.url;
  } catch (error) {
    alert(`Billing portal error: ${error.message}`);
  }
}

monthlyButton.addEventListener('click', () => subscribe('monthly'));
yearlyButton.addEventListener('click', () => subscribe('yearly'));
document.getElementById('manageBilling').addEventListener('click', manageBilling);

(async function boot() {
  await clearLegacyOfflineAccess();
  try {
    await activateCheckoutReturn();
  } catch (error) {
    gateStatus.textContent = `Subscription confirmation failed: ${error.message}`;
  }

  try {
    const status = await requestJson('/api/subscription/status');
    if (status.active) {
      await showSubscriber(status.plan);
      return;
    }
  } catch {}

  await showPaywall();
})();
