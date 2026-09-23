(() => {
  const STORAGE_KEY = 'scrapAnalyticsSession';

  function makeSessionKey() {
    try {
      const existing = localStorage.getItem(STORAGE_KEY);
      if (existing && existing.length >= 8) return existing;
      const created = crypto.randomUUID ? crypto.randomUUID() : `s-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(STORAGE_KEY, created);
      return created;
    } catch {
      return `s-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
  }

  function platformName() {
    const ua = String(navigator.userAgent || '').toLowerCase();
    const platform = String(navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
    if (/iphone|ipad|ipod/.test(ua) || /iphone|ipad|ipod/.test(platform)) return 'ios';
    if (/android/.test(ua)) return 'android';
    if (/windows/.test(platform)) return 'windows';
    if (/mac/.test(platform)) return 'mac';
    if (/linux/.test(platform)) return 'linux';
    return 'other';
  }

  function authHeaders() {
    const token = window.scrapAccount?.session?.access_token;
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  async function track(event, metadata = {}) {
    if (!/^[a-z0-9_]{1,64}$/.test(String(event || ''))) return false;
    try {
      const response = await fetch('/api/analytics/event', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders()
        },
        body: JSON.stringify({
          event,
          sessionKey: makeSessionKey(),
          path: location.pathname,
          platform: platformName(),
          referrer: document.referrer || '',
          metadata
        })
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  window.scrapAnalytics = {
    track,
    sessionKey: makeSessionKey()
  };

  const pageView = () => track('page_view', { surface: 'web' });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', pageView, { once: true });
  } else {
    pageView();
  }
})();
