const els = id => document.getElementById(id);
let currentItem = null;
let deferredPrompt = null;
let selectedPhotoName = '';
let selectedPhotoFile = null;
let selectedPhotoUrl = '';
let lastResearch = null;
let generatedListing = null;
let lastIdentification = null;
let scanInProgress = false;

function cloudAccount() {
  const account = window.scrapAccount || {};
  const config = account.config;
  const session = account.session;
  const user = account.user;
  return config?.url && config?.publishableKey && session?.access_token && user?.id
    ? { config, session, user }
    : null;
}

async function cloudRequest(path, options = {}) {
  const account = cloudAccount();
  if (!account) throw new Error('Cloud account is not available');
  const response = await fetch(`${account.config.url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: account.config.publishableKey,
      Authorization: `Bearer ${account.session.access_token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new Error(data?.message || data?.error || `Cloud save failed (${response.status})`);
  return data;
}

function itemToCloudRow(item) {
  const account = cloudAccount();
  return {
    user_id: account.user.id,
    item_name: item.item,
    category: item.category,
    low_comp: item.low,
    high_comp: item.high,
    fair_price: item.fairPrice,
    fast_price: item.fastPrice,
    floor_price: item.floorPrice,
    hold_price: item.holdPrice,
    priority_score: item.score,
    photo_name: item.photo || null,
    listing_text: item.listingText || '',
    source_data: {
      saved_id: item.savedId || null,
      created_display: item.created || new Date().toLocaleString(),
      identification: item.identification || null,
      research: item.research || null
    }
  };
}

function cloudRowToItem(row) {
  return {
    id: row.id,
    item: row.item_name,
    category: row.category,
    low: Number(row.low_comp || 0),
    high: Number(row.high_comp || 0),
    fairPrice: Number(row.fair_price || 0),
    fastPrice: Number(row.fast_price || 0),
    floorPrice: Number(row.floor_price || 0),
    holdPrice: Number(row.hold_price || 0),
    score: Number(row.priority_score || 0),
    photo: row.photo_name || '',
    listingText: row.listing_text || '',
    savedId: row.source_data?.saved_id || String(row.id || ''),
    identification: row.source_data?.identification || null,
    research: row.source_data?.research || null,
    created: row.source_data?.created_display || new Date(row.created_at).toLocaleString()
  };
}

const categoryTips = {
  general: ['Check current listings and sold-looking comps', 'Bundle low-value items', 'Clean before photos'],
  tools: ['Brand matters: Snap-on, Matco, Milwaukee, DeWalt, Makita', 'Sets sell better than singles', 'Show model numbers'],
  auto: ['Part number is king', 'Check fitment before pricing', 'Clean tags and cast numbers'],
  electronics: ['Test power-on', 'Include chargers/cables if available', 'Factory reset devices'],
  collectibles: ['Do not clean aggressively', 'Look for maker marks and dates', 'Check completed/sold comps manually too'],
  furniture: ['Measure everything', 'Stage photos well', 'Offer local pickup'],
  jewelry: ['Test metal before pricing', 'Look for stamps', 'Use macro photos'],
  scrap: ['Separate clean metals', 'Call local yards for current rate', 'Bulk steel only pays when heavy']
};

function money(n) {
  return `$${Number(n || 0).toFixed(0)}`;
}

function itemNameValue() {
  return els('itemName')?.value.trim() || '';
}

function safeQuery() {
  return encodeURIComponent(itemNameValue());
}

function defaultApiBase() {
  return location.hostname.endsWith('.onrender.com') ? location.origin : '';
}

function saveApiBase(silent = false) {
  const raw = els('apiBase').value.trim().replace(/\/$/, '') || defaultApiBase();
  if (!raw) {
    if (!silent) alert('Paste your backend API URL first.');
    return '';
  }
  localStorage.setItem('valueScannerApiBase', raw);
  if (!silent) {
    alert('API URL saved.');
    checkBackend();
  }
  return raw;
}

function loadApiBase() {
  const saved = localStorage.getItem('valueScannerApiBase') || defaultApiBase();
  if (els('apiBase')) els('apiBase').value = saved;
}

async function checkBackend() {
  const status = els('backendStatus');
  if (!status) return;

  const apiBase = (els('apiBase').value.trim() || localStorage.getItem('valueScannerApiBase') || defaultApiBase()).replace(/\/$/, '');
  if (!apiBase) {
    status.className = 'action warningBox';
    status.innerHTML = '<b>Backend:</b> not connected.';
    return;
  }

  status.className = 'action';
  status.innerHTML = '<b>Backend:</b> checking...';

  try {
    const res = await fetch(`${apiBase}/health`, { cache: 'no-store' });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || 'Health check failed');

    const providers = Object.entries(data.providers || {}).filter(([, enabled]) => enabled).map(([name]) => name);
    if (data.liveSearchReady) {
      status.className = 'action';
      status.innerHTML = `<b>Backend:</b> online • v${data.version || '?'}<br><b>Live search:</b> ready • ${providers.join(', ')}`;
    } else {
      status.className = 'action warningBox';
      status.innerHTML = `<b>Backend:</b> online • v${data.version || '?'}<br><b>Live search:</b> no provider configured on this deployment.`;
    }
  } catch (error) {
    status.className = 'action warningBox';
    status.innerHTML = `<b>Backend:</b> unreachable<br><small>${error.message}</small>`;
  }
}

async function prepareIdentificationImage(file) {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9));
    if (!blob) throw new Error('Image conversion failed');
    return new File([blob], 'item-photo.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read the selected photo'));
    reader.readAsDataURL(file);
  });
}

async function detectBarcode(file) {
  if (!('BarcodeDetector' in window)) return '';
  try {
    const supported = await BarcodeDetector.getSupportedFormats();
    const preferred = ['upc_a', 'upc_e', 'ean_13', 'ean_8', 'code_128'].filter(x => supported.includes(x));
    if (!preferred.length) return '';
    const detector = new BarcodeDetector({ formats: preferred });
    const bitmap = await createImageBitmap(file);
    const results = await detector.detect(bitmap);
    bitmap.close?.();
    return String(results?.[0]?.rawValue || '').replace(/\D/g, '').slice(0, 18);
  } catch {
    return '';
  }
}


let tesseractLoadPromise = null;

function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (tesseractLoadPromise) return tesseractLoadPromise;
  tesseractLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    script.async = true;
    script.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error('OCR library did not load'));
    script.onerror = () => reject(new Error('OCR library could not be loaded'));
    document.head.appendChild(script);
  });
  return tesseractLoadPromise;
}

async function detectVisibleText(file) {
  if ('TextDetector' in window) {
    try {
      const bitmap = await createImageBitmap(file);
      const blocks = await new TextDetector().detect(bitmap);
      bitmap.close?.();
      const text = (blocks || []).map(x => x.rawValue || '').join(' ').replace(/\s+/g, ' ').trim();
      if (text.length >= 3) return text.slice(0, 500);
    } catch {}
  }

  try {
    const Tesseract = await loadTesseract();
    const result = await Tesseract.recognize(file, 'eng', { logger: () => {} });
    return String(result?.data?.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  } catch {
    return '';
  }
}


async function fallbackIdentifyPhoto(file, initialOcr = '', ongoingOcrPromise = null) {
  setIdentifyStatus('<b>Cloud vision is busy.</b><br>Switching to the server fallback so the scan can keep going…');

  const imageDataUrl = await fileToDataUrl(file);
  const deeperOcr = initialOcr || await timeoutValue(
    ongoingOcrPromise || detectVisibleText(file),
    5000,
    ''
  );

  const response = await fetchWithTimeout('/api/identify/fallback', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl, ocrText: deeperOcr || initialOcr || '' })
  }, 45000);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) {
    throw new Error(data.error || 'Server fallback could not identify this item');
  }
  return data;
}

async function fetchWithTimeout(url, options = {}, ms = 45000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('The scanner request timed out. Please retry.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function setScanProgress(percent, label, active = true) {
  const node = els('scanProgress');
  if (!node) return;
  node.classList.remove('hidden');
  node.setAttribute('role', 'status');
  node.setAttribute('aria-live', 'polite');
  node.innerHTML = '<b>' + escapeHtml(label) + '</b><div style="height:10px;background:#233443;border-radius:8px;overflow:hidden;margin-top:10px"><div style="height:100%;width:' + Math.max(0, Math.min(100, percent)) + '%;background:#4ade80;transition:width .3s"></div></div><small>' + (active ? 'Working — please wait. Progress shows workflow stages, not elapsed time.' : 'Scan finished.') + '</small>';
}

function timeoutValue(promise, ms, fallback = '') {
  return Promise.race([
    promise.catch(() => fallback),
    new Promise(resolve => setTimeout(() => resolve(fallback), ms))
  ]);
}

async function bestEffortOcr(file) {
  return timeoutValue(detectVisibleText(file), 2500, '');
}

async function visionAvailability() {
  try {
    const response = await fetch('/health', { cache: 'no-store' });
    const data = await response.json();
    return Boolean(response.ok && data?.visionConfigured);
  } catch {
    return false;
  }
}


function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

function conditionText() {
  const select = els('condition');
  return select?.options?.[select.selectedIndex]?.text || 'Good';
}

function safeSourceUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

function friendlyWorkflowError(message = '') {
  const text = String(message || '');
  if (/rate limit|tokens per day|TPD|try again in/i.test(text)) {
    return 'Cloud vision is temporarily at its limit and the server fallback could not resolve this photo. Try another angle with the logo or model label visible.';
  }
  if (/fallback web search returned no results|Fallback search failed/i.test(text)) {
    return 'Current web comps are temporarily unavailable for this item. Try a broader item name or retry shortly.';
  }
  if (/verification/i.test(text)) {
    return 'The app could not independently verify this identity from current web evidence.';
  }
  return 'The live research step could not finish right now.';
}

function renderResearchStatus(research) {
  const box = els('researchStatus');
  if (!box) return;
  const sources = (research.sources || []).slice(0, 5).map(source => {
    const url = safeSourceUrl(source.url);
    const label = escapeHtml(source.title || url || 'Source');
    const price = Number(source.price || 0) > 0 ? ` • ${Math.round(Number(source.price))}` : '';
    const status = source.status ? ` • ${escapeHtml(source.status)}` : '';
    return url
      ? `<a class="resultItem" href="${escapeHtml(url)}" target="_blank" rel="noopener"><span><b>${label}</b>${price}${status}</span></a>`
      : `<div class="resultItem"><span><b>${label}</b>${price}${status}</span></div>`;
  }).join('');
  const range = research.low || research.high
    ? `<b>Current realistic range:</b> ${Math.round(research.low || 0)}–${Math.round(research.high || 0)}<br>`
    : '';
  box.className = 'action';
  box.innerHTML = `<b>Automatic market research complete.</b><br>${range}${escapeHtml(research.basis || '')}${sources ? `<div class="researchSources">${sources}</div>` : ''}`;
}

async function autoResearchItem(identified) {
  const box = els('researchStatus');
  if (box) {
    box.className = 'action';
    box.innerHTML = '<b>Researching current resale market…</b><br>Checking live web sources and building the listing.';
  }

  setScanProgress(80, 'Researching resale prices and preparing listing');
  const itemName = String(identified.searchQuery || identified.itemName || itemNameValue()).trim();
  try {
    const response = await fetchWithTimeout('/api/research', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        itemName,
        category: identified.category || els('category').value,
        condition: conditionText(),
        visibleText: identified.visibleText || []
      })
    }, 45000);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || `Market research failed (${response.status})`);

    lastResearch = data.research || null;
    if (!lastResearch) throw new Error('No structured market research returned');

    if (lastResearch.canonicalName) els('itemName').value = lastResearch.canonicalName;
    if (lastResearch.category && [...els('category').options].some(o => o.value === lastResearch.category)) {
      els('category').value = lastResearch.category;
    }
    if (Number(lastResearch.low) > 0) els('lowComp').value = Math.round(Number(lastResearch.low));
    if (Number(lastResearch.high) > 0) els('highComp').value = Math.round(Number(lastResearch.high));
    generatedListing = {
      title: lastResearch.title || lastResearch.canonicalName || els('itemName').value.trim(),
      description: lastResearch.description || ''
    };

    setScanProgress(100, 'Listing and price research complete', false);
    renderResearchStatus(lastResearch);
    analyze();
    window.scrapAnalytics?.track('market_research_completed', {
      category: lastResearch.category || els('category').value
    });
  } catch (error) {
    if (box) {
      box.className = 'action warningBox';
      box.innerHTML = `<b>Live market research could not finish.</b><br>${escapeHtml(friendlyWorkflowError(error.message))}<br><small>The item name remains editable, and you can retry Check Current Comps without re-uploading the photo.</small>`;
    }
    setScanProgress(100, 'Research unavailable — manual comps available', false);
    analyze();
  }
}

async function checkCurrentComps() {
  const itemName = itemNameValue();
  if (!itemName) {
    alert('Enter or identify an item name first.');
    return;
  }

  const button = els('checkCompsBtn');
  if (button) button.disabled = true;

  try {
    await autoResearchItem({
      itemName,
      searchQuery: itemName,
      category: els('category')?.value || 'general',
      visibleText: []
    });
  } finally {
    if (button) button.disabled = false;
  }
}

async function copyListingAndOpen(platform) {
  if (!currentItem) analyze();
  const post = currentItem?.listingText || '';
  if (post) {
    try { await navigator.clipboard.writeText(post); } catch {}
  }
  if (platform === 'facebook') {
    window.open('https://www.facebook.com/marketplace/create/item/', '_blank', 'noopener');
  } else if (platform === 'ebay') {
    window.open('https://www.ebay.com/sl/sell', '_blank', 'noopener');
  }
}

function setIdentifyStatus(html, warning = false) {
  const status = els('identifyStatus');
  if (!status) return;
  status.classList.remove('hidden');
  status.className = warning ? 'action warningBox' : 'action';
  status.innerHTML = html;
}

async function identifyPhoto() {
  if (scanInProgress) return;
  if (!selectedPhotoFile) {
    alert('Take or upload a photo first.');
    return;
  }

  scanInProgress = true;
  const button = els('identifyBtn');
  if (button) button.disabled = true;
  setScanProgress(10, 'Preparing camera photo');
  setIdentifyStatus('<b>Identifying item…</b><br>Analyzing the actual photo, reading visible markings, and verifying the result against live web evidence.');

  try {
    const prepared = await timeoutValue(prepareIdentificationImage(selectedPhotoFile), 6000, selectedPhotoFile);
    setScanProgress(25, 'Reading labels and markings');
    // Android image decoders and OCR workers can hang. Never block cloud vision on them.
    const ocrPromise = timeoutValue(detectVisibleText(prepared), 2500, '').catch(() => '');
    const [imageDataUrl, barcode, ocrText] = await Promise.all([
      timeoutValue(fileToDataUrl(prepared), 8000, null),
      timeoutValue(detectBarcode(prepared), 2500, ''),
      ocrPromise
    ]);
    if (!imageDataUrl) throw new Error('The browser could not read the photo. Try a smaller JPEG image.');

    setScanProgress(45, 'Identifying item with AI');
    let data;
    try {
      setIdentifyStatus('<b>Photo processed.</b><br>Sending image to recognition service…');
      const response = await fetchWithTimeout('/api/identify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl, barcode, ocrText })
      }, 45000);
      const cloudData = await response.json().catch(() => ({}));
      if (!response.ok || !cloudData.ok) {
        throw new Error(cloudData.error || `Identification failed (${response.status})`);
      }
      data = cloudData;
    } catch (cloudError) {
      setScanProgress(60, 'Trying backup image recognition');
      setIdentifyStatus('<b>Primary recognition failed.</b><br>' + escapeHtml(cloudError.message || 'Unknown network error') + '<br>Trying fallback recognition.', true);
      try {
        data = await fallbackIdentifyPhoto(prepared, ocrText, ocrPromise);
      } catch (fallbackError) {
        throw new Error('Primary: ' + (cloudError.message || 'unknown') + ' | Backup: ' + (fallbackError.message || 'unknown'));
      }
    }

    setScanProgress(70, 'Checking identification evidence');
    const identified = data.identification || {};
    lastIdentification = identified;
    const name = String(identified.searchQuery || identified.itemName || '').trim();
    if (!name) throw new Error('No usable product name was returned');

    els('itemName').value = name;
    if (identified.category && [...els('category').options].some(o => o.value === identified.category)) {
      els('category').value = identified.category;
    }
    currentItem = null;
    buildLinks();
    window.scrapAnalytics?.track('photo_identified', {
      provider: data.provider || 'unknown',
      category: identified.category || 'general'
    });

    const detailBits = [
      identified.brand ? `Brand: <b>${identified.brand}</b>` : '',
      identified.model ? `Model: <b>${identified.model}</b>` : '',
      (identified.upc || barcode) ? `UPC/barcode: <b>${identified.upc || barcode}</b>` : '',
      identified.verified && Number.isFinite(Number(identified.confidence))
        ? `Verified confidence: <b>${Math.round(Number(identified.confidence) * 100)}%</b>`
        : ''
    ].filter(Boolean);

    const sourceLinks = (identified.evidenceSources || []).slice(0, 3).map(source => {
      const url = safeSourceUrl(source.url);
      const label = escapeHtml(source.title || 'Verification source');
      return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener">${label}</a>` : label;
    }).join(' • ');

    if (!identified.verified && !identified.photoVerified) {
      setIdentifyStatus(
        `${identified.lowConfidence ? '<b>Low confidence, check manually.</b><br>' : ''}<b>Unverified candidate:</b> ${escapeHtml(identified.itemName || name)}<br>${detailBits.join(' • ')}${identified.verificationReason ? `<br>${escapeHtml(identified.verificationReason)}` : ''}${identified.notes ? `<br><small>${escapeHtml(identified.notes)}</small>` : ''}${sourceLinks ? `<br><small>${sourceLinks}</small>` : ''}<br><small>The identity could not be independently verified, so the app did not auto-price it. You can correct the item name and tap Check Current Comps.</small>`,
        true
      );
      if (els('researchStatus')) {
        els('researchStatus').className = 'action warningBox';
        els('researchStatus').innerHTML = '<b>Automatic pricing paused.</b><br>Correct or accept the item name, then tap <b>Check Current Comps</b> to research that exact name.';
      }
      setScanProgress(100, 'Identification needs manual confirmation', false);
      return;
    }

    const identityLabel = identified.verified ? 'Web-verified' : 'Photo-identified';
    setIdentifyStatus(
      `<b>${identityLabel}:</b> ${escapeHtml(identified.itemName || name)}<br>${detailBits.join(' • ')}${identified.selfCheck ? `<br><small>${escapeHtml(identified.selfCheck)}</small>` : ''}${identified.verificationReason ? `<br>${escapeHtml(identified.verificationReason)}` : ''}${sourceLinks ? `<br><small>${sourceLinks}</small>` : ''}<br><small>Continuing to current comps and listing preparation.</small>`
    );
    await autoResearchItem(identified);
  } catch (error) {
    setScanProgress(100, 'Scan failed — retry available', false);
    setIdentifyStatus(`<b>Automatic identification could not finish.</b><br>${escapeHtml(error.message || 'Unknown error')}<br><small>Retry or enter the item name manually.</small>`, true);
  } finally {
    scanInProgress = false;
    if (button) button.disabled = false;
  }
}

function openTool(type) {
  if (type === 'googleLens' || type === 'googleApp') {
    window.open('https://lens.google.com/', '_blank', 'noopener');
    return;
  }

  const q = safeQuery();
  const resolvedType = type === 'ebayImage' ? 'ebaySold' : type;
  const queryRequired = new Set([
    'ebaySold', 'ebayActive', 'googleShopping', 'amazon',
    'facebook', 'offerup', 'worthpoint', 'images', 'parts'
  ]);

  if (queryRequired.has(resolvedType) && !q) {
    alert('Identify the photo first, then enter the item name. Marketplace searches now use that exact name instead of a generic guess.');
    return;
  }

  if (resolvedType === 'ebaySold') window.scrapAnalytics?.track('ebay_sold_opened');
  const urls = {
    ebaySold: `https://www.ebay.com/sch/i.html?_nkw=${q}&LH_Sold=1&LH_Complete=1`,
    ebayActive: `https://www.ebay.com/sch/i.html?_nkw=${q}`,
    googleShopping: `https://www.google.com/search?tbm=shop&q=${q}`,
    amazon: `https://www.amazon.com/s?k=${q}`,
    facebook: `https://www.facebook.com/marketplace/search/?query=${q}`,
    offerup: `https://offerup.com/search?q=${q}`,
    worthpoint: `https://www.google.com/search?q=${q}+worthpoint+sold`,
    images: `https://www.google.com/search?udm=2&q=${q}`,
    parts: `https://www.google.com/search?q=${q}+part+number+value+sold`,
    maps: 'https://www.google.com/maps/search/resale+shop+scrap+yard+near+me'
  };

  window.open(urls[resolvedType], '_blank', 'noopener');
}

function handlePhoto(event) {
  const file = event.target.files && event.target.files[0];
  const box = els('photoPreview');
  if (!file) return;
  if (scanInProgress) {
    setIdentifyStatus('<b>Scan already running.</b> Wait for it to finish before choosing another photo.', true);
    return;
  }
  selectedPhotoName = file.name;
  selectedPhotoFile = file;
  if (selectedPhotoUrl) URL.revokeObjectURL(selectedPhotoUrl);
  selectedPhotoUrl = URL.createObjectURL(file);
  currentItem = null;
  lastResearch = null;
  generatedListing = null;
  lastIdentification = null;
  if (els('researchStatus')) { els('researchStatus').className = 'action hidden'; els('researchStatus').innerHTML = ''; }
  window.scrapAnalytics?.track('photo_uploaded', {
    type: String(file.type || 'unknown').slice(0, 40)
  });
  if (els('itemName')) els('itemName').value = '';
  const url = selectedPhotoUrl;
  box.classList.remove('hidden');
  box.innerHTML = `
    <img src="${url}" alt="Selected item photo" />
    <div class="action">
      <b>Photo loaded.</b><br>
      Scanning automatically. Watch the progress indicator below; you can retry using the Identify button if needed.
    </div>`;
  buildLinks();
  const handoff = els('photoHandoffStatus');
  if (handoff) handoff.textContent = 'Scanner running. Photo accepted and processing started.';
  setScanProgress(5, 'Photo captured — starting scan');
  setIdentifyStatus('<b>Photo received.</b> Starting automatic identification now…');
  void identifyPhoto();
}

function buildLinks() {
  const category = els('category').value;
  const base = [
    ['eBay Sold', 'ebaySold'],
    ['eBay Active', 'ebayActive'],
    ['Google Images', 'images'],
    ['Google Shopping', 'googleShopping'],
    ['Facebook Marketplace', 'facebook'],
    ['OfferUp', 'offerup']
  ];
  if (category === 'tools' || category === 'electronics') base.push(['Amazon', 'amazon']);
  if (category === 'collectibles' || category === 'jewelry') base.push(['WorthPoint Search', 'worthpoint']);
  if (category === 'auto') base.push(['Part Number Search', 'parts']);
  if (category === 'scrap') base.push(['Local Buyers', 'maps']);
  els('links').innerHTML = base.map(([label, key]) => `<a href="#" onclick="openTool('${key}')">${label}</a>`).join('');
}

async function liveCompare() {
  const item = els('itemName').value.trim();
  const apiBase = (els('apiBase').value.trim() || localStorage.getItem('valueScannerApiBase') || defaultApiBase()).replace(/\/$/, '');
  if (!item) {
    els('liveResults').innerHTML = '<div class="action warningBox"><b>Enter an item name first.</b></div>';
    return;
  }
  if (!apiBase) {
    els('liveResults').innerHTML = '<div class="action warningBox"><b>Backend not connected.</b><br>Paste your deployed API URL above. GitHub Pages alone cannot fetch live marketplace data.</div>';
    return;
  }
  saveApiBase(true);
  els('liveResults').innerHTML = '<div class="action">Searching configured live sources...</div>';
  try {
    const res = await fetch(`${apiBase}/api/compare?q=${encodeURIComponent(item)}&limit=20`);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || 'Live compare failed');
    if (!data.items || data.items.length === 0) {
      els('liveResults').innerHTML = '<div class="action warningBox">No current listings found. Try a broader item name.</div>';
      return;
    }
    els('lowComp').value = Math.round(data.priceStats.low || 0);
    els('highComp').value = Math.round(data.priceStats.high || 0);
    els('liveResults').innerHTML = `
      <div class="action">
        <b>Observed current asking-price summary</b><br>
        Low band: ${money(data.priceStats.low)} • Median: ${money(data.priceStats.median)} • High band: ${money(data.priceStats.high)} • Results: ${data.items.length}<br>
        <small>These are asking/search prices, not guaranteed sold comps. Verify relevant listings before using them.</small>
      </div>
      ${data.items.slice(0, 8).map(item => `
        <a class="resultItem" href="${item.url}" target="_blank" rel="noopener">
          ${item.image ? `<img src="${item.image}" alt="" />` : ''}
          <span><b>${item.title}</b><br>${money(item.price)} ${item.condition ? `• ${item.condition}` : ''}<br><small>${item.source}</small></span>
        </a>`).join('')}`;
    analyze();
  } catch (err) {
    els('liveResults').innerHTML = `<div class="action warningBox"><b>Live compare error.</b><br>${err.message}<br>Check backend URL and API keys.</div>`;
  }
}

function calcScrap() {
  const metal = els('metal').value;
  const weight = Math.max(0, Number(els('weight').value || 0));
  let lowRate = Math.max(0, Number(els('scrapLowRate').value || 0));
  let highRate = Math.max(0, Number(els('scrapHighRate').value || 0));
  if (lowRate > highRate) [lowRate, highRate] = [highRate, lowRate];
  return {
    low: lowRate * weight,
    high: highRate * weight,
    avg: ((lowRate + highRate) / 2) * weight,
    metal,
    weight,
    lowRate,
    highRate,
    hasRates: lowRate > 0 || highRate > 0
  };
}

function listingPriorityScore(avg, fastPrice, category) {
  let score = Math.round(Math.min(100, Math.max(5, fastPrice * 1.4)));
  if (category === 'collectibles' || category === 'jewelry' || category === 'tools') score += 8;
  if (avg < 20) score -= 18;
  if (avg > 100) score += 12;
  return Math.min(100, Math.max(1, score));
}

function recommendation(score, fastPrice, category) {
  if (category === 'scrap') return 'Scrap only if the trip makes sense or you already have a load going.';
  if (score >= 75) return 'List this first. This is a good profit candidate.';
  if (score >= 45) return 'Worth listing, but price it to move or bundle it.';
  if (fastPrice < 15) return 'Bundle, donate, or sell in a lot. Solo listing may waste time.';
  return 'Research a little more before listing. Watch for rare model numbers.';
}

function listingText(item, category, fastPrice, fairPrice) {
  if (generatedListing?.description) {
    const title = generatedListing.title || item;
    return `${title}\n\nPrice: ${fastPrice}\n\n${generatedListing.description}\n\nPickup/local meet preferred. See photos for actual condition.`;
  }
  return `${item}\n\nPrice: ${fastPrice}\n\nUsed item as shown in photos. Pricing is based on current comparable listings found by the app.\n\nDetails:\n- Category: ${category}\n- Condition: used / as shown\n- Estimated fair value: around ${fairPrice}\n- Pickup/local meet preferred\n\nMessage with questions.`;
}

function analyze() {
  const item = els('itemName').value.trim();
  const category = els('category').value;
  const condition = Number(els('condition').value);
  const urgency = Number(els('urgency').value);
  const lowComp = Number(els('lowComp').value || 0);
  const highComp = Number(els('highComp').value || 0);
  let low = lowComp;
  let high = highComp;

  if (category === 'scrap' && (!low || !high)) {
    const scrap = calcScrap();
    if (!scrap.hasRates) {
      currentItem = null;
      els('result').innerHTML = '<h2>2. Result</h2><div class="action warningBox"><b>Current yard rates required.</b><br>Enter the actual low/high price per pound from the scrap yard you plan to use. The app will not invent a current metal price.</div>';
      buildLinks();
      return;
    }
    low = scrap.low;
    high = scrap.high;
  }

  if (!item) {
    currentItem = null;
    els('result').innerHTML = '<h2>2. Result</h2><div class="action warningBox"><b>No value yet.</b><br>Enter the item name first.</div>';
    buildLinks();
    return;
  }

  if (!low && !high) {
    currentItem = null;
    els('result').innerHTML = `<h2>2. Result</h2><div class="action warningBox"><b>${item}</b><br>No comp prices loaded yet. Use the research links below, then enter low/high realistic comps.</div>`;
    buildLinks();
    return;
  }

  if (!low && high) low = Math.round(high * 0.55);
  if (!high && low) high = Math.round(low * 1.7);
  if (low > high) [low, high] = [high, low];

  const rawAvg = (low + high) / 2;
  const fairPrice = Math.max(1, Math.round(rawAvg * condition));
  const fastPrice = Math.max(1, Math.round(fairPrice * urgency));
  const floorPrice = Math.max(1, Math.round(low * condition * 0.8));
  const holdPrice = Math.max(fastPrice, Math.round(high * condition));
  const score = listingPriorityScore(rawAvg, fastPrice, category);
  const scoreClass = score >= 75 ? 'good' : score >= 45 ? 'ok' : 'bad';
  const tips = categoryTips[category] || categoryTips.general;
  const post = listingText(item, category, fastPrice, fairPrice);

  currentItem = { item, category, low, high, fairPrice, fastPrice, floorPrice, holdPrice, score, photo: selectedPhotoName, listingText: post, created: new Date().toLocaleString() };
  window.scrapAnalytics?.track('value_analyzed', { category });
  els('result').innerHTML = `
    <h2>2. Result</h2>
    <div class="priceBig">List at $${fastPrice}</div>
    <div>
      <span class="pill">Floor: $${floorPrice}</span>
      <span class="pill">Fair: $${fairPrice}</span>
      <span class="pill">Hold-out: $${holdPrice}</span>
      <span class="pill">Comps: $${Math.round(low)} - $${Math.round(high)}</span>
    </div>
    <div class="action"><div class="score ${scoreClass}">Listing Priority: ${score}/100</div><p>${recommendation(score, fastPrice, category)}</p><small>Priority is a resale-workflow heuristic, not a measured profit percentage or guarantee.</small></div>
    <div class="action"><b>What makes it better:</b><p>${tips.map(t => `• ${t}`).join('<br>')}</p></div>
    <div class="action"><b>Ready-to-post listing</b><div class="copyBox" id="postText">${escapeHtml(post)}</div>
      <div class="grid two">
        <button onclick="copyPost()">Copy Listing</button>
        <button class="blue" onclick="copyListingAndOpen('facebook')">Copy + Open Marketplace</button>
      </div>
      <button class="ghost" onclick="copyListingAndOpen('ebay')">Copy + Open eBay Sell</button>
      <small>Scrap App prepares the listing. Facebook still requires the final Marketplace publish step; eBay requires seller sign-in/OAuth to publish.</small>
    </div>`;
  buildLinks();
}

async function copyPost() {
  const text = els('postText')?.innerText || '';
  try { await navigator.clipboard.writeText(text); alert('Post copied.'); }
  catch { alert('Copy failed. Long press the text and copy manually.'); }
}

function makeSavedId() {
  try { return crypto.randomUUID(); }
  catch { return `saved-${Date.now()}-${Math.random().toString(36).slice(2,8)}`; }
}

function readLocalInventory() {
  try {
    const value = JSON.parse(localStorage.getItem('valueScannerInventory') || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function writeLocalInventory(items) {
  localStorage.setItem('valueScannerInventory', JSON.stringify(items));
}

function buildSaveSnapshot() {
  const item = itemNameValue();
  if (!item) return null;

  const category = els('category')?.value || 'general';
  const low = Number(els('lowComp')?.value || currentItem?.low || lastResearch?.low || 0);
  const high = Number(els('highComp')?.value || currentItem?.high || lastResearch?.high || 0);
  const now = new Date().toLocaleString();

  return {
    savedId: currentItem?.savedId || makeSavedId(),
    item,
    category,
    low,
    high,
    fairPrice: Number(currentItem?.fairPrice || lastResearch?.median || 0),
    fastPrice: Number(currentItem?.fastPrice || lastResearch?.suggestedListPrice || 0),
    floorPrice: Number(currentItem?.floorPrice || lastResearch?.quickSalePrice || 0),
    holdPrice: Number(currentItem?.holdPrice || lastResearch?.high || 0),
    score: Number(currentItem?.score || 0),
    photo: selectedPhotoName || currentItem?.photo || '',
    listingText: currentItem?.listingText || generatedListing?.description || '',
    identification: lastIdentification ? {
      itemName: lastIdentification.itemName || '',
      brand: lastIdentification.brand || '',
      model: lastIdentification.model || '',
      verified: Boolean(lastIdentification.verified),
      photoVerified: Boolean(lastIdentification.photoVerified),
      verificationMethod: lastIdentification.verificationMethod || '',
      confidence: Number(lastIdentification.confidence || 0)
    } : null,
    research: lastResearch ? {
      low: Number(lastResearch.low || 0),
      high: Number(lastResearch.high || 0),
      median: Number(lastResearch.median || 0),
      sources: Array.isArray(lastResearch.sources) ? lastResearch.sources.slice(0,8) : []
    } : null,
    created: currentItem?.created || now
  };
}

function upsertLocalSavedItem(snapshot) {
  const inv = readLocalInventory();
  const index = inv.findIndex(x => x.savedId && x.savedId === snapshot.savedId);
  if (index >= 0) inv[index] = snapshot;
  else inv.unshift(snapshot);
  writeLocalInventory(inv.slice(0, 300));
}

async function saveItem() {
  const snapshot = buildSaveSnapshot();
  const status = els('saveStatus');
  if (!snapshot) {
    if (status) status.textContent = 'Enter or identify an item first.';
    return;
  }

  const button = els('saveCurrentBtn');
  if (button) button.disabled = true;
  if (status) status.textContent = 'Saving…';

  // Local persistence is the guaranteed first save.
  try {
    upsertLocalSavedItem(snapshot);
    currentItem = { ...(currentItem || {}), ...snapshot };
  } catch (error) {
    if (button) button.disabled = false;
    if (status) status.textContent = `Save failed: ${error.message}`;
    return;
  }

  let cloudMessage = '';
  if (cloudAccount()) {
    try {
      await cloudRequest('scrap_items', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(itemToCloudRow(snapshot))
      });
      cloudMessage = ' • cloud synced';
    } catch (error) {
      cloudMessage = ' • saved on this device; cloud sync will need retry';
    }
  }

  await renderInventory();
  if (status) status.textContent = `Saved: ${snapshot.item}${cloudMessage}`;
  window.scrapAnalytics?.track('item_saved', { category: snapshot.category });
  if (button) button.disabled = false;
}

async function clearInventory() {
  if (!confirm('Clear saved inventory?')) return;
  try {
    const account = cloudAccount();
    if (account) {
      await cloudRequest(`scrap_items?user_id=eq.${encodeURIComponent(account.user.id)}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' }
      });
    } else {
      localStorage.removeItem('valueScannerInventory');
    }
    await renderInventory();
  } catch (error) {
    alert(`Clear failed: ${error.message}`);
  }
}

async function renderInventory() {
  const localInv = readLocalInventory();
  let inv = [...localInv];
  let cloudWarning = '';

  if (cloudAccount()) {
    try {
      const rows = await cloudRequest('scrap_items?select=*&order=created_at.desc', { method: 'GET' });
      const cloudInv = Array.isArray(rows) ? rows.map(cloudRowToItem) : [];
      const seen = new Set(cloudInv.map(x => x.savedId).filter(Boolean));
      inv = [...cloudInv, ...localInv.filter(x => !x.savedId || !seen.has(x.savedId))];
    } catch (error) {
      cloudWarning = '<div class="action warningBox"><b>Cloud sync unavailable.</b><br>Showing items saved on this device.</div>';
    }
  }

  const totalFast = inv.reduce((sum, x) => sum + Number(x.fastPrice || 0), 0);
  const totalHold = inv.reduce((sum, x) => sum + Number(x.holdPrice || 0), 0);
  const storageLabel = cloudAccount() ? 'Cloud inventory' : 'Admin local inventory';
  els('inventory').innerHTML = `${cloudWarning}<div class="action"><b>${storageLabel}</b><br><b>Saved items:</b> ${inv.length}<br><b>Fast-sale total:</b> ${totalFast}<br><b>Hold-out total:</b> ${totalHold}</div>${inv.map(x => `<div class="item"><b>${x.item}</b><br>${x.category} • list ${x.fastPrice} • priority ${x.score}/100${x.photo ? `<br>Photo: ${x.photo}` : ''}${x.listingText ? '<br><span class="tiny">Listing text saved</span>' : ''}<br><small>${x.created}</small></div>`).join('')}`;
}

const installBtn = els('installBtn');
if (installBtn) {
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.classList.remove('hidden');
  });
  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installBtn.classList.add('hidden');
  });
}
// Offline service-worker caching is intentionally disabled for subscription access control.
window.scrapHandlePhoto = handlePhoto;
const cameraStatus = els('photoHandoffStatus');
if (cameraStatus) cameraStatus.textContent = 'Scanner ready. Take or upload a photo to identify it.';
['itemName', 'category'].forEach(id => els(id).addEventListener('input', buildLinks));
buildLinks();
renderInventory();
