// ==UserScript==
// @name         Pong SimpCity AI Scraper
// @namespace    https://odiac22.github.io/pong/
// @version      1.15.4
// @description  Streams direct creator handles immediately, then uses local AI only for ambiguous SimpCity post text.
// @match        https://simpcity.cr/threads/*
// @match        https://www.simpcity.cr/threads/*
// @match        https://simpcity.cr/tags/*
// @match        https://www.simpcity.cr/tags/*
// @match        https://simpcity.cr/search/*
// @match        https://www.simpcity.cr/search/*
// @match        https://simpcity.cr/forums/*
// @match        https://www.simpcity.cr/forums/*
// @match        https://simpcity.cr/*
// @match        https://www.simpcity.cr/*
// @include      https://simpcity.*/threads/*
// @include      https://www.simpcity.*/threads/*
// @include      https://simpcity.*/tags/*
// @include      https://www.simpcity.*/tags/*
// @include      https://simpcity.*/search/*
// @include      https://www.simpcity.*/search/*
// @include      https://simpcity.*/forums/*
// @include      https://www.simpcity.*/forums/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_cookie
// @grant        GM.cookie
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_openInTab
// @connect      127.0.0.1
// @connect      192.168.1.124
// @connect      *
// @downloadURL  https://odiac22.github.io/pong/pong-simpcity.user.js
// @updateURL    https://odiac22.github.io/pong/pong-simpcity.user.js
// ==/UserScript==

(() => {
  'use strict';
  const SIMPCITY_HOST_PATTERN = /^(?:www\.)?simpcity\.[a-z0-9-]+$/i;
  const isSimpCityHost = hostname => SIMPCITY_HOST_PATTERN.test(String(hostname || '').toLowerCase());
  if (!isSimpCityHost(location.hostname) || !/^\/(?:threads|tags|search|forums)\//i.test(location.pathname)) return;

  const PAGE_CONCURRENCY = 2;
  const SCRIPT_VERSION = '1.15.4';
  const FORUM_CREATOR_CONCURRENCY = 3;
  // Use a conservative source pace. The PC worker still delegates
  // to the server's shared adaptive limiter, so both Recall channels remain
  // globally coordinated and back off on 403/429 responses.
  const SIMPCITY_REQUEST_GAP_MS = 1200;
  const SIMPCITY_RATE_LIMIT_PAUSE_MS = 60_000;
  // SimpCity answers a too-fast crawl with a "Verify you are human" page.
  // Recall never solves or dodges it: every worker cools down together and
  // retries the same page afterwards instead of skipping it.
  const SIMPCITY_CHALLENGE_PAUSE_MS = 180_000;
  const AI_BATCH_SIZE = 10;
  const AI_CONCURRENCY = 2;
  const MAX_LINKED_THREADS = 24;
  const MAX_LINKED_THREAD_DEPTH = 2;
  const MAX_LINKED_THREAD_PAGES = 40;
  const endpoints = Array.isArray(globalThis.PONG_LOCAL_ENDPOINTS)
    ? globalThis.PONG_LOCAL_ENDPOINTS
    : ['http://192.168.1.124:8787', 'http://127.0.0.1:8787'];
  const monthDate = /^(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},\s+\d{4}\s*$/i;
  let diagnosticSink = () => {};
  let simpCityNextRequestAt = 0;
  let simpCityRateLimitUntil = 0;
  const diagnostic = (message, details = '') => {
    try { diagnosticSink(message, details); } catch (_) {}
  };
  const delay = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
  const paceSimpCityRequest = async () => {
    if (globalThis.PONG_PC_BACKGROUND_CONTEXT) {
      try {
        const permit = await sendToPong('/simpcity/source/permit', {
          channel: Number(globalThis.PONG_SIMPCITY_CHANNEL || 1)
        }, 10000);
        if (Number(permit?.waitMs) > 0) await delay(Number(permit.waitMs));
        // Honor a human-check cooldown this worker just saw even if the
        // server has not recorded it yet.
        if (simpCityRateLimitUntil > Date.now()) await delay(simpCityRateLimitUntil - Date.now());
        return;
      } catch (error) {
        diagnostic('Shared PC pacing unavailable; using local pacing', error?.message || String(error));
      }
    }
    const now = Date.now();
    const slot = Math.max(now, simpCityNextRequestAt, simpCityRateLimitUntil);
    simpCityNextRequestAt = slot + SIMPCITY_REQUEST_GAP_MS + Math.floor(Math.random() * 200);
    if (slot > now) await delay(slot - now);
  };
  const waitForDiscoveryCapacity = async channel => {
    // Recall 1/2 traverse all requested listing pages independently of what
    // the player has watched. Network pacing and worker counts remain bounded.
    // Keep the separate Artist Lookup queue's interactive buffer policy.
    if (Number(channel) !== 3) return;
    while (true) {
      const permit = await sendToPong('/simpcity/discovery/permit', { channel }, 10000);
      const unseen = Math.max(0, Number(permit?.unseen || 0));
      // Enforce five client-side too so the active queue adopts the new cap
      // without requiring a server restart that would discard queued names.
      if (!permit?.paused && unseen < 5) return;
      diagnostic('Discovery paused', `${permit.unseen} unseen profiles ready in Pong ${channel}`);
      await delay(Math.max(500, Number(permit.waitMs || 1000)));
    }
  };
  const noteSimpCityRateLimit = error => {
    const message = error?.message || String(error || '');
    if (!/HTTP\s*(?:403|429)|rate.?limit|too many requests/i.test(message)) return false;
    simpCityRateLimitUntil = Math.max(simpCityRateLimitUntil, Date.now() + SIMPCITY_RATE_LIMIT_PAUSE_MS);
    diagnostic('SimpCity rate limit detected', `pause=${SIMPCITY_RATE_LIMIT_PAUSE_MS}ms; ${message}`);
    if (globalThis.PONG_PC_BACKGROUND_CONTEXT) {
      void sendToPong('/simpcity/source/rate-limit', {
        durationMs: SIMPCITY_RATE_LIMIT_PAUSE_MS
      }, 10000).catch(() => {});
    }
    return true;
  };

  const isSimpCityChallenge = html => /<title\b[^>]*>[^<]*(?:ddos.guard|checking your browser|just a moment)|verify you are human|\/captcha\?id=/i.test(String(html || ''));
  const noteSimpCityChallenge = (where = '') => {
    simpCityRateLimitUntil = Math.max(simpCityRateLimitUntil, Date.now() + SIMPCITY_CHALLENGE_PAUSE_MS);
    diagnostic('SimpCity human check shown; cooling down', `pause=${SIMPCITY_CHALLENGE_PAUSE_MS}ms; ${where}`);
    if (globalThis.PONG_PC_BACKGROUND_CONTEXT) {
      void sendToPong('/simpcity/source/rate-limit', {
        durationMs: SIMPCITY_CHALLENGE_PAUSE_MS
      }, 10000).catch(() => {});
    }
  };

  const terminalPongServerError = error => {
    if (error?.status === 409) return true;
    if (!error?.serverResponse) return false;
    return ![408, 429, 502, 503, 504].includes(Number(error.status || 0));
  };

  const sendToPong = async (pathname, payload, timeout = 90000) => {
    let lastError = '';
    diagnostic('API request started', `POST ${pathname}; timeout=${timeout}ms; endpoints=${endpoints.join(', ')}`);
    for (const endpoint of endpoints) {
      for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        const modernRequest = globalThis.GM?.xmlHttpRequest;
        const legacyRequest = globalThis.GM_xmlhttpRequest;
        const request = typeof modernRequest === 'function'
          ? modernRequest.bind(globalThis.GM)
          : typeof legacyRequest === 'function'
            ? legacyRequest
            : null;
        if (!request) throw new Error('Tampermonkey network permission is unavailable');
        diagnostic('Tampermonkey request attempt', `${endpoint}${pathname}; attempt ${attempt}/4`);
        return await new Promise((resolve, reject) => {
          request({
            method: 'POST', url: `${endpoint}${pathname}`,
            headers: {
              'Content-Type': 'application/json',
              'X-Pong-SimpCity-Controller': '1'
            },
            data: JSON.stringify(payload), timeout,
            onload: response => {
              let data = {};
              try { data = JSON.parse(response.responseText || '{}'); } catch (_) {}
              const successful = response.status >= 200 && response.status < 300 && data.ok !== false;
              diagnostic('Tampermonkey response', `${endpoint}${pathname}; HTTP ${response.status}; ok=${successful}`);
              if (successful) resolve(data);
              else {
                const error = new Error(data.error || `POST ${pathname} returned HTTP ${response.status}`);
                error.status = response.status;
                error.serverResponse = Boolean(data.error) || (response.status >= 400 && response.status < 500);
                reject(error);
              }
            },
            onerror: response => {
              diagnostic('Tampermonkey connection error', `${endpoint}${pathname}; ${response?.error || 'no detail'}`);
              reject(new Error(`connection failed${response?.error ? `: ${response.error}` : ''}`));
            },
            ontimeout: () => {
              diagnostic('Tampermonkey timeout', `${endpoint}${pathname}; ${timeout}ms`);
              reject(new Error('connection timed out'));
            }
          });
        });
      } catch (error) {
        if (terminalPongServerError(error)) throw error;
        lastError = error?.message || String(error);
        diagnostic('Tampermonkey attempt failed', `${endpoint}${pathname}; ${lastError}`);
      }
      try {
        diagnostic('Browser fetch fallback attempt', `${endpoint}${pathname}; attempt ${attempt}/4`);
        const response = await fetch(`${endpoint}${pathname}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Pong-SimpCity-Controller': '1'
          },
          body: JSON.stringify(payload),
          cache: 'no-store'
        });
        const data = await response.json().catch(() => ({}));
        diagnostic('Browser fetch response', `${endpoint}${pathname}; HTTP ${response.status}; ok=${data.ok !== false}`);
        if (response.ok && data.ok !== false) return data;
        const responseError = new Error(data.error || `POST ${pathname} returned HTTP ${response.status}`);
        responseError.status = response.status;
        responseError.serverResponse = Boolean(data.error) || (response.status >= 400 && response.status < 500);
        if (terminalPongServerError(responseError)) throw responseError;
        lastError = responseError.message;
      } catch (error) {
        if (terminalPongServerError(error)) throw error;
        lastError = `${lastError}; fetch ${error?.message || error}`;
        diagnostic('Browser fetch failed', `${endpoint}${pathname}; ${error?.message || error}`);
      }
      if (attempt < 4) {
        diagnostic('Retry scheduled', `${endpoint}${pathname}; wait=${600 * attempt}ms`);
        await new Promise(resolve => setTimeout(resolve, 600 * attempt));
      }
      }
    }
    diagnostic('API request exhausted', `${pathname}; ${lastError || 'server not reachable'}`);
    throw new Error(`PC AI unavailable: ${lastError || 'server not reachable'}`);
  };

  const getFromPong = async (pathname, timeout = 12000) => {
    let lastError = '';
    for (const endpoint of endpoints) {
      try {
        const modernRequest = globalThis.GM?.xmlHttpRequest;
        const legacyRequest = globalThis.GM_xmlhttpRequest;
        const request = typeof modernRequest === 'function'
          ? modernRequest.bind(globalThis.GM)
          : typeof legacyRequest === 'function'
            ? legacyRequest
            : null;
        if (!request) throw new Error('Tampermonkey network permission is unavailable');
        return await new Promise((resolve, reject) => request({
          method: 'GET',
          url: `${endpoint}${pathname}`,
          headers: { 'X-Pong-SimpCity-Controller': '1' },
          timeout,
          onload: response => {
            let data = {};
            try { data = JSON.parse(response.responseText || '{}'); } catch (_) {}
            if (response.status >= 200 && response.status < 300 && data.ok !== false) resolve(data);
            else reject(new Error(data.error || `HTTP ${response.status}`));
          },
          onerror: response => reject(new Error(response?.error || 'connection failed')),
          ontimeout: () => reject(new Error('connection timed out'))
        }));
      } catch (error) {
        lastError = error?.message || String(error);
      }
    }
    throw new Error(lastError || 'PC server not reachable');
  };

  const absoluteUrl = (raw, base) => {
    try { return new URL(raw, base).href; } catch (_) { return ''; }
  };

  const readSimpCitySessionCookies = async () => {
    try {
      if (globalThis.GM?.cookie?.list) {
        return await globalThis.GM.cookie.list({ url: location.href });
      }
      if (globalThis.GM_cookie?.list) {
        return await new Promise((resolve, reject) => {
          globalThis.GM_cookie.list({ url: location.href }, (cookies, error) => {
            if (error) reject(new Error(error));
            else resolve(cookies || []);
          });
        });
      }
    } catch (_) {}
    return [];
  };
  const hasSimpCityLoginCookie = cookies => (cookies || []).some(cookie =>
    /(?:^|_)(?:user|member)$/i.test(String(cookie?.name || ''))
  );
  const canonicalSimpCityThreadUrl = raw => {
    try {
      const url = new URL(raw, location.href);
      if (!isSimpCityHost(url.hostname)) return '';
      const match = url.pathname.match(/^\/threads\/([^/?#]+)/i);
      if (!match) return '';
      url.protocol = 'https:';
      url.hostname = 'simpcity.cr';
      url.pathname = `/threads/${match[1]}/`;
      url.search = '';
      url.hash = '';
      return url.toString();
    } catch (_) { return ''; }
  };
  const canonicalSimpCityListingUrl = raw => {
    try {
      const url = new URL(raw, location.href);
      if (!isSimpCityHost(url.hostname) || !/^\/(?:tags|search|forums)\//i.test(url.pathname)) return '';
      url.protocol = 'https:';
      url.hostname = 'simpcity.cr';
      url.pathname = url.pathname.replace(/\/page-\d+\/?$/i, '/');
      url.searchParams.delete('page');
      url.hash = '';
      return url.toString();
    } catch (_) { return ''; }
  };
  const fileLabel = raw => {
    try { return decodeURIComponent(new URL(raw, location.href).pathname.split('/').filter(Boolean).at(-1) || ''); }
    catch (_) { return ''; }
  };
  const uniqueObjects = (items, keyFn) => [...new Map(items.filter(Boolean).map(item => [keyFn(item), item])).values()];

  function createPageTimeouts() {
    let latency = 5000;
    return {
      budget(attempt = 1) {
        return Math.min(60000, Math.max(12000, latency * 4) * Math.min(4, attempt));
      },
      observe(ms) { latency = latency * 0.75 + ms * 0.25; }
    };
  }
  const pageTimeouts = createPageTimeouts();
  const userscriptRequest = options => new Promise((resolve, reject) => {
    const modernRequest = globalThis.GM?.xmlHttpRequest;
    const legacyRequest = globalThis.GM_xmlhttpRequest;
    const request = typeof modernRequest === 'function'
      ? modernRequest.bind(globalThis.GM)
      : typeof legacyRequest === 'function'
        ? legacyRequest
        : null;
    if (!request) return reject(new Error('Tampermonkey request API unavailable'));
    request({
      ...options,
      onload: response => response.status >= 200 && response.status < 300
        ? resolve(response)
        : reject(new Error(`HTTP ${response.status}`)),
      onerror: response => reject(new Error(response?.error || 'connection failed')),
      ontimeout: () => reject(new Error('connection timed out'))
    });
  });

  async function fetchSimpCityPage(url, pageNumber) {
    let lastError = '';
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        // Tampermonkey owns this request outside the page lifecycle, so work
        // is much less likely to stall when Firefox is backgrounded on Android.
        await paceSimpCityRequest();
        const started = performance.now();
        const response = await userscriptRequest({
          method: 'GET', url, timeout: pageTimeouts.budget(attempt), anonymous: false,
          headers: { Accept: 'text/html,application/xhtml+xml' }
        });
        const html = String(response.responseText || '');
        pageTimeouts.observe(performance.now() - started);
        if (!/<(?:article|div)\b[^>]*class=["'][^"']*\bmessage\b/i.test(html)) {
          if (isSimpCityChallenge(html)) {
            noteSimpCityChallenge(`page=${pageNumber}; attempt ${attempt}`);
            throw Object.assign(new Error('Site access check blocked the artist page'), { siteBlocked: true });
          }
          throw new Error('page contained no posts');
        }
        return html;
      } catch (userscriptError) {
        if (userscriptError?.siteBlocked) {
          if (attempt >= 4) throw userscriptError;
          lastError = userscriptError.message;
          continue;
        }
        lastError = userscriptError?.message || String(userscriptError);
        if (noteSimpCityRateLimit(userscriptError)) continue;
      }
      try {
        await paceSimpCityRequest();
        const response = await fetch(url, {
          credentials: 'include', cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(Math.ceil(pageTimeouts.budget(attempt)))
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const html = await response.text();
        if (!/<(?:article|div)\b[^>]*class=["'][^"']*\bmessage\b/i.test(html)) {
          if (isSimpCityChallenge(html)) {
            noteSimpCityChallenge(`page=${pageNumber}; attempt ${attempt}`);
            throw Object.assign(new Error('Site access check blocked the artist page'), { siteBlocked: true });
          }
          throw new Error('page contained no posts');
        }
        return html;
      } catch (nativeError) {
        if (nativeError?.siteBlocked) {
          if (attempt >= 4) throw nativeError;
          lastError = nativeError.message;
          continue;
        }
        lastError = `${lastError}; ${nativeError?.message || nativeError}`;
        noteSimpCityRateLimit(nativeError);
      }
      await delay(1000 * attempt);
    }
    throw new Error(`page ${pageNumber} failed after retries: ${lastError}`);
  }

  async function fetchSimpCityListingPage(url, pageNumber) {
    let lastError = '';
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        await paceSimpCityRequest();
        const started = performance.now();
        const response = await userscriptRequest({
          method: 'GET', url, timeout: pageTimeouts.budget(attempt), anonymous: false,
          headers: { Accept: 'text/html,application/xhtml+xml' }
        });
        const html = String(response.responseText || '');
        pageTimeouts.observe(performance.now() - started);
        if (isSimpCityChallenge(html)) {
          // A tab would only meet the same human check; cool down and retry.
          noteSimpCityChallenge(`search page=${pageNumber}; attempt ${attempt}`);
          lastError = 'Site access check (human verification) is cooling down';
          continue;
        }
        if (!/href=["'][^"']*\/threads\//i.test(html)) throw new Error('page contained no thread results');
        return { html, url: String(response.finalUrl || url) };
      } catch (error) {
        lastError = error?.message || String(error);
        if (noteSimpCityRateLimit(error)) continue;
      }
      if (globalThis.PONG_PC_BACKGROUND_CONTEXT && globalThis.PONG_SIMPCITY_WORKER_ID) {
        // A fetch cannot execute the site's normal access-check navigation.
        // Let one temporary tab in this same private browser load it normally.
        // Captchas/login that remain blocked are reported, never bypassed.
        diagnostic('Search page navigation recovery', `page=${pageNumber}; attempt ${attempt}/4`);
        try {
          return await sendToPong('/simpcity/listing-page', {
            channel: globalThis.PONG_SIMPCITY_CHANNEL,
            workerId: globalThis.PONG_SIMPCITY_WORKER_ID, url
          // Two listing requests may share the serialized navigation lane.
          }, 110000);
        } catch (recoveryError) {
          // One slow/blocked recovery must not end the whole Recall run:
          // back off and try the page again. Expired searches and stopped
          // workers are final.
          const message = recoveryError?.message || String(recoveryError);
          if (/search expired|no longer active/i.test(message) || attempt >= 4) throw recoveryError;
          lastError = `${lastError}; ${message}`;
          diagnostic('Search page navigation recovery failed', `page=${pageNumber}; attempt ${attempt}/4; ${message}`);
          await delay(15000 * attempt);
          continue;
        }
      }
      try {
        await paceSimpCityRequest();
        const response = await fetch(url, { credentials: 'include', cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(Math.ceil(pageTimeouts.budget(attempt))) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const html = await response.text();
        if (!/href=["'][^"']*\/threads\//i.test(html)) throw new Error('page contained no thread results');
        return { html, url: String(response.url || url) };
      } catch (error) {
        lastError = `${lastError}; ${error?.message || error}`;
        noteSimpCityRateLimit(error);
      }
      await delay(1000 * attempt);
    }
    throw new Error(`search page ${pageNumber} failed: ${lastError}`);
  }

  const lookupIdentity = value => String(value || '')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '');
  const listingThreadUrls = (html, baseUrl, artistQuery = '') => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const threads = [];
    const seen = new Set();
    const lookupKey = lookupIdentity(artistQuery);
    // XenForo result titles are the authoritative visible ordering. Restrict
    // forum/search scans to those rows so sidebar/recent-thread links cannot
    // jump ahead of the first creator in the listing.
    const resultAnchors = doc.querySelectorAll(
      '.structItem-title a[href*="/threads/"], .contentRow-title a[href*="/threads/"], h3.contentRow-title a[href*="/threads/"]'
    );
    const anchors = resultAnchors.length
      ? resultAnchors
      : doc.querySelectorAll('main a[href*="/threads/"], .p-body-main a[href*="/threads/"]');
    for (const anchor of anchors) {
      const threadUrl = canonicalSimpCityThreadUrl(absoluteUrl(anchor.getAttribute('href'), baseUrl));
      if (!threadUrl || seen.has(threadUrl)) continue;
      const slug = decodeURIComponent(new URL(threadUrl).pathname.split('/').filter(Boolean)[1] || '');
      if (/\b(?:rules?|guidelines?|who-is-this|request|posting-etiquette|community-rules|help)\b/i.test(slug)) continue;
      if (lookupKey) {
        const slugKey = lookupIdentity(slug.replace(/\.\d+$/, ''));
        const titleKey = lookupIdentity(anchor.textContent || anchor.title || '');
        if (
          slugKey !== lookupKey &&
          titleKey !== lookupKey &&
          !slugKey.startsWith(lookupKey) &&
          !titleKey.startsWith(lookupKey)
        ) continue;
      }
      seen.add(threadUrl);
      threads.push(threadUrl);
    }
    // A creator can have a discussion thread plus multiple historical profile
    // threads. Truncating exact title matches here silently discarded valid
    // profiles before Recall could inspect even page 1.
    return threads;
  };

  const listingPageCount = html => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const pages = [1];
    for (const anchor of doc.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href') || '';
      const value = Number(href.match(/\/page-(\d+)/i)?.[1] || href.match(/[?&]page=(\d+)/i)?.[1] || 0);
      if (value > 0) pages.push(value);
    }
    return Math.max(...pages);
  };

  const listingPageUrl = (rootUrl, page) => {
    const url = new URL(rootUrl);
    if (/^\/search\//i.test(url.pathname)) {
      if (page > 1) url.searchParams.set('page', String(page));
      else url.searchParams.delete('page');
    } else if (page > 1) {
      url.pathname = `${url.pathname.replace(/\/$/, '')}/page-${page}`;
    }
    return url.toString();
  };

  const listingPageIdentity = raw => {
    try {
      const url = new URL(raw, location.href);
      url.protocol = 'https:';
      url.hostname = 'simpcity.cr';
      url.hash = '';
      url.searchParams.sort();
      return url.toString();
    } catch (_) { return ''; }
  };

  const listingPageNumber = raw => {
    try {
      const url = new URL(raw, location.href);
      return Number(url.searchParams.get('page') || url.pathname.match(/\/page-(\d+)/i)?.[1] || 1);
    } catch (_) { return 1; }
  };

  const listingContinuationUrls = (html, baseUrl, rootUrl) => {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const currentSearch = new URL(baseUrl, rootUrl);
    const currentPage = listingPageNumber(baseUrl);
    const candidates = new Map();
    // XenForo search pages show only a small numbered window and then a
    // "View older posts" continuation. Follow the site's href until it ends.
    const anchors = doc.querySelectorAll(
      '.pageNavWrapper a[href], .pageNav a[href], a.pageNav-jump[href], a[rel="next"][href], a[href]'
    );
    for (const anchor of anchors) {
      const label = String(anchor.textContent || anchor.getAttribute('aria-label') || anchor.title || '').trim();
      const inPager = Boolean(anchor.closest?.('.pageNavWrapper,.pageNav')) ||
        anchor.matches?.('a.pageNav-jump,a[rel="next"]');
      const isOlder = /\b(?:view\s+)?older\s+(?:posts?|results?)\b/i.test(label);
      if (!inPager && !isOlder) continue;
      let candidate;
      try { candidate = new URL(anchor.getAttribute('href'), baseUrl); }
      catch (_) { continue; }
      if (!isSimpCityHost(candidate.hostname) || !/^\/search\//i.test(candidate.pathname)) continue;
      // "View older posts" creates a new /search/{id}/ window. Its numbered
      // pages must be compared with that current window, not the original ID.
      const sameSearch = candidate.pathname.replace(/\/$/, '') === currentSearch.pathname.replace(/\/$/, '');
      const candidatePage = listingPageNumber(candidate.href);
      if (!isOlder && (!sameSearch || candidatePage <= currentPage)) continue;
      candidate.protocol = 'https:';
      candidate.hostname = 'simpcity.cr';
      candidate.hash = '';
      const identity = listingPageIdentity(candidate.href);
      if (identity) candidates.set(identity, candidate.href);
    }
    return [...candidates.values()].sort((left, right) => listingPageNumber(left) - listingPageNumber(right));
  };

  function extractPostPayloads(html, pageNumber, pageUrl) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let articles = [...doc.querySelectorAll('article.message')];
    if (!articles.length) articles = [...doc.querySelectorAll('.message')];
    return articles.map((article, index) => {
      const body = article.querySelector('.message-body .bbWrapper, .message-body, .bbWrapper');
      if (!body) return null;
      const clone = body.cloneNode(true);
      // Quoted text must not influence creator identity, but old posts often
      // quote the only surviving media embed. Capture only link/media element
      // attributes from quotes before removing their names and prose.
      const quotedMediaEntries = [...clone.querySelectorAll([
        'blockquote a[href]', 'blockquote iframe[src]', 'blockquote video[src]', 'blockquote source[src]',
        '.bbCodeBlock--quote a[href]', '.bbCodeBlock--quote iframe[src]',
        '.bbCodeBlock--quote video[src]', '.bbCodeBlock--quote source[src]'
      ].join(','))].map(element => ({
        text: String(element.textContent || element.title || '').trim().slice(0, 240),
        candidates: [
          element.getAttribute('href'), element.getAttribute('src'),
          element.dataset?.url, element.dataset?.href, element.dataset?.src,
          element.getAttribute('data-target'), element.outerHTML
        ]
      }));
      clone.querySelectorAll('blockquote,.bbCodeBlock--quote,.message-signature,.message-footer,.reactionsBar,button,script,style').forEach(node => node.remove());
      const visibleMediaEntries = [...clone.querySelectorAll('a[href],iframe[src],video[src],source[src]')].map(element => ({
        text: String(element.textContent || element.title || '').trim().slice(0, 240),
        candidates: [
          element.getAttribute('href'), element.getAttribute('src'),
          element.dataset?.url, element.dataset?.href, element.dataset?.src,
          element.getAttribute('data-target'), element.outerHTML
        ]
      }));
      const links = [...visibleMediaEntries, ...quotedMediaEntries].flatMap(entry => {
        const text = entry.text;
        const pending = entry.candidates.slice();
        const found = [];
        const seen = new Set();
        while (pending.length && found.length < 12) {
          const raw = String(pending.shift() || '').replace(/&amp;/gi, '&').trim();
          if (!raw || seen.has(raw)) continue;
          seen.add(raw);
          let decoded = raw;
          try { decoded = decodeURIComponent(raw.replace(/\+/g, '%20')); } catch (_) {}
          if (decoded !== raw) pending.push(decoded);
          if (/^[a-z0-9_-]{12,}={0,2}$/i.test(raw)) {
            try {
              const base64 = raw.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(raw.length / 4) * 4, '=');
              const unwrapped = atob(base64);
              if (/^https?:\/\//i.test(unwrapped)) pending.push(unwrapped);
            } catch (_) {}
          }
          for (const match of raw.matchAll(/https?(?::|%3a)(?:\/\/|%2f%2f)[^\s<>'"\])}]+/gi)) pending.push(match[0]);
          const url = absoluteUrl(raw, pageUrl);
          if (!url) continue;
          try {
            const parsed = new URL(url);
            if (isSimpCityHost(parsed.hostname)) {
              for (const key of ['link', 'url', 'target', 'to', 'u', 'redirect']) {
                const target = parsed.searchParams.get(key);
                if (target) pending.push(target);
              }
              const linkedThreadUrl = canonicalSimpCityThreadUrl(parsed);
              if (linkedThreadUrl) {
                found.push({ text, url: linkedThreadUrl.slice(0, 1500), simpcityThread: true });
              }
            } else if (!/\/members\//i.test(url) && !/(?:#post-|\/page-\d+)/i.test(url)) {
              found.push({ text, url: url.slice(0, 1500) });
            }
          } catch (_) {}
        }
        return found;
      }).filter(Boolean);
      const hiddenMarkupCandidates = [clone.outerHTML.replace(/&amp;/gi, '&')];
      try { hiddenMarkupCandidates.push(decodeURIComponent(hiddenMarkupCandidates[0])); } catch (_) {}
      for (const markup of hiddenMarkupCandidates) {
        for (const match of markup.matchAll(/https?:\/\/[^\s<>'"\])}]+/gi)) {
          const rawUrl = match[0].replace(/&(?:quot|amp);.*$/i, '').replace(/[),.;]+$/, '');
          try {
            const parsed = new URL(rawUrl);
            const linkedThreadUrl = canonicalSimpCityThreadUrl(parsed);
            if (linkedThreadUrl) {
              links.push({ text: '', url: linkedThreadUrl, simpcityThread: true });
            } else if (!isSimpCityHost(parsed.hostname)) {
              parsed.hash = '';
              links.push({ text: '', url: parsed.toString().slice(0, 1500) });
            }
          } catch (_) {}
        }
      }
      const attachments = [];
      clone.querySelectorAll('img').forEach(image => {
        [image.alt, image.title, fileLabel(image.getAttribute('src'))].forEach(value => {
          value = String(value || '').trim();
          if (value) attachments.push(value.slice(0, 300));
        });
      });
      clone.querySelectorAll('a[href]').forEach(anchor => {
        const href = anchor.getAttribute('href') || '';
        if (/\.(?:jpe?g|png|webp|gif|mp4|mov|webm)(?:\?|$)/i.test(href)) attachments.push(fileLabel(href));
      });
      let lines = String(clone.innerText || clone.textContent || '').split(/\r?\n/).map(line => line.trim());
      while (lines.length && (!lines[0] || monthDate.test(lines[0]) || /^Add bookmark$/i.test(lines[0]) || /^#\d+$/.test(lines[0]))) lines.shift();
      const edited = lines.findIndex(line => /^Last edited\s*:/i.test(line));
      if (edited >= 0) lines = lines.slice(0, edited);
      const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 14000);
      if (!text && !links.length && !attachments.length) return null;
      return {
        postId: String(article.id || article.dataset?.content || `page-${pageNumber}-post-${index + 1}`),
        page: pageNumber, text,
        links: uniqueObjects(links, item => item.url).slice(0, 180),
        attachments: [...new Set(attachments.filter(Boolean))].slice(0, 50)
      };
    }).filter(Boolean);
  }

  document.getElementById('pong-simpcity-scraper')?.remove();
  const panel = document.createElement('div');
  panel.id = 'pong-simpcity-scraper';
  panel.style.cssText = 'position:fixed;z-index:2147483647;left:10px;right:10px;bottom:12px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:10px;background:#10141ef5;border:1px solid #5f78a8;border-radius:12px;color:#fff;font:600 15px system-ui,sans-serif;box-shadow:0 4px 24px #000b';
  panel.innerHTML = `<span data-status style="flex:1;min-width:180px">v${SCRIPT_VERSION} · streaming PC handoff</span><button data-scrape="1" style="padding:11px 12px;font:inherit">Pong 1 Scrape</button><button data-scrape="2" style="padding:11px 12px;font:inherit">Pong 2 Scrape</button><button data-scrape="3" hidden aria-hidden="true"></button><button data-copy style="padding:11px;font:inherit">Copy Log</button><button data-close style="padding:11px;font:inherit">×</button>`;
  document.body.appendChild(panel);
  const resumeLabel = document.createElement('label');
  resumeLabel.style.cssText = 'display:flex;align-items:center;gap:5px;font:inherit;white-space:nowrap';
  resumeLabel.innerHTML = '<input data-resume type="checkbox" style="width:18px;height:18px"> Resume';
  panel.insertBefore(resumeLabel, panel.querySelector('[data-scrape]'));
  const multiLabel = document.createElement('label');
  multiLabel.style.cssText = 'display:flex;align-items:center;gap:5px;font:inherit;white-space:nowrap';
  multiLabel.innerHTML = '<input data-multi type="checkbox" style="width:18px;height:18px"> Multi';
  panel.insertBefore(multiLabel, panel.querySelector('[data-scrape]'));
  panel.querySelector('[data-close]').onclick = () => panel.remove();
  const status = panel.querySelector('[data-status]');
  const resumeCheckbox = panel.querySelector('[data-resume]');
  const multiCheckbox = panel.querySelector('[data-multi]');
  const logLines = [];
  diagnosticSink = (message, details = '') => {
    const stamp = new Date().toISOString();
    const line = `[${stamp}] ${message}${details ? ` | ${details}` : ''}`;
    logLines.push(line);
    if (logLines.length > 500) logLines.splice(0, logLines.length - 500);
  };
  panel.querySelector('[data-copy]').onclick = async event => {
    const text = logLines.join('\n');
    try {
      if (typeof GM_setClipboard === 'function') GM_setClipboard(text, 'text');
      else await navigator.clipboard.writeText(text);
      event.currentTarget.textContent = 'Copied';
      setTimeout(() => { event.currentTarget.textContent = 'Copy Log'; }, 1200);
    } catch (error) {
      diagnostic('Copy failed', error?.message || String(error));
      event.currentTarget.textContent = 'Copy Failed';
    }
  };
  const buttons = [...panel.querySelectorAll('[data-scrape]')];
  const activeRunTokens = new Map();
  diagnostic('Script initialized', `version=${SCRIPT_VERSION}; page=${location.href}; mode=${globalThis.PONG_PC_BACKGROUND_CONTEXT ? 'PC worker' : 'Android controller'}; pageConcurrency=${PAGE_CONCURRENCY}; creatorConcurrency=${FORUM_CREATOR_CONCURRENCY}; requestGap=${SIMPCITY_REQUEST_GAP_MS}ms`);
  if (!globalThis.PONG_PC_BACKGROUND_CONTEXT) {
    sendToPong('/simpcity/resume/status', { sourceUrl: location.href }, 10000).then(result => {
      resumeCheckbox.checked = result?.available === true;
      resumeCheckbox.title = result?.available
        ? `Continue this exact URL after the last profile passed in Pong${Number(result?.passedProfiles || 0) ? ` (${Number(result.passedProfiles)} remembered)` : ''}`
        : 'No saved position exists for this exact URL yet';
      if (result?.available) {
        diagnostic('Exact profile resume recognized', `remembered=${Number(result?.passedProfiles || 0)}; source=${location.href}`);
      }
    }).catch(error => {
      diagnostic('Resume check unavailable', error?.message || String(error));
    });
  }

  const monitorPcWorker = async (channel, workerId, runToken) => {
    let consecutiveConnectionFailures = 0;
    let lastSummary = '';
    while (activeRunTokens.get(channel) === runToken) {
      await delay(3000);
      try {
        const response = await getFromPong(`/simpcity/background/status?channel=${channel}`);
        consecutiveConnectionFailures = 0;
        const run = response?.run;
        if (!run || run.id !== workerId) {
          const message = run ? `worker replaced by ${run.id}` : 'worker record is missing';
          status.textContent = `Pong ${channel}: PC worker unavailable · tap Copy Log`;
          diagnostic('PC worker unavailable', `channel=${channel}; expected=${workerId}; ${message}`);
          return;
        }
        const summary = `${run.state || 'unknown'}; ${run.status || 'no progress text'}; ${run.error || 'no error'}`;
        if (summary !== lastSummary) {
          diagnostic('PC worker status', `channel=${channel}; id=${workerId}; ${summary}`);
          lastSummary = summary;
        }
        if (run.state === 'error' || run.error) {
          status.textContent = `Pong ${channel}: PC error · tap Copy Log`;
          return;
        }
        if (run.state === 'complete') {
          status.textContent = `Pong ${channel}: PC scrape complete`;
          return;
        }
        if (run.state === 'cancelled') {
          status.textContent = `Pong ${channel}: PC scrape cancelled · tap Copy Log`;
          return;
        }
        status.textContent = run.status || `Pong ${channel}: PC running in background`;
      } catch (error) {
        consecutiveConnectionFailures++;
        diagnostic('PC status connection failed', `channel=${channel}; attempt=${consecutiveConnectionFailures}; ${error?.message || error}`);
        if (consecutiveConnectionFailures >= 2) {
          status.textContent = `Pong ${channel}: PC connection lost · tap Copy Log`;
        }
      }
    }
  };

  const runScrape = async channel => {
    const runToken = `${Date.now()}-${Math.random()}`;
    activeRunTokens.set(channel, runToken);
    const isCurrentRun = () => activeRunTokens.get(channel) === runToken;
    diagnostic('Scrape button pressed', `channel=${channel}; runToken=${runToken}`);
    try {
      const requestedSourceUrl = String(globalThis.PONG_SIMPCITY_SOURCE_URL || location.href);
      const artistLookupQuery = String(globalThis.PONG_SIMPCITY_ARTIST_QUERY || '').trim();
      const resumeSkipProfiles = globalThis.PONG_PC_BACKGROUND_CONTEXT
        ? Math.max(0, Math.floor(Number(globalThis.PONG_SIMPCITY_RESUME_SKIP_PROFILES || 0)))
        : 0;
      const multiEnabled = globalThis.PONG_PC_BACKGROUND_CONTEXT
        ? globalThis.PONG_SIMPCITY_MULTI === true
        : multiCheckbox.checked === true;
      const rootThreadUrl = canonicalSimpCityThreadUrl(requestedSourceUrl);
      const listingRootUrl = canonicalSimpCityListingUrl(requestedSourceUrl);
      diagnostic('Source URL classified', `thread=${rootThreadUrl || 'none'}; listing=${listingRootUrl || 'none'}`);
      if (!rootThreadUrl && !listingRootUrl) throw new Error('Open a SimpCity thread, tag, or search page');
      // A one-time browser-cookie handoff lets the PC run this exact userscript
      // in a hidden, muted browser. Firefox can be minimized or closed after
      // this succeeds. Android deliberately stops and exposes a diagnostic log
      // if PC startup fails; only the injected PC worker runs the scraper.
      if (!globalThis.PONG_PC_BACKGROUND_CONTEXT) {
        const cookies = await readSimpCitySessionCookies();
        const hasLoginCookie = hasSimpCityLoginCookie(cookies);
        diagnostic('Android cookie inspection complete', `count=${cookies.length}; loginCookie=${hasLoginCookie}; names=${cookies.map(cookie => cookie?.name || '?').join(',') || 'none'}; values omitted`);
        try {
          status.textContent = `Pong ${channel}: starting PC scrape…`;
          let background;
          try {
            // Prefer the PC's already-authenticated encrypted session. Android
            // Tampermonkey often exposes only a partial cookie set, and must
            // not overwrite a healthy PC session on every scrape.
            diagnostic('Starting PC worker with stored session', `channel=${channel}`);
            background = await sendToPong('/simpcity/background/start', {
              url: location.href,
              channel,
              resumeFromSaved: resumeCheckbox.checked === true,
              multi: multiEnabled
            }, 60000);
          } catch (firstError) {
            diagnostic('Stored-session PC start failed', firstError?.message || String(firstError));
            // A transport failure does not establish that authentication failed.
            // Never mutate the saved session in response to a lost response.
            if (!firstError?.serverResponse) throw firstError;
            if (!/session|login|sign-in|access check/i.test(firstError?.message || '')) throw firstError;
            if (!hasLoginCookie) {
              throw new Error('Android did not expose a complete login session. Stored PC session was preserved; open Pong and reconnect the PC session, then retry');
            }
            if (!cookies.length) throw firstError;
            status.textContent = `Pong ${channel}: refreshing PC session…`;
            diagnostic('Sending Android cookies to PC', `count=${cookies.length}; values omitted`);
            await sendToPong('/simpcity/session/handoff', {
              cookies,
              userAgent: navigator.userAgent
            }, 20000);
            diagnostic('Cookie handoff accepted; retrying PC worker', `channel=${channel}`);
            background = await sendToPong('/simpcity/background/start', {
              url: location.href,
              channel,
              resumeFromSaved: resumeCheckbox.checked === true,
              multi: multiEnabled
            }, 60000);
          }
          if (background?.loginRequired || background?.state === 'waiting_for_login') {
            status.textContent = `Pong ${channel}: PC sign-in required · reconnect in Pong`;
            diagnostic('PC session needs sign-in', `channel=${channel}; worker not started`);
            return;
          }
          if (!background?.sourceCaptureRequired) {
            status.textContent = background?.profileResume
              ? `Pong ${channel}: resuming after last passed profile`
              : `Pong ${channel}: PC running in background · ${background.id}`;
            diagnostic(
              'PC worker started successfully',
              `channel=${channel}; id=${background.id}; target=${background.targetUrl || location.href}; state=${background.state || 'running'}; profileResume=${background?.profileResume === true}; remembered=${Number(background?.passedProfiles || 0)}`
            );
            void monitorPcWorker(channel, background.id, runToken);
            return;
          }
          status.textContent = `Pong ${channel}: transferring authenticated pages to PC…`;
          diagnostic('PC requested authenticated source capture', `channel=${channel}; id=${background.id}; Firefox fetches pages; PC performs downstream processing`);
        } catch (error) {
          const message = error?.message || String(error);
          status.textContent = /login|access check|403|forbidden/i.test(message)
            ? `Pong ${channel}: SimpCity PC login failed · tap Copy Log`
            : `Pong ${channel}: PC handoff failed · tap Copy Log`;
          diagnostic('Authenticated source capture could not start', `channel=${channel}; error=${message}`);
          return;
        }
      }
      let traversalError = null;
      let listingHtml = '';
      let initialThreads = [];
      if (listingRootUrl) {
        listingHtml = document.documentElement.outerHTML;
        initialThreads = listingThreadUrls(listingHtml, location.href, artistLookupQuery);
        if (!initialThreads.length) {
          // A genuine zero-result artist search is a completed empty lookup,
          // not a scraper failure. Publish the empty generation so channel 3
          // may advance while real errors remain retryable.
          const emptyScrapeId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
          await sendToPong('/simpcity/recall/begin', {
            id: emptyScrapeId,
            threadUrl: listingRootUrl,
            channel
          }, 12000);
          await sendToPong('/simpcity/recall', {
            id: emptyScrapeId,
            channel,
            schema: 'pong-simpcity-ai-v1',
            threadUrl: listingRootUrl,
            names: [],
            albums: [],
            aiExtracted: true
          }, 15000);
          if (isCurrentRun()) {
            status.textContent = `Pong ${channel}: 0 immediate creators · 1 source pages · remaining AI streams to Recall`;
          }
          return;
        }
      }
      const first = new URL(rootThreadUrl || initialThreads[0]);
      const scrapeId = crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const recallSourceUrl = listingRootUrl || rootThreadUrl || first.href;
      await sendToPong('/simpcity/recall/begin', { id: scrapeId, threadUrl: recallSourceUrl, channel }, 12000);
      const names = new Map();
      const albums = new Map();
      let serverAlbumCount = 0;
      const aiSlots = Array.from({ length: AI_CONCURRENCY }, () => Promise.resolve());
      const aiTasks = [];
      const creatorEntryTasks = new Map();
      const linkedThreadQueue = [];
      const seenLinkedThreads = new Set();
      const linkedThreadTasks = [];
      let linkedThreadChain = Promise.resolve();
      const seenThreads = new Set(listingRootUrl ? [] : [first.href]);
      let slotIndex = 0, pagesFetched = 0, totalPages = 0, postsSent = 0, listingPagesFetched = 0;
      const saveResumeCursor = async cursorUrl => {
        if (!listingRootUrl || !cursorUrl) return;
        try {
          await sendToPong('/simpcity/resume/progress', {
            sourceUrl: listingRootUrl,
            cursorUrl
          }, 12000);
        } catch (error) {
          diagnostic('Resume cursor save failed', error?.message || String(error));
        }
      };
      const update = () => {
        if (isCurrentRun()) status.textContent = `Pong ${channel}: ${pagesFetched}/${Math.max(totalPages, pagesFetched)} pages · ${postsSent} posts · ${names.size} creators · ${Math.max(albums.size, serverAlbumCount)} albums · ${seenThreads.size} threads`;
      };
      const normalizeLinkedThread = rawUrl => {
        try {
          const canonical = canonicalSimpCityThreadUrl(rawUrl);
          if (!canonical) return '';
          const url = new URL(canonical);
          const slug = decodeURIComponent(url.pathname.split('/').filter(Boolean)[1] || '');
          if (/\b(?:rules?|guidelines?|who-is-this|request|posting-etiquette|community-rules|help)\b/i.test(slug)) return '';
          return url.toString();
        } catch (_) { return ''; }
      };
      const queuePosts = (
        posts,
        depth = 0,
        batchSize = AI_BATCH_SIZE,
        orderedPair = false,
        allowExisting = false,
        lane = 'shared',
        prerequisite = null
      ) => {
        const queuedTasks = [];
        if (depth < MAX_LINKED_THREAD_DEPTH && seenLinkedThreads.size < MAX_LINKED_THREADS) {
          for (const post of posts) {
            for (const link of post?.links || []) {
              if (!link?.simpcityThread) continue;
              const threadUrl = normalizeLinkedThread(link.url);
              if (!threadUrl || seenThreads.has(threadUrl) || seenLinkedThreads.size >= MAX_LINKED_THREADS) continue;
              seenThreads.add(threadUrl);
              seenLinkedThreads.add(threadUrl);
              const linked = { url: threadUrl, depth: depth + 1 };
              linkedThreadQueue.push(linked);
              const task = linkedThreadChain = linkedThreadChain.then(async () => {
                try {
                  await scanThread({ ...linked, atomic: true });
                } catch (error) {
                  diagnostic('Linked creator thread skipped', `url=${linked.url}; ${error?.message || error}`);
                } finally {
                  const index = linkedThreadQueue.indexOf(linked);
                  if (index >= 0) linkedThreadQueue.splice(index, 1);
                }
              });
              linkedThreadTasks.push(task);
            }
          }
        }
        const safeBatchSize = Math.max(1, Number(batchSize || AI_BATCH_SIZE));
        for (let offset = 0; offset < posts.length; offset += safeBatchSize) {
          const batch = posts.slice(offset, offset + safeBatchSize);
          // Reserve one extraction lane for creator entry pages. A creator with
          // dozens of deep pages can fill the background lane without delaying
          // page 1 of every creator discovered behind it. Total extraction
          // concurrency remains AI_CONCURRENCY.
          let slot;
          if (AI_CONCURRENCY <= 1 || lane === 'creator-entry') slot = 0;
          else if (lane === 'creator-background') slot = 1 + (slotIndex++ % (AI_CONCURRENCY - 1));
          else slot = slotIndex++ % AI_CONCURRENCY;
          const task = aiSlots[slot].then(async () => {
            if (prerequisite) await prerequisite;
            const result = await sendToPong('/simpcity/extract-creators', {
              id: scrapeId, channel, posts: batch, orderedPair, allowExisting
            });
            postsSent += batch.length;
            for (const creator of result.creators || []) {
              for (const raw of [creator.primaryName, ...(creator.aliases || []), ...(creator.usernames || [])]) {
                const value = String(raw || '').trim();
                const key = value.toLowerCase().replace(/[^a-z0-9]+/g, '');
                if (key.length >= 2 && value.length <= 100 && !names.has(key)) names.set(key, value);
              }
            }
            for (const album of result.albums || []) if (album?.url) albums.set(album.url, album);
            serverAlbumCount = Math.max(serverAlbumCount, Number(result?.totals?.albums || 0));
            update();
          });
          aiSlots[slot] = task.catch(error => {
            traversalError ||= error;
          });
          aiTasks.push(task);
          queuedTasks.push(task);
        }
        const submitted = Promise.all(queuedTasks);
        // Some publishers stream in the background. Record failures even when
        // their caller does not await this group; dependent callers still reject.
        submitted.catch(error => { traversalError ||= error; });
        return submitted;
      };
      const pageCountFromHtml = html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const pages = [...doc.querySelectorAll('a[href*="/page-"]')]
          .map(anchor => Number(anchor.getAttribute('href')?.match(/page-(\d+)/i)?.[1] || 1));
        return Math.max(1, ...pages);
      };
      const shuffledPages = count => {
        const pages = Array.from({ length: count }, (_, index) => index + 1);
        for (let i = pages.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [pages[i], pages[j]] = [pages[j], pages[i]];
        }
        return pages;
      };
      const readArtistPage = async (threadUrl, page, firstHtml) => {
        if (page === 1) return { page, url: threadUrl, html: firstHtml };
        const url = new URL(threadUrl);
        url.pathname = url.pathname.replace(/\/?$/, '/page-' + page);
        return { page, url: url.href, html: await fetchSimpCityPage(url.href, page) };
      };
      const scanThread = async ({ url: threadUrl, depth, maxPages = 0, atomic = false, deferSubmit = false, streamFirstPage = false, followLinkedThreads = true, onEntryComplete = null }, currentHtml = '') => {
        if (!isCurrentRun()) throw Object.assign(new Error('This scrape was superseded'), { status: 409 });
        const firstHtml = currentHtml || await fetchSimpCityPage(threadUrl, 1);
        const discoveredPages = pageCountFromHtml(firstHtml);
        const depthLimitedPages = depth ? Math.min(discoveredPages, MAX_LINKED_THREAD_PAGES) : discoveredPages;
        const threadPages = maxPages > 0 ? Math.min(depthLimitedPages, maxPages) : depthLimitedPages;
        const order = shuffledPages(threadPages);
        totalPages += threadPages;
        const entry = await readArtistPage(threadUrl, order[0], firstHtml);
        const collectedPosts = [];
        const firstPosts = extractPostPayloads(entry.html, entry.page, entry.url);
        const submitPosts = posts => atomic ? collectedPosts.push(...posts) : queuePosts(posts, depth);
        submitPosts(firstPosts);
        if (atomic && streamFirstPage && firstPosts.length) {
          // Publish from the first shuffled page. Later pages enrich the same
          // creator bundle instead of blocking time-to-first-artist.
          const probePosts = [{
            postId: `thread-title-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            page: 1, text: '',
            links: [{ text: '', url: threadUrl, simpcityThread: true }],
            attachments: []
          }, ...firstPosts];
          const entryTask = queuePosts(
            probePosts,
            followLinkedThreads ? depth : MAX_LINKED_THREAD_DEPTH,
            probePosts.length,
            true,
            true,
            'creator-entry'
          );
          creatorEntryTasks.set(threadUrl, entryTask);
          if (typeof onEntryComplete === 'function') onEntryComplete(entryTask);
        } else if (typeof onEntryComplete === 'function') {
          onEntryComplete(Promise.resolve());
        }
        pagesFetched++;
        update();
        for (let start = 1; start < order.length; start += PAGE_CONCURRENCY) {
          const pages = order.slice(start, start + PAGE_CONCURRENCY);
          const results = await Promise.allSettled(pages.map(page => readArtistPage(threadUrl, page, firstHtml)));
          const fetched = results.filter(result => result.status === 'fulfilled').map(result => result.value);
          const failed = results.find(result => result.status === 'rejected');
          for (const item of fetched) {
            const pagePosts = extractPostPayloads(item.html, item.page, item.url);
            submitPosts(pagePosts);
            if (atomic && streamFirstPage && pagePosts.length) {
              const enrichPosts = [{
                postId: `thread-title-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                page: 1, text: '',
                links: [{ text: '', url: threadUrl, simpcityThread: true }],
                attachments: []
              }, ...pagePosts];
              queuePosts(
                enrichPosts,
                followLinkedThreads ? depth : MAX_LINKED_THREAD_DEPTH,
                enrichPosts.length,
                true,
                true,
                'creator-background',
                creatorEntryTasks.get(threadUrl) || null
              );
            }
            pagesFetched++;
          }
          if (failed) throw failed.reason;
          update();
        }
        if (atomic && collectedPosts.length) {
          collectedPosts.unshift({
            postId: `thread-title-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            page: 1,
            text: '',
            links: [{ text: '', url: threadUrl, simpcityThread: true }],
            attachments: []
          });
          // One request marks the complete creator thread. The PC can resolve
          // every host concurrently without releasing a partial pair.
          if (deferSubmit) return collectedPosts;
          queuePosts(
            collectedPosts,
            depth,
            collectedPosts.length,
            true,
            streamFirstPage,
            'creator-background',
            creatorEntryTasks.get(threadUrl) || null
          );
        }
        return collectedPosts;
      };
      const normalizeMultiLinkedThread = rawUrl => canonicalSimpCityThreadUrl(rawUrl);
      const multiLinkedThreads = (posts, currentThreadUrl) => {
        const current = canonicalSimpCityThreadUrl(currentThreadUrl);
        const discovered = [];
        const seen = new Set();
        for (const post of posts) {
          for (const link of post?.links || []) {
            const threadUrl = normalizeMultiLinkedThread(link?.url);
            if (!threadUrl || threadUrl === current || seen.has(threadUrl)) continue;
            seen.add(threadUrl);
            discovered.push(threadUrl);
          }
        }
        return discovered;
      };
      const submitMultiThreadPosts = async (posts, threadUrl, includeCurrentThread, targetThreadUrl = '') => {
        const target = canonicalSimpCityThreadUrl(targetThreadUrl);
        const relevantPosts = posts.filter(post => {
          const linked = multiLinkedThreads([post], threadUrl);
          if (includeCurrentThread) return linked.length === 0;
          return target && linked.includes(target);
        });
        let lastResult = { creators: [], albums: [] };
        // Target only the associations that can belong to this paperclip. Small
        // sequential chunks keep large threads below request-body limits while
        // retaining reaction-sorted post order.
        for (let offset = 0; offset < relevantPosts.length; offset += 100) {
          const batch = relevantPosts.slice(offset, offset + 100);
          const result = await sendToPong('/simpcity/extract-creators', {
            id: scrapeId,
            channel,
            posts: batch,
            orderedPair: true,
            allowExisting: true,
            multiThread: true,
            threadUrl,
            includeCurrentThread,
            targetThreadUrl
          }, 15 * 60 * 1000);
          lastResult = result;
          postsSent += batch.length;
          for (const creator of result.creators || []) {
            for (const raw of [creator.primaryName, ...(creator.aliases || []), ...(creator.usernames || [])]) {
              const value = String(raw || '').trim();
              const key = value.toLowerCase().replace(/[^a-z0-9]+/g, '');
              if (key.length >= 2 && value.length <= 100 && !names.has(key)) names.set(key, value);
            }
          }
          for (const album of result.albums || []) if (album?.url) albums.set(album.url, album);
          serverAlbumCount = Math.max(serverAlbumCount, Number(result?.totals?.albums || 0));
          update();
        }
        return lastResult;
      };
      const scanMultiThread = async ({ url: threadUrl, depth }, currentHtml = '') => {
        if (!isCurrentRun()) throw Object.assign(new Error('This scrape was superseded'), { status: 409 });
        const firstHtml = currentHtml || await fetchSimpCityPage(threadUrl, 1);
        const discoveredPages = pageCountFromHtml(firstHtml);
        const threadPages = depth ? Math.min(discoveredPages, MAX_LINKED_THREAD_PAGES) : discoveredPages;
        const order = shuffledPages(threadPages);
        totalPages += threadPages;
        const entry = await readArtistPage(threadUrl, order[0], firstHtml);
        const posts = extractPostPayloads(entry.html, entry.page, entry.url);
        let processingChain = Promise.resolve();
        const processPage = async pagePosts => {
          // A linked thread's unattributed media belongs to that thread itself.
          // Parent-post media is submitted separately against its nearest link.
          if (depth > 0) await submitMultiThreadPosts(pagePosts, threadUrl, true, threadUrl);
          for (const linkedThreadUrl of multiLinkedThreads(pagePosts, threadUrl)) {
            const alreadySeen = seenThreads.has(linkedThreadUrl);
            if (!alreadySeen) {
              if (seenLinkedThreads.size >= MAX_LINKED_THREADS) continue;
              seenThreads.add(linkedThreadUrl);
              seenLinkedThreads.add(linkedThreadUrl);
            }
            try {
              // Even an already-scanned thread can gain media from a new parent
              // post. Only recursive fetching is globally deduplicated.
              await submitMultiThreadPosts(pagePosts, threadUrl, false, linkedThreadUrl);
              if (!alreadySeen && depth < MAX_LINKED_THREAD_DEPTH) {
                await scanMultiThread({ url: linkedThreadUrl, depth: depth + 1 });
              }
            } catch (error) {
              if (error?.status === 409 || !isCurrentRun()) throw error;
              diagnostic('Multi linked thread skipped', `url=${linkedThreadUrl}; ${error?.message || error}`);
            }
          }
        };
        const queuePage = pagePosts => {
          // Keep association and reaction order sequential while the independent
          // page-fetch loop below continues using the same shared source limiter.
          processingChain = processingChain.then(() => processPage(pagePosts));
        };
        queuePage(posts);
        pagesFetched++;
        update();
        for (let start = 1; start < order.length; start += PAGE_CONCURRENCY) {
          const pages = order.slice(start, start + PAGE_CONCURRENCY);
          const results = await Promise.allSettled(pages.map(page => readArtistPage(threadUrl, page, firstHtml)));
          const fetched = results.filter(result => result.status === 'fulfilled').map(result => result.value);
          const failed = results.find(result => result.status === 'rejected');
          for (const item of fetched) {
            const pagePosts = extractPostPayloads(item.html, item.page, item.url);
            posts.push(...pagePosts);
            queuePage(pagePosts);
          }
          if (failed) {
            await processingChain;
            throw failed.reason;
          }
          pagesFetched += fetched.length;
          update();
        }
        await processingChain;
        return posts;
      };
      const currentPage = Number(location.pathname.match(/\/page-(\d+)/i)?.[1] || 1);
      const rootIsSinglePageThread = /\/threads\/who-is-this-identify-unknown-models-in-here\./i.test(first.pathname);
      if (listingRootUrl) {
        listingPagesFetched = 1;
        const pageTotal = listingPageCount(listingHtml);
        const listingIsForum = /^\/forums\//i.test(new URL(listingRootUrl).pathname);
        const listingIsSearch = /^\/search\//i.test(new URL(listingRootUrl).pathname);
        const listingContentThreads = [];
        const completedCreatorIndexes = new Set();
        const creatorWaiters = [];
        let artistBlock = null;
        let creatorCursor = 0;
        let nextCreatorCheckpoint = 0;
        let resumeCheckpointChain = Promise.resolve();
        const listingNeedsCreatorScan = listingIsForum || listingIsSearch;
        const listingIsArtistLookup = listingIsSearch && Boolean(artistLookupQuery);
        let listingDiscoveryComplete = !listingNeedsCreatorScan;

        const wakeCreatorWorkers = () => {
          while (creatorWaiters.length) creatorWaiters.shift()();
        };
        const waitForCreatorWork = () => new Promise(resolve => creatorWaiters.push(resolve));
        const checkpointListingCursor = (cursorUrl, requiredCreatorCount) => {
          resumeCheckpointChain = resumeCheckpointChain.then(async () => {
            while (
              listingNeedsCreatorScan &&
              isCurrentRun() &&
              !artistBlock && nextCreatorCheckpoint < requiredCreatorCount
            ) await delay(250);
            if (isCurrentRun() && !artistBlock) await saveResumeCursor(cursorUrl);
          });
          return resumeCheckpointChain;
        };
        let resumedProfilesSkipped = 0;
        const completeCreatorScan = (index, posts = [], threadUrl = '') => {
          if (completedCreatorIndexes.has(index)) return;
          completedCreatorIndexes.add(index);
          if (index < resumeSkipProfiles) {
            resumedProfilesSkipped++;
            if (resumedProfilesSkipped === resumeSkipProfiles) {
              diagnostic('Resume cursor reached', `continued after ${resumeSkipProfiles} Pong profiles`);
            }
          } else if (posts.length) {
            // Publish a completed profile immediately. Resume persistence still
            // advances only across the contiguous completed prefix below, so a
            // slow earlier thread cannot block delivery without making the
            // saved listing cursor skip unfinished work.
            queuePosts(
              posts,
              MAX_LINKED_THREAD_DEPTH,
              posts.length,
              true,
              false,
              'creator-background',
              creatorEntryTasks.get(threadUrl) || null
            );
          }
          while (completedCreatorIndexes.has(nextCreatorCheckpoint)) {
            nextCreatorCheckpoint++;
          }
        };
        const queueListingThreads = threadUrls => {
          const posts = [];
          for (const threadUrl of threadUrls) {
            if (seenThreads.has(threadUrl)) continue;
            seenThreads.add(threadUrl);
            listingContentThreads.push(threadUrl);
            posts.push({
              postId: `search-thread-${seenThreads.size}`,
              page: 1,
              text: '',
              links: [{ text: '', url: threadUrl, simpcityThread: true }],
              attachments: []
            });
          }
          if (listingNeedsCreatorScan && posts.length) wakeCreatorWorkers();
          if (posts.length && !listingNeedsCreatorScan) queuePosts(posts, MAX_LINKED_THREAD_DEPTH);
        };
        queueListingThreads(initialThreads);
        void checkpointListingCursor(location.href, listingContentThreads.length);
        const creatorWorkers = listingNeedsCreatorScan
          ? Array.from({ length: FORUM_CREATOR_CONCURRENCY }, async () => {
            while (isCurrentRun() && !artistBlock) {
              if (creatorCursor >= listingContentThreads.length) {
                if (listingDiscoveryComplete) return;
                await waitForCreatorWork();
                continue;
              }
              const index = creatorCursor++;
              const threadUrl = listingContentThreads[index];
              // Resume is an ordered cursor, not a replay filter. Profiles the
              // user already passed in Pong do not need their threads fetched,
              // parsed, classified, or resolved again.
              if (index < resumeSkipProfiles) {
                completeCreatorScan(index);
                continue;
              }
              if (isCurrentRun()) {
                status.textContent = `Pong ${channel}: creator ${index + 1}/${Math.max(index + 1, listingContentThreads.length)} · scanning artist pages`;
              }
              try {
                const completedPosts = await scanThread({
                  url: threadUrl,
                  depth: 0,
                  // Visit every page of each matched artist.
                  maxPages: 0,
                  atomic: true,
                  deferSubmit: true,
                  streamFirstPage: true,
                  followLinkedThreads: !listingIsArtistLookup,
                  onEntryComplete: null
                });
                completeCreatorScan(index, completedPosts, threadUrl);
              } catch (error) {
                if (error?.siteBlocked || /failed after retries/i.test(error?.message || String(error))) {
                  artistBlock = error;
                  traversalError = error;
                  wakeCreatorWorkers();
                  return;
                }
                diagnostic('Creator thread failed', `index=${index + 1}; url=${threadUrl}; ${error?.message || error}`);
                completeCreatorScan(index);
              }
            }
          })
          : [];
        try {
        if (listingIsArtistLookup) {
          // The authenticated XenForo submission already returned the exact
          // artist result page. Searching its historical pagination repeats
          // stale result sets and can turn one handle into dozens of listing
          // requests before the next pasted artist starts. Artist Lookup uses
          // only this current result page. Every exact title match is queued,
          // and every matched thread retains its complete pagination.
        } else if (listingIsSearch) {
          const seenListingPages = new Set([listingPageIdentity(location.href)]);
          const pendingListingPages = listingContinuationUrls(listingHtml, location.href, listingRootUrl)
            .filter(pageUrl => !seenListingPages.has(listingPageIdentity(pageUrl)));
          while (pendingListingPages.length && isCurrentRun() && !artistBlock) {
            await waitForDiscoveryCapacity(channel);
            const batchUrls = pendingListingPages.splice(0, PAGE_CONCURRENCY);
            batchUrls.forEach(pageUrl => seenListingPages.add(listingPageIdentity(pageUrl)));
            const pages = await Promise.all(batchUrls.map(async pageUrl => {
              try {
                const fetched = await fetchSimpCityListingPage(pageUrl, listingPageNumber(pageUrl));
                return { url: fetched.url || pageUrl, html: fetched.html };
              } catch (error) { return { url: pageUrl, error }; }
            }));
            const failedPage = pages.find(page => page.error);
            listingPagesFetched += pages.filter(page => !page.error).length;
            for (const page of pages.filter(page => !page.error)) {
              queueListingThreads(listingThreadUrls(page.html, page.url));
              for (const continuation of listingContinuationUrls(page.html, page.url, listingRootUrl)) {
                const identity = listingPageIdentity(continuation);
                if (!identity || seenListingPages.has(identity) || pendingListingPages.some(item => listingPageIdentity(item) === identity)) continue;
                pendingListingPages.push(continuation);
              }
            }
            if (failedPage) {
              await checkpointListingCursor(failedPage.url, listingContentThreads.length);
              throw failedPage.error;
            }
            if (pages.length) void checkpointListingCursor(
              pages[pages.length - 1].url,
              listingContentThreads.length
            );
            pendingListingPages.sort((left, right) => listingPageNumber(left) - listingPageNumber(right));
            if (isCurrentRun()) {
              status.textContent = `Pong ${channel}: ${listingPagesFetched} search pages · ${seenThreads.size} threads · following older posts`;
            }
          }
        } else {
          const resumeListingPage = listingPageNumber(location.href);
          for (let start = Math.max(2, resumeListingPage + 1); start <= pageTotal && !artistBlock; start += PAGE_CONCURRENCY) {
            await waitForDiscoveryCapacity(channel);
            const pageNumbers = Array.from({ length: PAGE_CONCURRENCY }, (_, index) => start + index)
              .filter(page => page <= pageTotal);
            const pages = await Promise.all(pageNumbers.map(async page => {
              const url = listingPageUrl(listingRootUrl, page);
              try {
                const fetched = await fetchSimpCityListingPage(url, page);
                return { url: fetched.url || url, html: fetched.html };
              } catch (error) { return { url, error }; }
            }));
            const failedPage = pages.find(page => page.error);
            listingPagesFetched += pages.filter(page => !page.error).length;
            pages.filter(page => !page.error).forEach(page => queueListingThreads(listingThreadUrls(page.html, page.url)));
            if (failedPage) {
              await checkpointListingCursor(failedPage.url, listingContentThreads.length);
              throw failedPage.error;
            }
            if (pages.length) void checkpointListingCursor(
              pages[pages.length - 1].url,
              listingContentThreads.length
            );
            if (isCurrentRun()) {
              status.textContent = `Pong ${channel}: ${Math.min(start + pageNumbers.length - 1, pageTotal)}/${pageTotal} search pages · ${seenThreads.size} threads`;
            }
          }
        }
        } catch (error) {
          traversalError = error;
          diagnostic('Listing traversal paused', error?.message || String(error));
        } finally {
        if (listingNeedsCreatorScan) {
          listingDiscoveryComplete = true;
          wakeCreatorWorkers();
          await Promise.all(creatorWorkers);
          await resumeCheckpointChain;
        }
        }
      } else if (multiEnabled) {
        // Multi is a thread-collection crawl, not a creator-name expansion.
        // Each discovered thread gets its own ordered paperclip, including
        // rules and megathreads that ordinary creator traversal excludes.
        // Fetch the canonical listing to discover the page count.
        await scanMultiThread({ url: first.href, depth: 0 });
      } else if (rootIsSinglePageThread) {
        totalPages = 1;
        queuePosts(extractPostPayloads(document.documentElement.outerHTML, currentPage, location.href), 0);
        pagesFetched = 1;
        update();
      } else {
        // A direct profile-thread Recall is one creator by default. Bind every
        // page to the thread title deterministically so media discovery never
        // depends on the optional AI extractor.
        await scanThread({
          url: first.href,
          depth: 0,
          atomic: true,
          streamFirstPage: true,
          followLinkedThreads: false
        }, currentPage === 1 && !new URL(location.href).searchParams.has('order') ? document.documentElement.outerHTML : '');
      }
      await Promise.allSettled(linkedThreadTasks);
      await Promise.allSettled(aiTasks);
      await sendToPong('/simpcity/recall', {
        id: scrapeId, channel, schema: 'pong-simpcity-ai-v1', threadUrl: first.href,
        names: [...names.values()].slice(0, 1000), albums: [...albums.values()], aiExtracted: true
      }, 15000);
      if (isCurrentRun() && traversalError) {
        status.textContent = `Pong ${channel} failed: ${traversalError.message || traversalError} · discovered results saved; resume remaining pages`;
      } else if (isCurrentRun()) status.textContent = `Pong ${channel}: ${names.size} immediate creators · ${listingPagesFetched || pagesFetched} source pages · remaining AI streams to Recall`;
    } catch (error) {
      if (isCurrentRun()) status.textContent = `Pong ${channel} failed: ${error?.message || error}`;
    }
  };
  // The PC worker supports channel 3 even though the visible panel only shows
  // Recall 1 and Recall 2. Expose a fire-and-forget entry point so the hidden
  // browser does not depend on a nonexistent channel-3 button.
  globalThis.PONG_RUN_SIMPCITY_SCRAPE = channel => {
    void runScrape(Number(channel || 1));
    return true;
  };
  buttons.forEach(button => {
    button.onclick = () => {
      const requestedChannel = Number(button.dataset.scrape);
      void runScrape([1, 2, 3].includes(requestedChannel) ? requestedChannel : 1);
    };
  });

  // Artist Lookup is now submitted and scraped by Pong's isolated PC browser.
  // Remove legacy controller state and never navigate, open, or iframe a user's
  // normal SimpCity tab for background artist searches.
  if (!globalThis.PONG_PC_BACKGROUND_CONTEXT) {
    for (const key of ['pong-artist-lookup-current-v1', 'pong-artist-lookup-controller-v1']) {
      if (typeof GM_deleteValue === 'function') void GM_deleteValue(key);
    }
    sessionStorage.removeItem('pong-artist-lookup-controller-token');
    sessionStorage.removeItem('pong-artist-lookup-tab-id');
    if (window.name === 'pong-artist-lookup-controller-v2') window.name = '';
  }
})();
