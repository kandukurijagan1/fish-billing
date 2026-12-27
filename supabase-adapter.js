/**
 * Supabase Client & Synchronization Adapter
 * Enables direct PostgreSQL / Supabase synchronization for Invoices, Products, Customers, and Settings.
 */

(function () {
  const SUPABASE_CONFIG = {
    url: (typeof process !== "undefined" && process.env && process.env.SUPABASE_URL) ||
         (typeof window !== "undefined" && window.SUPABASE_URL) || 
         (typeof localStorage !== "undefined" && localStorage.getItem("aaryan_supabase_url")) || 
         "https://ynlkftlvksptaxtpmhkg.supabase.co",
    anonKey: (typeof process !== "undefined" && process.env && process.env.SUPABASE_ANON_KEY) ||
             (typeof window !== "undefined" && window.SUPABASE_ANON_KEY) || 
             (typeof localStorage !== "undefined" && localStorage.getItem("aaryan_supabase_anon_key")) || 
             "sb_publishable_4NnvQnptdby5M2ybxx13bw_-467TZ6A"
  };

  let client = null;
  let realtimeChannel = null;
  let realtimeStatus = "idle";
  let realtimeReconnectTimer = null;
  let realtimeReconnectAttempts = 0;
  let realtimeHasSubscribed = false;
  let realtimeInitPromise = null;
  const REALTIME_TOPIC = "aaryan_aqua_live_sync";
  const MAX_BROADCAST_BYTES = 100000;
  const CLIENT_ID = "dev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
  let writeSeq = 0;
  const writeQueues = new Map();
  const realtimeListeners = new Set();
  const inFlightReads = new Map();
  let partiesListCache = null;
  let partiesListCacheAt = 0;
  let authCheckCache = null;
  let authCheckCacheAt = 0;
  const PARTIES_CACHE_TTL_MS = 10000;
  const AUTH_CACHE_TTL_MS = 60000;
  let requestTokens = 60;
  let lastTokenRefill = Date.now();

  function makeWriteMeta() {
    writeSeq += 1;
    return {
      clientId: CLIENT_ID,
      seq: writeSeq,
      writeId: `${CLIENT_ID}:${writeSeq}:${Date.now().toString(36)}`,
      updatedAt: new Date().toISOString()
    };
  }

  // Per-record serialized write queue with coalescing so rapid clicks (e.g. 20 -> 21 -> 22 -> 23)
  // always persist strictly in order and never let a stale HTTP request overwrite newer state.
  function enqueueWrite(key, worker) {
    let state = writeQueues.get(key);
    if (!state) {
      state = { running: false, pending: null };
      writeQueues.set(key, state);
    }
    return new Promise((resolve) => {
      if (state.pending) {
        state.pending.resolvers.push(resolve);
        state.pending.worker = worker;
      } else {
        state.pending = { worker, resolvers: [resolve] };
      }
      if (!state.running) {
        const drain = async () => {
          state.running = true;
          while (state.pending) {
            const job = state.pending;
            state.pending = null;
            let result;
            try {
              result = await job.worker();
            } catch (err) {
              result = { ok: false, error: err };
            }
            for (const r of job.resolvers) {
              try { r(result); } catch (_) {}
            }
          }
          state.running = false;
          if (!state.pending) writeQueues.delete(key);
        };
        drain();
      }
    });
  }

  function invalidatePartiesCache() {
    partiesListCache = null;
    partiesListCacheAt = 0;
  }

  function invalidateAuthCache() {
    authCheckCache = null;
    authCheckCacheAt = 0;
  }

  function dedupeRead(key, fn) {
    if (inFlightReads.has(key)) return inFlightReads.get(key);
    const p = Promise.resolve().then(fn).finally(() => {
      inFlightReads.delete(key);
    });
    inFlightReads.set(key, p);
    return p;
  }

  async function runBatchesInParallel(items, batchSize, concurrency, worker) {
    const chunks = [];
    for (let i = 0; i < items.length; i += batchSize) {
      chunks.push(items.slice(i, i + batchSize));
    }
    let idx = 0;
    let firstError = null;
    async function runWorker() {
      while (idx < chunks.length && !firstError) {
        const myIdx = idx++;
        const err = await worker(chunks[myIdx]);
        if (err && !firstError) firstError = err;
      }
    }
    const workers = [];
    const pool = Math.min(concurrency, chunks.length);
    for (let w = 0; w < pool; w++) workers.push(runWorker());
    await Promise.all(workers);
    return firstError;
  }

  // Security: Token-bucket rate limiter to prevent DDoS / runaway request storms
  function checkRateLimit() {
    const now = Date.now();
    const elapsed = (now - lastTokenRefill) / 1000;
    requestTokens = Math.min(60, requestTokens + elapsed * 25);
    lastTokenRefill = now;
    if (requestTokens < 1) {
      console.warn("[Supabase Security] Request rate throttled to protect database bandwidth.");
      return false;
    }
    requestTokens -= 1;
    return true;
  }

  // Security: Quote PostgREST filter values to prevent .or() filter injection
  function quotePgVal(val) {
    return `"${String(val).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }

  // Security: Prototype pollution & injection defense
  function sanitizePayload(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(sanitizePayload);
    const safe = {};
    const forbidden = ['__proto__', 'constructor', 'prototype'];
    for (const k of Object.keys(obj)) {
      if (forbidden.includes(k)) continue;
      const val = obj[k];
      if (typeof val === 'number') {
        safe[k] = (isNaN(val) || !isFinite(val)) ? 0 : val;
      } else if (typeof val === 'string') {
        safe[k] = val.trim();
      } else if (typeof val === 'object' && val !== null) {
        safe[k] = sanitizePayload(val);
      } else {
        safe[k] = val;
      }
    }
    return safe;
  }

  function isDemoActive() {
    if (typeof window === 'undefined') return false;
    if (window._isRestoringData === true) return false;
    if (typeof localStorage !== 'undefined' && (localStorage.getItem("is_imported_data") === "true" || localStorage.getItem("has_real_data") === "true")) return false;
    if (typeof window.isDemoMode === 'function') return window.isDemoMode();
    if (typeof window.isViewOnlyUser === 'function' && window.isViewOnlyUser()) return true;
    if (typeof sessionStorage !== 'undefined' && (sessionStorage.getItem("is_demo_mode") === "true" || sessionStorage.getItem("current_user_role") === "viewer")) return true;
    return false;
  }

  function getDemoSnapshot() {
    if (typeof window !== 'undefined' && window.FIXED_DEMO_SNAPSHOT) return window.FIXED_DEMO_SNAPSHOT;
    if (typeof FIXED_DEMO_SNAPSHOT !== 'undefined') return FIXED_DEMO_SNAPSHOT;
    return null;
  }

  function initClient() {
    if (client) return client;
    const isBrowser = typeof window !== "undefined";
    const clientOptions = {
      auth: {
        persistSession: isBrowser,
        autoRefreshToken: isBrowser,
        detectSessionInUrl: isBrowser
      },
      realtime: { params: { eventsPerSecond: 20 } },
      global: {
        headers: {
          'x-application-name': 'aaryan-aqua-billing',
          'x-client-speed': 'turbo-v5',
          'x-app-signature': 'aaryan_vault_sig_9f8e7d6c5b4a3210'
        }
      }
    };
    if (typeof window !== "undefined") {
      if (typeof window.createClient === "function" && SUPABASE_CONFIG.url && SUPABASE_CONFIG.anonKey) {
        client = window.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey, clientOptions);
      } else if (typeof window.supabase !== "undefined" && typeof window.supabase.createClient === "function" && SUPABASE_CONFIG.url && SUPABASE_CONFIG.anonKey) {
        client = window.supabase.createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey, clientOptions);
      }
    }
    if (!client && typeof require === "function") {
      try {
        const { createClient } = require("@supabase/supabase-js");
        client = createClient(SUPABASE_CONFIG.url, SUPABASE_CONFIG.anonKey, clientOptions);
      } catch (e) {}
    }
    return client;
  }

  const SupabaseDB = {
    isConfigured() {
      return Boolean(SUPABASE_CONFIG.url && SUPABASE_CONFIG.anonKey);
    },

    setCredentials(url, key) {
      SUPABASE_CONFIG.url = String(url || "").trim();
      SUPABASE_CONFIG.anonKey = String(key || "").trim();
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("aaryan_supabase_url", SUPABASE_CONFIG.url);
        localStorage.setItem("aaryan_supabase_anon_key", SUPABASE_CONFIG.anonKey);
      }
      client = null;
      initClient();
    },

    getClient() {
      return initClient();
    },

    getClientId() {
      return CLIENT_ID;
    },

    getRealtimeStatus() {
      return realtimeStatus;
    },

    isRealtimeSubscribed() {
      return realtimeStatus === "SUBSCRIBED" && Boolean(realtimeChannel);
    },

    getPendingWriteCount() {
      let count = 0;
      writeQueues.forEach(s => {
        if (s.running) count += 1;
        if (s.pending) count += 1;
      });
      return count;
    },

    getSyncHealth() {
      return {
        configured: this.isConfigured(),
        realtimeStatus,
        realtimeSubscribed: this.isRealtimeSubscribed(),
        pendingWrites: this.getPendingWriteCount(),
        inFlightReads: inFlightReads.size,
        clientId: CLIENT_ID
      };
    },

    hasPendingWrite(key) {
      return writeQueues.has(key);
    },

    cancelPendingWrites(prefix = "") {
      let cleared = 0;
      writeQueues.forEach((state, key) => {
        if (!prefix || key.startsWith(prefix)) {
          if (state && state.pending) {
            for (const r of state.pending.resolvers) {
              try { r({ ok: false, cancelled: true }); } catch (_) {}
            }
            state.pending = null;
            cleared += 1;
          }
          if (state && !state.running) {
            writeQueues.delete(key);
          }
        }
      });
      return cleared;
    },

    async _verifyZeroRemaining(sb, table, filterFn, activeOnly = false) {
      try {
        let q = sb.from(table).select("id", { count: "exact", head: true });
        if (activeOnly) q = q.eq("is_deleted", false);
        if (typeof filterFn === "function") q = filterFn(q);
        const res = await q;
        if (!res) return { ok: true, remaining: 0 };
        if (res.error) return { ok: false, error: res.error, remaining: -1 };
        const remaining = (typeof res.count === "number")
          ? res.count
          : (Array.isArray(res.data) ? res.data.length : 0);
        if (remaining > 0) {
          return {
            ok: false,
            remaining,
            error: {
              message: `${remaining} row(s) still remain in Supabase "${table}". Check your active Google login session and Supabase DELETE RLS policy.`
            }
          };
        }
        return { ok: true, remaining: 0 };
      } catch (e) {
        return { ok: false, error: e, remaining: -1 };
      }
    },

    // --- SUPABASE AUTH (Option A: Authenticated JWT Sessions + RLS) ---
    async getSession() {
      const sb = initClient();
      if (!sb || !sb.auth) return { ok: false, session: null, user: null };
      const { data, error } = await sb.auth.getSession();
      if (error) return { ok: false, session: null, user: null, error };
      return { ok: true, session: data?.session || null, user: data?.session?.user || null };
    },

    async getCurrentUser() {
      const sb = initClient();
      if (!sb || !sb.auth) return { ok: false, user: null };
      const { data, error } = await sb.auth.getUser();
      if (error) return { ok: false, user: null, error };
      return { ok: true, user: data?.user || null };
    },

    async isGoogleProviderEnabled() {
      if (!SUPABASE_CONFIG.url || !SUPABASE_CONFIG.anonKey || typeof fetch !== "function") return false;
      try {
        const res = await fetch(`${SUPABASE_CONFIG.url.replace(/\/+$/, "")}/auth/v1/settings`, {
          headers: { apikey: SUPABASE_CONFIG.anonKey }
        });
        if (!res.ok) return false;
        const data = await res.json();
        return Boolean(data && data.external && data.external.google);
      } catch (e) {
        return false;
      }
    },

    async checkAuthorizedUser(forceRefresh = false) {
      const sb = initClient();
      if (!sb || !sb.auth) return { ok: false, authorized: false, role: null };
      const { data: sessData } = await sb.auth.getSession();
      const user = sessData?.session?.user;
      if (!user || !user.email || user.is_anonymous) {
        invalidateAuthCache();
        return { ok: true, authorized: false, role: null, email: user?.email || "" };
      }
      const email = String(user.email).trim().toLowerCase();
      if (!forceRefresh && authCheckCache && authCheckCache.email === email && (Date.now() - authCheckCacheAt) < AUTH_CACHE_TTL_MS) {
        return authCheckCache;
      }
      const { data, error } = await sb
        .from("authorized_users")
        .select("email, role, is_active")
        .eq("email", email)
        .maybeSingle();
      if (error || !data || !data.is_active) {
        return { ok: true, authorized: false, role: "viewer", email, error: error || null };
      }
      const isStaff = ["super_admin", "admin", "cashier", "operator"].includes(data.role);
      authCheckCache = { ok: true, authorized: isStaff, role: data.role, email: data.email };
      authCheckCacheAt = Date.now();
      return authCheckCache;
    },

    onAuthStateChange(callback) {
      const sb = initClient();
      if (!sb || !sb.auth || typeof sb.auth.onAuthStateChange !== "function") return null;
      return sb.auth.onAuthStateChange((event, session) => {
        if (event === "TOKEN_REFRESHED" && session?.access_token) {
          if (sb.realtime && typeof sb.realtime.setAuth === "function") {
            Promise.resolve(sb.realtime.setAuth(session.access_token)).catch(() => {});
          }
          if (realtimeListeners.size > 0 && realtimeStatus !== "SUBSCRIBED") {
            this.initRealtimeSubscription();
          }
        } else if (event === "SIGNED_IN") {
          if (realtimeListeners.size > 0) this.initRealtimeSubscription();
        } else if (event === "SIGNED_OUT") {
          invalidateAuthCache();
          invalidatePartiesCache();
          this.teardownRealtimeSubscription();
        }
        if (typeof callback === "function") {
          try { callback(event, session); } catch (e) { console.warn("[Supabase Auth] listener error:", e); }
        }
      });
    },

    async signInWithGoogleOAuth(redirectTo) {
      const sb = initClient();
      if (!sb || !sb.auth) return { ok: false, error: "not_configured" };
      const targetRedirect = redirectTo || (typeof window !== "undefined" && window.location ? window.location.origin + window.location.pathname : undefined);
      const { data, error } = await sb.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: targetRedirect,
          queryParams: { prompt: "select_account" }
        }
      });
      if (error) return { ok: false, error };
      return { ok: true, data };
    },

    async signInWithGoogleIdToken(idToken, nonce) {
      const sb = initClient();
      if (!sb || !sb.auth || !idToken) return { ok: false, error: "missing_token" };
      const payload = { provider: "google", token: idToken };
      if (nonce) payload.nonce = nonce;
      const { data, error } = await sb.auth.signInWithIdToken(payload);
      if (error) return { ok: false, error };
      return { ok: true, session: data?.session || null, user: data?.user || null };
    },

    async signInWithEmailOtp(email, options = {}) {
      const sb = initClient();
      if (!sb || !sb.auth || !email) return { ok: false, error: "missing_email" };
      const { data, error } = await sb.auth.signInWithOtp({
        email: String(email).trim().toLowerCase(),
        options: {
          shouldCreateUser: options.shouldCreateUser !== false,
          ...(options.emailRedirectTo ? { emailRedirectTo: options.emailRedirectTo } : {})
        }
      });
      if (error) return { ok: false, error };
      return { ok: true, data };
    },

    async verifyEmailOtp(email, token) {
      const sb = initClient();
      if (!sb || !sb.auth || !email || !token) return { ok: false, error: "missing_credentials" };
      const { data, error } = await sb.auth.verifyOtp({
        email: String(email).trim().toLowerCase(),
        token: String(token).trim(),
        type: "email"
      });
      if (error) return { ok: false, error };
      return { ok: true, session: data?.session || null, user: data?.user || null };
    },

    async signInWithEmailPassword(email, password) {
      const sb = initClient();
      if (!sb || !sb.auth || !email || !password) return { ok: false, error: "missing_credentials" };
      const { data, error } = await sb.auth.signInWithPassword({
        email: String(email).trim().toLowerCase(),
        password: String(password)
      });
      if (error) return { ok: false, error };
      return { ok: true, session: data?.session || null, user: data?.user || null };
    },

    clearStoredAuthTokens() {
      const clearStore = (store) => {
        if (!store || typeof store.length !== "number") return;
        const keys = [];
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k && (k.startsWith("sb-") && k.includes("auth-token") || k === "supabase.auth.token")) {
            keys.push(k);
          }
        }
        keys.forEach(k => { try { store.removeItem(k); } catch (_) {} });
      };
      try { if (typeof localStorage !== "undefined") clearStore(localStorage); } catch (_) {}
      try { if (typeof sessionStorage !== "undefined") clearStore(sessionStorage); } catch (_) {}
    },

    async signOut() {
      invalidateAuthCache();
      invalidatePartiesCache();
      this.teardownRealtimeSubscription();
      // Synchronously purge persisted Supabase JWT tokens so an instant reload can NEVER reopen!
      this.clearStoredAuthTokens();
      const sb = initClient();
      if (!sb || !sb.auth) return { ok: true };
      try {
        const { error } = await sb.auth.signOut({ scope: "local" });
        if (error) {
          this.clearStoredAuthTokens();
          return { ok: false, error };
        }
      } catch (err) {
        this.clearStoredAuthTokens();
        return { ok: false, error: err };
      }
      this.clearStoredAuthTokens();
      return { ok: true };
    },

    async fetchAllData(options = {}) {
      const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 12000;
      const withTimeout = (p, label) => {
        let timer = null;
        return Promise.race([
          Promise.resolve(p).finally(() => { if (timer) clearTimeout(timer); }),
          new Promise(resolve => {
            timer = setTimeout(() => resolve({ ok: false, timeout: true, error: { message: `${label} timed out after ${timeoutMs}ms` } }), timeoutMs);
          })
        ]);
      };
      const [invoicesRes, productsRes, customersRes, settingsRes] = await Promise.all([
        withTimeout(this.fetchInvoices(options.invoicesSince ? { ...options, since: options.invoicesSince } : options), "fetchInvoices"),
        withTimeout(this.fetchProducts(options.productsSince ? { ...options, since: options.productsSince } : options), "fetchProducts"),
        withTimeout(this.fetchCustomers(options.customersSince ? { ...options, since: options.customersSince } : options), "fetchCustomers"),
        withTimeout(this.fetchSettings(), "fetchSettings")
      ]);
      return { invoicesRes, productsRes, customersRes, settingsRes };
    },
    _invoiceToRow(safeInv, updatedAt) {
      const raw = (safeInv && safeInv.details && typeof safeInv.details === 'object') ? safeInv.details : (safeInv || {});
      const totals = (raw && raw.totals && typeof raw.totals === 'object') ? raw.totals : (safeInv.totals || {});
      const buyer = (raw && raw.buyer && typeof raw.buyer === 'object') ? raw.buyer : (safeInv.buyer || {});
      const gTot = Number(safeInv.grandTotal !== undefined ? safeInv.grandTotal : (safeInv.grand_total !== undefined ? safeInv.grand_total : (safeInv.total !== undefined ? safeInv.total : (raw.grandTotal || raw.total || totals.grandTotal || 0))));
      const paid = Number(safeInv.paidAmount !== undefined ? safeInv.paidAmount : (safeInv.paid_amount !== undefined ? safeInv.paid_amount : (raw.paidAmount || 0)));
      const bal = Number(safeInv.balanceDue !== undefined ? safeInv.balanceDue : (safeInv.balance_due !== undefined ? safeInv.balance_due : (raw.balanceDue !== undefined ? raw.balanceDue : Math.max(0, gTot - paid))));
      const items = (Array.isArray(safeInv.items) && safeInv.items.length > 0) ? safeInv.items : (Array.isArray(raw.items) ? raw.items : []);
      return {
        id: String(safeInv.id || safeInv.invoiceNo),
        invoice_no: String(safeInv.invoiceNo || safeInv.invoice_no || raw.invoiceNo || safeInv.id),
        date: String(safeInv.date || safeInv.invoiceDate || raw.date || raw.invoiceDate || ""),
        customer_name: String(safeInv.customerName || safeInv.customer_name || buyer.name || raw.customerName || ""),
        phone: String(safeInv.customerPhone || safeInv.phone || buyer.phone || raw.customerPhone || ""),
        items: items,
        subtotal: Number(safeInv.subtotal !== undefined ? safeInv.subtotal : (safeInv.subTotal !== undefined ? safeInv.subTotal : (raw.subtotal !== undefined ? raw.subtotal : (totals.taxable || gTot)))),
        tax: Number(safeInv.tax !== undefined ? safeInv.tax : (raw.tax || totals.totalTax || 0)),
        cgst: Number(safeInv.cgst !== undefined ? safeInv.cgst : (raw.cgst !== undefined ? raw.cgst : (totals.cgst || 0))),
        sgst: Number(safeInv.sgst !== undefined ? safeInv.sgst : (raw.sgst !== undefined ? raw.sgst : (totals.sgst || 0))),
        igst: Number(safeInv.igst !== undefined ? safeInv.igst : (raw.igst !== undefined ? raw.igst : (totals.igst || 0))),
        discount: Number(safeInv.discount !== undefined ? safeInv.discount : (raw.discount || totals.discount || 0)),
        round_off: Number(safeInv.roundOff !== undefined ? safeInv.roundOff : (safeInv.round_off !== undefined ? safeInv.round_off : (raw.roundOff !== undefined ? raw.roundOff : (totals.roundOff || 0)))),
        grand_total: gTot,
        paid_amount: paid,
        balance_due: bal,
        payment_status: String(safeInv.paymentStatus || safeInv.status || raw.paymentStatus || (bal <= 0.01 ? "Paid" : (paid > 0 ? "Partial" : "Unpaid"))),
        payment_mode: String(safeInv.paymentMode || raw.paymentMode || "UPI / QR"),
        vehicle_no: String(safeInv.vehicleNo || raw.vehicleNo || ""),
        transport_name: String(safeInv.transportName || raw.transportName || ""),
        destination: String(safeInv.destination || raw.destination || ""),
        raw_data: safeInv,
        is_deleted: Boolean(safeInv.isDeleted || safeInv._deleted),
        updated_at: updatedAt
      };
    },

    async upsertInvoice(inv) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !inv || !inv.id) return { ok: false, error: "not_configured" };

      const safeInv = sanitizePayload(inv);
      const meta = makeWriteMeta();
      const row = this._invoiceToRow(safeInv, meta.updatedAt);

      // Optimistic low-latency broadcast (~30-100ms across devices)
      this.broadcastMutation({
        table: "invoices",
        eventType: row.is_deleted ? "DELETE" : "UPSERT",
        id: row.id,
        newRow: row,
        ...meta
      });

      return enqueueWrite(`invoice:${row.id}`, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        const { data, error } = await sb.from("invoices").upsert(row, { onConflict: "id" });
        if (error) {
          console.error("[Supabase] Upsert invoice failed:", error);
          return { ok: false, error };
        }
        return { ok: true, data, updatedAt: meta.updatedAt };
      });
    },

    // --- ATOMIC FINANCIAL & VERIFICATION RPCs (Migration 001 v2) ---
    _isMissingRpcErr(err) {
      if (!err) return false;
      const msg = String(err.message || "").toLowerCase();
      return err.code === "PGRST202" || err.code === "42883" || (msg.includes("could not find the function") || (msg.includes("function") && msg.includes("does not exist")));
    },

    async nextInvoiceNumber(series = "GST", pad = 4) {
      if (isDemoActive()) return { ok: false, isDemo: true };
      const sb = initClient();
      if (!sb || typeof sb.rpc !== "function") return { ok: false, rpcMissing: true };
      try {
        const { data, error } = await sb.rpc("next_invoice_number", { p_series: String(series || "GST"), p_pad: Number(pad) || 4 });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, error };
          return { ok: false, error };
        }
        return { ok: true, invoiceNo: data };
      } catch (err) {
        return { ok: false, error: err };
      }
    },

    _makeStableIdempotencyKey(prefix = "op") {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return `${prefix}:${crypto.randomUUID()}`;
      }
      if (typeof require === "function") {
        try {
          const nodeCrypto = require("crypto");
          if (typeof nodeCrypto.randomUUID === "function") return `${prefix}:${nodeCrypto.randomUUID()}`;
        } catch (_) {}
      }
      return `${prefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 12)}`;
    },

    async fetchInvoicePaymentState(invoiceId) {
      const sb = initClient();
      if (!sb || !invoiceId) return { ok: false, error: "not_configured" };
      try {
        const { data, error } = await sb
          .from("invoices")
          .select("id, invoice_no, grand_total, paid_amount, balance_due, payment_status, updated_at")
          .eq("id", String(invoiceId))
          .maybeSingle();
        if (error) return { ok: false, error };
        return { ok: true, invoice: data || null };
      } catch (err) {
        return { ok: false, error: err };
      }
    },

    async createInvoiceAtomic(inv, idempotencyKey = null) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || typeof sb.rpc !== "function" || !inv) return { ok: false, rpcMissing: true };
      const safeInv = sanitizePayload(inv);
      const idemKey = idempotencyKey || safeInv.idempotencyKey || (safeInv.id ? `create:${safeInv.id}` : this._makeStableIdempotencyKey("create"));
      try {
        const { data, error } = await sb.rpc("create_invoice_atomic", {
          p_invoice: safeInv,
          p_idempotency_key: String(idemKey)
        });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, idempotencyKey: idemKey, error };
          console.error("[Supabase] createInvoiceAtomic error:", error);
          return { ok: false, idempotencyKey: idemKey, error };
        }
        if (data && data.ok) {
          this.broadcastMutation({
            table: "invoices",
            eventType: "UPSERT",
            id: data.invoice_id || safeInv.id,
            newRow: { ...this._invoiceToRow({ ...safeInv, invoiceNo: data.invoice_no || safeInv.invoiceNo, verificationToken: data.verification_token }, new Date().toISOString()) },
            ...makeWriteMeta()
          });
          return { ok: true, idempotencyKey: idemKey, data };
        }
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: { message: "Unexpected RPC response" } };
      } catch (err) {
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: err };
      }
    },

    async recordInvoicePaymentAtomic(invoiceId, amount, mode = "UPI / QR", idempotencyKey = null) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || typeof sb.rpc !== "function" || !invoiceId) return { ok: false, rpcMissing: true };
      const amt = Number(amount);
      if (!isFinite(amt) || amt <= 0) {
        return { ok: false, error: { code: "22023", message: "Payment amount must be greater than zero" } };
      }
      // Persistent idempotency key: callers must reuse the returned key on every retry (no Date.now() regeneration!)
      const idemKey = (idempotencyKey && String(idempotencyKey).trim())
        ? String(idempotencyKey).trim()
        : this._makeStableIdempotencyKey(`pay:${invoiceId}`);
      try {
        const { data, error } = await sb.rpc("record_invoice_payment_atomic", {
          p_invoice_id: String(invoiceId),
          p_amount: amt,
          p_mode: String(mode || "UPI / QR"),
          p_idempotency_key: idemKey
        });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, idempotencyKey: idemKey, error };
          console.error("[Supabase] recordInvoicePaymentAtomic error:", error);
          return { ok: false, idempotencyKey: idemKey, error };
        }
        if (data && data.ok) {
          this.broadcastMutation({
            table: "invoices",
            eventType: "UPSERT",
            id: data.invoice_id || invoiceId,
            newRow: {
              id: data.invoice_id || invoiceId,
              paid_amount: data.paid_amount,
              balance_due: data.balance_due,
              payment_status: data.payment_status,
              payment_mode: mode
            },
            ...makeWriteMeta()
          });
          return { ok: true, idempotencyKey: idemKey, data };
        }
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: { message: "Unexpected RPC response" } };
      } catch (err) {
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: err };
      }
    },

    async getPaymentReceipt(idempotencyKey) {
      const sb = initClient();
      const key = String(idempotencyKey || "").trim();
      if (!sb || typeof sb.rpc !== "function" || !key) {
        return { ok: false, found: false };
      }
      try {
        const { data, error } = await sb.rpc("get_payment_receipt", { p_idempotency_key: key });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, found: false, error };
          return { ok: false, found: false, error };
        }
        return data || { ok: false, found: false };
      } catch (err) {
        return { ok: false, found: false, error: err };
      }
    },

    async fetchPaymentReceipts(invoiceId) {
      if (isDemoActive()) return { ok: true, receipts: [], isDemo: true };
      const sb = initClient();
      const id = String(invoiceId || "").trim();
      if (!sb || !id) return { ok: false, receipts: [] };
      try {
        const pageSize = 1000;
        let offset = 0;
        const byId = new Map();
        while (true) {
          const { data, error } = await sb
            .from("payment_receipts")
            .select("id, idempotency_key, invoice_id, amount, mode, reference, note, balance_after, status, recorded_by, created_at")
            .eq("invoice_id", id)
            .order("created_at", { ascending: true })
            .range(offset, offset + pageSize - 1);
          if (error) return { ok: false, receipts: [], error };
          const rows = data || [];
          rows.forEach(r => {
            if (!r || !r.id || byId.has(r.id)) return;
            byId.set(r.id, {
              id: r.id,
              idempotencyKey: r.idempotency_key,
              invoiceId: r.invoice_id,
              amount: Number(r.amount || 0),
              mode: r.mode || "UPI / QR",
              reference: r.reference || "",
              note: r.note || "",
              balanceAfter: Number(r.balance_after || 0),
              status: r.status || "",
              recordedBy: r.recorded_by || "",
              date: r.created_at,
              timestamp: r.created_at
            });
          });
          if (rows.length < pageSize) break;
          offset += pageSize;
        }
        return { ok: true, receipts: Array.from(byId.values()) };
      } catch (err) {
        return { ok: false, receipts: [], error: err };
      }
    },

    async fetchCustomerPaymentReceipts(invoiceIds) {
      if (isDemoActive()) return { ok: true, receiptsByInvoice: {}, isDemo: true };
      const sb = initClient();
      const ids = Array.isArray(invoiceIds) ? Array.from(new Set(invoiceIds.map(x => String(x || "").trim()).filter(Boolean))) : [];
      if (!sb || ids.length === 0) return { ok: true, receiptsByInvoice: {} };
      try {
        const pageSize = 1000;
        let offset = 0;
        const seen = new Set();
        const receiptsByInvoice = {};
        while (true) {
          const { data, error } = await sb
            .from("payment_receipts")
            .select("id, idempotency_key, invoice_id, amount, mode, reference, note, balance_after, status, recorded_by, created_at")
            .in("invoice_id", ids)
            .order("created_at", { ascending: true })
            .range(offset, offset + pageSize - 1);
          if (error) return { ok: false, receiptsByInvoice: {}, error };
          const rows = data || [];
          rows.forEach(r => {
            if (!r || !r.id || seen.has(r.id)) return;
            seen.add(r.id);
            const invId = String(r.invoice_id || "");
            if (!receiptsByInvoice[invId]) receiptsByInvoice[invId] = [];
            receiptsByInvoice[invId].push({
              id: r.id,
              idempotencyKey: r.idempotency_key,
              invoiceId: r.invoice_id,
              amount: Number(r.amount || 0),
              mode: r.mode || "UPI / QR",
              reference: r.reference || "",
              note: r.note || "",
              balanceAfter: Number(r.balance_after || 0),
              status: r.status || "",
              recordedBy: r.recorded_by || "",
              date: r.created_at,
              timestamp: r.created_at
            });
          });
          if (rows.length < pageSize) break;
          offset += pageSize;
        }
        return { ok: true, receiptsByInvoice };
      } catch (err) {
        return { ok: false, receiptsByInvoice: {}, error: err };
      }
    },

    async updateInvoiceAtomic(invoiceId, inv, idempotencyKey = null) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || typeof sb.rpc !== "function" || !invoiceId || !inv) return { ok: false, rpcMissing: true };
      const safeInv = sanitizePayload(inv);
      const idemKey = (idempotencyKey && String(idempotencyKey).trim())
        ? String(idempotencyKey).trim()
        : this._makeStableIdempotencyKey(`edit:${invoiceId}`);
      try {
        const { data, error } = await sb.rpc("update_invoice_atomic", {
          p_invoice_id: String(invoiceId),
          p_invoice: safeInv,
          p_idempotency_key: idemKey
        });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, idempotencyKey: idemKey, error };
          console.error("[Supabase] updateInvoiceAtomic error:", error);
          return { ok: false, idempotencyKey: idemKey, error };
        }
        if (data && data.ok) {
          this.broadcastMutation({
            table: "invoices",
            eventType: "UPSERT",
            id: data.invoice_id || invoiceId,
            newRow: {
              ...this._invoiceToRow({ ...safeInv, id: data.invoice_id || invoiceId }, new Date().toISOString()),
              grand_total: data.grand_total,
              paid_amount: data.paid_amount,
              balance_due: data.balance_due,
              payment_status: data.payment_status
            },
            ...makeWriteMeta()
          });
          return { ok: true, idempotencyKey: idemKey, data };
        }
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: { message: "Unexpected RPC response" } };
      } catch (err) {
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: err };
      }
    },

    async cancelInvoiceAtomic(invoiceId, reason = "", idempotencyKey = null) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || typeof sb.rpc !== "function" || !invoiceId) return { ok: false, rpcMissing: true };
      const idemKey = (idempotencyKey && String(idempotencyKey).trim())
        ? String(idempotencyKey).trim()
        : this._makeStableIdempotencyKey(`cancel:${invoiceId}`);
      try {
        const { data, error } = await sb.rpc("cancel_invoice_atomic", {
          p_invoice_id: String(invoiceId),
          p_reason: String(reason || ""),
          p_idempotency_key: idemKey
        });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, idempotencyKey: idemKey, error };
          return { ok: false, idempotencyKey: idemKey, error };
        }
        if (data && data.ok) {
          this.broadcastMutation({
            table: "invoices",
            eventType: "UPSERT",
            id: data.invoice_id || invoiceId,
            newRow: { id: data.invoice_id || invoiceId, payment_status: "Cancelled", is_cancelled: true },
            ...makeWriteMeta()
          });
          return { ok: true, idempotencyKey: idemKey, data };
        }
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: { message: "Unexpected RPC response" } };
      } catch (err) {
        return { ok: false, uncertain: true, idempotencyKey: idemKey, error: err };
      }
    },

    async uploadInvoicePdf(invoiceNo, pdfBase64) {
      if (isDemoActive()) return { ok: false, isDemo: true };
      const sb = initClient();
      if (!sb || !sb.storage || !invoiceNo || !pdfBase64) {
        return { ok: false, error: { message: "Storage not configured" } };
      }
      try {
        const cleanB64 = String(pdfBase64).replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
        const binaryStr = atob(cleanB64);
        const bytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
        const blob = new Blob([bytes], { type: "application/pdf" });
        const safeNo = String(invoiceNo).replace(/[^a-zA-Z0-9_-]/g, "_");
        const filePath = `invoices/Invoice_${safeNo}.pdf`;

        const { error: upErr } = await sb.storage
          .from("invoice-pdfs")
          .upload(filePath, blob, { contentType: "application/pdf", upsert: true });
        if (upErr) {
          console.warn("[Supabase Storage] PDF upload note:", upErr.message || upErr);
          return { ok: false, error: upErr };
        }

        // Create a 30-day signed download URL so customers can download directly without exposing the bucket publicly
        const { data: signedData, error: signErr } = await sb.storage
          .from("invoice-pdfs")
          .createSignedUrl(filePath, 60 * 60 * 24 * 30);
        if (signErr || !signedData?.signedUrl) {
          return { ok: false, error: signErr || { message: "Signed URL unavailable" } };
        }
        return { ok: true, url: signedData.signedUrl, path: filePath };
      } catch (err) {
        console.warn("[Supabase Storage] PDF upload exception:", err?.message || err);
        return { ok: false, error: err };
      }
    },

    async verifyInvoiceToken(token) {
      const sb = initClient();
      const cleanToken = String(token || "").trim();
      if (!sb || typeof sb.rpc !== "function" || cleanToken.length < 16) {
        return { ok: false, verified: false };
      }
      try {
        const { data, error } = await sb.rpc("verify_invoice_token", { p_token: cleanToken });
        if (error) {
          if (this._isMissingRpcErr(error)) return { ok: false, rpcMissing: true, verified: false, error };
          return { ok: false, verified: false, error };
        }
        return data || { ok: false, verified: false };
      } catch (err) {
        return { ok: false, verified: false, error: err };
      }
    },

    async bulkUpsertInvoices(invoices) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      if (!checkRateLimit()) return { ok: false, throttled: true };
      const sb = initClient();
      if (!sb || !Array.isArray(invoices) || invoices.length === 0) return { ok: false };

      const safeInvoices = sanitizePayload(invoices);
      let imported = 0;
      let skipped = 0;
      const errors = [];

      // Route Excel/JSON invoice imports through create_invoice_atomic() so they comply with
      // trg_invoices_write_guards (direct INSERT/UPDATE on public.invoices is blocked in Migration 001 v4).
      for (const inv of safeInvoices) {
        if (!inv) { skipped += 1; continue; }
        const invId = String(inv.id || inv.invoiceNo || "").trim();
        const idemKey = inv.idempotencyKey || (invId ? `import:${invId}` : this._makeStableIdempotencyKey("import"));
        const res = await this.createInvoiceAtomic(inv, idemKey);
        if (res && res.ok) {
          imported += 1;
          continue;
        }
        const errCode = res?.error?.code || "";
        const errMsg = String(res?.error?.message || "");
        if (errCode === "23505" || /duplicate|already exists/i.test(errMsg)) {
          skipped += 1;
          continue;
        }
        errors.push({ id: invId || "unknown", error: res?.error || { message: "Import rejected" } });
      }

      if (imported > 0) {
        this.broadcastMutation({ table: "invoices", eventType: "BULK_SYNC", count: imported, ...makeWriteMeta() });
      }
      if (errors.length > 0 && imported === 0 && skipped === 0) {
        console.error("[Supabase] bulkUpsertInvoices atomic errors:", errors[0].error);
        return { ok: false, imported, skipped, errors, error: errors[0].error };
      }
      return { ok: true, count: imported, imported, skipped, errors };
    },

    rowToInvoice(row) {
      if (!row) return null;
      const raw = (row.raw_data && typeof row.raw_data === 'object') ? row.raw_data : {};
      // Preserve fields from raw.details (buyer, consignee, totals, isEstimate, qrToken, etc.) WITHOUT recursive details nesting!
      const { details: rawDetails, ...rawTop } = raw;
      const nestedClean = (rawDetails && typeof rawDetails === 'object') ? { ...rawDetails } : {};
      delete nestedClean.details;
      const rawFlat = { ...nestedClean, ...rawTop };
      const grandTot = Number(row.grand_total !== undefined && row.grand_total !== null ? row.grand_total : (rawFlat.grandTotal || rawFlat.total || 0));
      const paidAmt = Number(row.paid_amount !== undefined && row.paid_amount !== null ? row.paid_amount : (rawFlat.paidAmount || 0));
      const balDue = Number(row.balance_due !== undefined && row.balance_due !== null ? row.balance_due : (rawFlat.balanceDue !== undefined ? rawFlat.balanceDue : Math.max(0, grandTot - paidAmt)));
      const hist = Array.isArray(rawFlat.paymentHistory) ? rawFlat.paymentHistory : [];
      const invDate = row.date || rawFlat.invoiceDate || rawFlat.date || "";
      const items = (Array.isArray(row.items) && row.items.length > 0) ? row.items : (Array.isArray(rawFlat.items) ? rawFlat.items : []);
      const merged = {
        ...rawFlat,
        id: row.id,
        invoiceNo: row.invoice_no,
        date: invDate,
        invoiceDate: rawFlat.invoiceDate || invDate,
        customerName: row.customer_name || rawFlat.customerName || "",
        customerPhone: row.phone || rawFlat.customerPhone || "",
        items: items,
        subtotal: Number(row.subtotal !== undefined && row.subtotal !== null ? row.subtotal : (rawFlat.subtotal || grandTot)),
        tax: Number(row.tax !== undefined && row.tax !== null ? row.tax : (rawFlat.tax || 0)),
        cgst: Number(row.cgst !== undefined && row.cgst !== null ? row.cgst : (rawFlat.cgst || 0)),
        sgst: Number(row.sgst !== undefined && row.sgst !== null ? row.sgst : (rawFlat.sgst || 0)),
        igst: Number(row.igst !== undefined && row.igst !== null ? row.igst : (rawFlat.igst || 0)),
        discount: Number(row.discount !== undefined && row.discount !== null ? row.discount : (rawFlat.discount || 0)),
        roundOff: Number(row.round_off !== undefined && row.round_off !== null ? row.round_off : (rawFlat.roundOff || 0)),
        vehicleNo: row.vehicle_no || rawFlat.vehicleNo || "",
        transportName: row.transport_name || rawFlat.transportName || "",
        destination: row.destination || rawFlat.destination || "",
        total: grandTot,
        grandTotal: grandTot,
        paidAmount: paidAmt,
        balanceDue: balDue,
        paymentStatus: row.payment_status || (balDue <= 0.01 ? "Paid" : (paidAmt > 0 ? "Partial" : "Unpaid")),
        paymentMode: row.payment_mode || "Cash",
        paymentHistory: hist,
        updatedAt: row.updated_at || rawFlat.updatedAt || ""
      };
      return {
        ...merged,
        details: { ...merged }
      };
    },

    rowToProduct(row) {
      if (!row) return null;
      return {
        id: row.id,
        description: row.description || "",
        hsn: row.hsn || "230990",
        packSize: row.pack_size || "",
        unit: row.unit || "NOS",
        rate: Number(row.rate) || 0,
        costPrice: Number(row.cost_price) || 0,
        gstRate: Number(row.gst_rate) || 0,
        discount: Number(row.discount) || 0,
        price: Number(row.price) || 0,
        stock: Number(row.stock) || 0,
        totalValue: Number(row.total_value) || 0,
        status: row.status || (Number(row.stock) > 0 ? "In Stock" : "Out of Stock"),
        barcode: row.barcode || "",
        is_deleted: false,
        updatedAt: row.updated_at || new Date().toISOString()
      };
    },

    rowToCustomer(row) {
      if (!row) return null;
      return {
        id: row.id,
        name: row.name || "",
        company: row.company || row.name || "",
        type: row.customer_type || row.type || "receiver",
        phone: row.phone || "",
        email: row.email || "",
        address: row.address || "",
        city: row.city || "",
        state: row.state || "Andhra Pradesh",
        stateCode: row.state_code || row.stateCode || "37",
        gstin: row.gstin || "",
        balance: Number(row.balance || 0),
        is_deleted: false,
        updatedAt: row.updated_at || new Date().toISOString()
      };
    },

    async fetchInvoices(options = {}) {
      if (isDemoActive()) {
        const snap = getDemoSnapshot();
        return { ok: true, invoices: (snap && snap.invoices) ? JSON.parse(JSON.stringify(snap.invoices)) : [] };
      }
      const dedupeKey = `invoices:${options.since || 'all'}:${options.limit || 'all'}`;
      return dedupeRead(dedupeKey, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        const sb = initClient();
        if (!sb) return { ok: false, error: "not_configured" };

        let query = sb
          .from("invoices")
          .select("*")
          .eq("is_deleted", false)
          .order("created_at", { ascending: false });

        if (options.since) {
          query = query.gt("updated_at", options.since);
        }
        if (options.limit) {
          query = query.limit(options.limit);
        }

        const { data, error } = await query;

        if (error) {
          console.error("[Supabase] Fetch invoices failed:", error);
          return { ok: false, error };
        }

        const invoices = (data || []).map(row => this.rowToInvoice(row)).filter(Boolean);

        // Hydrate authoritative individual payment receipts only for invoices with paidAmount > 0 (faster load/sync)
        if (invoices.length > 0 && typeof this.fetchCustomerPaymentReceipts === "function") {
          const paidInvIds = invoices.filter(inv => inv && inv.id && Number(inv.paidAmount || inv.details?.paidAmount || 0) > 0).map(inv => inv.id);
          if (paidInvIds.length > 0) {
            const rcptRes = await this.fetchCustomerPaymentReceipts(paidInvIds);
            if (rcptRes && rcptRes.ok && rcptRes.receiptsByInvoice) {
              invoices.forEach(inv => {
                const rows = rcptRes.receiptsByInvoice[String(inv.id)];
                if (Array.isArray(rows) && rows.length > 0) {
                  inv.paymentHistory = rows;
                  inv._receiptsLoaded = true;
                  if (inv.details) inv.details.paymentHistory = rows;
                }
              });
            }
          }
        }

        return { ok: true, invoices };
      });
    },

    async deleteInvoice(idOrInvoiceNo, fallbackInvoiceNo = "") {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || (!idOrInvoiceNo && !fallbackInvoiceNo)) return { ok: false, error: "not_configured" };

      const rawId = String(idOrInvoiceNo || fallbackInvoiceNo).trim();
      const clean = rawId.replace(/^#/, '');
      const altNo = String(fallbackInvoiceNo || "").trim();
      const altClean = altNo.replace(/^#/, '');
      const meta = makeWriteMeta();
      const queueKey = `invoice:${rawId}`;

      return enqueueWrite(queueKey, async () => {
        try {
          const clauses = new Set([
            `id.eq.${quotePgVal(rawId)}`,
            `id.eq.${quotePgVal(clean)}`,
            `invoice_no.eq.${quotePgVal(rawId)}`,
            `invoice_no.eq.${quotePgVal(clean)}`
          ]);
          if (altNo) {
            clauses.add(`invoice_no.eq.${quotePgVal(altNo)}`);
            clauses.add(`invoice_no.eq.${quotePgVal(altClean)}`);
            clauses.add(`id.eq.${quotePgVal(altNo)}`);
          }
          const filter = Array.from(clauses).join(",");
          let lastErr = null;
          const upRes = await sb.from("invoices")
            .update({ is_deleted: true, updated_at: meta.updatedAt })
            .or(filter);
          if (upRes && upRes.error) {
            lastErr = upRes.error;
            console.warn("[Supabase] deleteInvoice update error:", upRes.error);
          }

          const delRes = await sb.from("invoices")
            .delete()
            .or(filter);
          if (delRes && delRes.error) {
            lastErr = delRes.error;
            console.error("[Supabase] deleteInvoice delete error:", delRes.error);
          }

          const verify = await this._verifyZeroRemaining(sb, "invoices", q => q.or(filter), true);
          if (!verify.ok) {
            return { ok: false, error: lastErr || verify.error, remaining: verify.remaining };
          }

          // Broadcast DELETE ONLY after Supabase confirms the row is actually gone!
          this.broadcastMutation({
            table: "invoices",
            eventType: "DELETE",
            id: rawId,
            oldRow: { id: rawId, invoice_no: altClean || clean },
            ...meta
          });
          return { ok: true, remaining: 0 };
        } catch (err) {
          console.error("[Supabase] Delete invoice error:", err);
          return { ok: false, error: err };
        }
      });
    },

    async clearAllInvoices() {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb) return { ok: false, error: { message: "Supabase client not configured" } };

      try {
        this.cancelPendingWrites("invoice:");
        let lastErr = null;
        const nowIso = new Date().toISOString();
        const upRes = await sb.from("invoices").update({ is_deleted: true, updated_at: nowIso }).not("id", "is", null);
        if (upRes && upRes.error) {
          lastErr = upRes.error;
          console.warn("[Supabase] clearAllInvoices soft-delete error:", upRes.error);
        }
        const delRes = await sb.from("invoices").delete().not("id", "is", null);
        if (delRes && delRes.error) {
          lastErr = delRes.error;
          console.error("[Supabase] clearAllInvoices delete error:", delRes.error);
        }

        // Verify zero active rows actually remain (PostgREST returns error:null even on 0-row RLS blocks!)
        const verify = await this._verifyZeroRemaining(sb, "invoices", q => q.not("id", "is", null), true);
        if (!verify.ok) {
          return { ok: false, error: lastErr || verify.error, remaining: verify.remaining };
        }

        // Also check hard-delete count just in case soft-deleted rows stayed behind
        const hardVerify = await this._verifyZeroRemaining(sb, "invoices", q => q.not("id", "is", null), false);
        if (!hardVerify.ok && hardVerify.remaining > 0) {
          console.warn(`[Supabase] clearAllInvoices: ${hardVerify.remaining} soft-deleted row(s) retained (DELETE RLS policy may be restricted).`);
        }

        this.broadcastMutation({ table: "invoices", eventType: "BULK_SYNC", cleared: true, ...makeWriteMeta() });
        return { ok: true, remaining: 0, softDeletedRemaining: hardVerify.remaining > 0 ? hardVerify.remaining : 0 };
      } catch (err) {
        console.error("[Supabase] Clear all invoices error:", err);
        return { ok: false, error: err };
      }
    },

    _productToRow(sp, updatedAt, includeExtended = true) {
      const priceVal = Number(sp.price !== undefined ? sp.price : (sp.rate || 0));
      const base = {
        id: String(sp.id),
        description: String(sp.description || ""),
        hsn: String(sp.hsn || ""),
        pack_size: String(sp.packSize || sp.pack_size || ""),
        unit: String(sp.unit || "NOS"),
        rate: Number(sp.rate || 0),
        discount: Number(sp.discount || 0),
        price: priceVal,
        stock: Number(sp.stock || 0),
        total_value: Number(sp.totalValue !== undefined ? sp.totalValue : ((sp.stock || 0) * priceVal)),
        status: String(sp.status || "In Stock"),
        barcode: String(sp.barcode || ""),
        is_deleted: Boolean(sp.isDeleted || sp._deleted),
        updated_at: updatedAt
      };
      if (!includeExtended) return base;
      return {
        ...base,
        cost_price: Number(sp.costPrice !== undefined ? sp.costPrice : (sp.cost_price || 0)),
        gst_rate: Number(sp.gstRate !== undefined ? sp.gstRate : (sp.gst_rate || 0))
      };
    },

    // --- PRODUCTS ---
    async upsertProduct(p) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !p || !p.id) return { ok: false, error: "not_configured" };

      const sp = sanitizePayload(p);
      const meta = makeWriteMeta();
      const row = this._productToRow(sp, meta.updatedAt, true);

      // Optimistic low-latency broadcast (~30-100ms across devices, e.g. stock 20 -> 21)
      this.broadcastMutation({
        table: "products",
        eventType: row.is_deleted ? "DELETE" : "UPSERT",
        id: row.id,
        newRow: row,
        ...meta
      });

      return enqueueWrite(`product:${row.id}`, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        let res = await sb.from("products").upsert(row, { onConflict: "id" });
        if (res.error && this._isMissingColumnErr(res.error)) {
          res = await sb.from("products").upsert(this._productToRow(sp, meta.updatedAt, false), { onConflict: "id" });
        }
        if (res.error) {
          console.error("[Supabase] Upsert product failed:", res.error);
          return { ok: false, error: res.error };
        }
        return { ok: true, data: res.data, updatedAt: meta.updatedAt };
      });
    },

    async saveAllProducts(products) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      if (!checkRateLimit()) return { ok: false, throttled: true };
      const sb = initClient();
      if (!sb || !Array.isArray(products) || products.length === 0) return { ok: false };
      const safeProducts = sanitizePayload(products);
      const nowIso = new Date().toISOString();
      let useExtended = true;
      const batchErr = await runBatchesInParallel(safeProducts, 100, 3, async (chunk) => {
        let rows = chunk.map(p => this._productToRow(p, nowIso, useExtended));
        let { error } = await sb.from("products").upsert(rows, { onConflict: "id" });
        if (error && useExtended && this._isMissingColumnErr(error)) {
          useExtended = false;
          rows = chunk.map(p => this._productToRow(p, nowIso, false));
          ({ error } = await sb.from("products").upsert(rows, { onConflict: "id" }));
        }
        if (error) {
          console.error("[Supabase] saveAllProducts error:", error);
          return error;
        }
        return null;
      });
      if (batchErr) return { ok: false, error: batchErr };
      this.broadcastMutation({ table: "products", eventType: "BULK_SYNC", count: safeProducts.length, ...makeWriteMeta() });
      return { ok: true, count: safeProducts.length };
    },

    async bulkUpsertProducts(products) {
      return this.saveAllProducts(products);
    },

    async bulkUpsertCustomers(customers) {
      return this.saveAllCustomers(customers);
    },

    async fetchProducts(options = {}) {
      if (isDemoActive()) {
        const snap = getDemoSnapshot();
        return { ok: true, products: (snap && snap.products) ? JSON.parse(JSON.stringify(snap.products)) : [] };
      }
      const dedupeKey = `products:${options.since || 'all'}`;
      return dedupeRead(dedupeKey, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        const sb = initClient();
        if (!sb) return { ok: false, error: "not_configured" };

        let query = sb
          .from("products")
          .select("*")
          .eq("is_deleted", false)
          .order("description", { ascending: true });

        if (options.since) {
          query = query.gt("updated_at", options.since);
        }

        const { data, error } = await query;

        if (error) return { ok: false, error };

        const products = (data || []).map(row => this.rowToProduct(row)).filter(Boolean);

        return { ok: true, products };
      });
    },

    async deleteProduct(id) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !id) return { ok: false };
      const targetId = String(id);
      const meta = makeWriteMeta();
      return enqueueWrite(`product:${targetId}`, async () => {
        try {
          let lastErr = null;
          const upRes = await sb.from("products").update({ is_deleted: true, updated_at: meta.updatedAt }).eq("id", targetId);
          if (upRes && upRes.error) lastErr = upRes.error;
          const delRes = await sb.from("products").delete().eq("id", targetId);
          if (delRes && delRes.error) lastErr = delRes.error;
          const verify = await this._verifyZeroRemaining(sb, "products", q => q.eq("id", targetId), true);
          if (!verify.ok) {
            return { ok: false, error: lastErr || verify.error, remaining: verify.remaining };
          }
          this.broadcastMutation({
            table: "products",
            eventType: "DELETE",
            id: targetId,
            oldRow: { id: targetId },
            ...meta
          });
          return { ok: true, remaining: 0 };
        } catch (err) {
          console.error("[Supabase] deleteProduct error:", err);
          return { ok: false, error: err };
        }
      });
    },

    async clearAllProducts() {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb) return { ok: false, error: { message: "Supabase client not configured" } };
      try {
        this.cancelPendingWrites("product:");
        let lastErr = null;
        const upRes = await sb.from("products").update({ is_deleted: true, updated_at: new Date().toISOString() }).not("id", "is", null);
        if (upRes && upRes.error) lastErr = upRes.error;
        const delRes = await sb.from("products").delete().not("id", "is", null);
        if (delRes && delRes.error) lastErr = delRes.error;
        const verify = await this._verifyZeroRemaining(sb, "products", q => q.not("id", "is", null), true);
        if (!verify.ok) {
          return { ok: false, error: lastErr || verify.error, remaining: verify.remaining };
        }
        this.broadcastMutation({ table: "products", eventType: "BULK_SYNC", cleared: true, ...makeWriteMeta() });
        return { ok: true, remaining: 0 };
      } catch (err) {
        console.error("[Supabase] clearAllProducts error:", err);
        return { ok: false, error: err };
      }
    },

    // --- CUSTOMERS & PARTIES (Single normalized PostgreSQL table: public.customers) ---
    _customerToRow(sc, updatedAt, includeExtended = true) {
      const base = {
        id: String(sc.id),
        name: String(sc.name || ""),
        phone: String(sc.phone || ""),
        email: String(sc.email || ""),
        address: String(sc.address || ""),
        gstin: String(sc.gstin || ""),
        balance: Number(sc.balance || 0),
        is_deleted: Boolean(sc.isDeleted || sc._deleted),
        updated_at: updatedAt
      };
      if (!includeExtended) return base;
      return {
        ...base,
        company: String(sc.company || sc.name || ""),
        customer_type: String(sc.type || sc.customer_type || "receiver"),
        city: String(sc.city || ""),
        state: String(sc.state || "Andhra Pradesh"),
        state_code: String(sc.stateCode || sc.state_code || "37")
      };
    },

    _isMissingColumnErr(err) {
      if (!err) return false;
      const msg = String(err.message || "").toLowerCase();
      return err.code === "PGRST204" || err.code === "42703" || msg.includes("column") && msg.includes("does not exist");
    },

    async upsertCustomer(c) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !c || !c.id) return { ok: false, error: "not_configured" };
      const sc = sanitizePayload(c);
      const meta = makeWriteMeta();
      const row = this._customerToRow(sc, meta.updatedAt, true);
      invalidatePartiesCache();

      this.broadcastMutation({
        table: "customers",
        eventType: row.is_deleted ? "DELETE" : "UPSERT",
        id: row.id,
        newRow: row,
        ...meta
      });

      return enqueueWrite(`customer:${row.id}`, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        let res = await sb.from("customers").upsert(row, { onConflict: "id" });
        if (res.error && this._isMissingColumnErr(res.error)) {
          res = await sb.from("customers").upsert(this._customerToRow(sc, meta.updatedAt, false), { onConflict: "id" });
        }
        if (res.error) {
          console.error("[Supabase] upsertCustomer error:", res.error);
          return { ok: false, error: res.error };
        }
        return { ok: true, data: res.data, updatedAt: meta.updatedAt };
      });
    },

    async saveAllCustomers(customers) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      if (!checkRateLimit()) return { ok: false, throttled: true };
      const sb = initClient();
      if (!sb || !Array.isArray(customers)) return { ok: false };
      const safeCustomers = sanitizePayload(customers);
      invalidatePartiesCache();

      if (safeCustomers.length === 0) {
        this.cancelPendingWrites("customer:");
        let lastErr = null;
        const upRes = await sb.from("customers").update({ is_deleted: true, updated_at: new Date().toISOString() }).not("id", "is", null);
        if (upRes && upRes.error) lastErr = upRes.error;
        const delRes = await sb.from("customers").delete().not("id", "is", null);
        if (delRes && delRes.error) lastErr = delRes.error;
        const verify = await this._verifyZeroRemaining(sb, "customers", q => q.not("id", "is", null), true);
        if (!verify.ok) {
          return { ok: false, error: lastErr || verify.error, remaining: verify.remaining };
        }
        try {
          await sb.from("settings").upsert({ key: "parties_list", value: [], updated_at: new Date().toISOString() }, { onConflict: "key" });
        } catch (_) {}
        this.broadcastMutation({ table: "customers", eventType: "BULK_SYNC", cleared: true, count: 0, ...makeWriteMeta() });
        return { ok: true, count: 0, remaining: 0 };
      }

      const nowIso = new Date().toISOString();
      let useExtended = true;
      const batchErr = await runBatchesInParallel(safeCustomers, 100, 3, async (chunk) => {
        const rows = chunk.map(c => this._customerToRow(c, nowIso, useExtended));
        let { error } = await sb.from("customers").upsert(rows, { onConflict: "id" });
        if (error && useExtended && this._isMissingColumnErr(error)) {
          useExtended = false;
          const baseRows = chunk.map(c => this._customerToRow(c, nowIso, false));
          ({ error } = await sb.from("customers").upsert(baseRows, { onConflict: "id" }));
        }
        if (error) {
          console.error("[Supabase] saveAllCustomers error:", error);
          return error;
        }
        return null;
      });
      if (batchErr) return { ok: false, error: batchErr };
      this.broadcastMutation({ table: "customers", eventType: "BULK_SYNC", count: safeCustomers.length, ...makeWriteMeta() });
      return { ok: true, count: safeCustomers.length };
    },

    async fetchCustomers(options = {}) {
      if (isDemoActive()) {
        const snap = getDemoSnapshot();
        return { ok: true, customers: (snap && snap.parties) ? JSON.parse(JSON.stringify(snap.parties)) : [] };
      }
      const dedupeKey = `customers:${options.since || 'all'}`;
      return dedupeRead(dedupeKey, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        const sb = initClient();
        if (!sb) return { ok: false, error: "not_configured" };

        // 1. Primary authoritative source: normalized public.customers table (atomic per-row updates, zero array clobbering!)
        let query = sb
          .from("customers")
          .select("*")
          .eq("is_deleted", false)
          .order("name", { ascending: true });

        if (options.since) {
          query = query.gt("updated_at", options.since);
        }

        const { data, error } = await query;
        if (error) return { ok: false, error };

        const customers = (data || [])
          .map(row => this.rowToCustomer(row))
          .filter(Boolean);

        // 2. Non-destructive legacy fallback: ONLY on full fetch when public.customers is completely empty
        if (!options.since && customers.length === 0) {
          try {
            const { data: pData } = await sb.from("settings").select("value").eq("key", "parties_list").maybeSingle();
            if (pData && Array.isArray(pData.value) && pData.value.length > 0) {
              return { ok: true, customers: pData.value.filter(Boolean) };
            }
          } catch (e) {}
        }

        return { ok: true, customers };
      });
    },

    async deleteCustomer(id, name = "") {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || (!id && !name)) return { ok: false };
      const targetId = String(id || "").trim();
      const targetName = String(name || "").trim();
      // STRICT ID-ONLY DELETE when targetId exists!
      // Prevents deleting a Consignee from also deleting a Receiver sharing the same business name.
      const matchByIdOnly = Boolean(targetId);
      invalidatePartiesCache();
      const meta = makeWriteMeta();
      return enqueueWrite(`customer:${targetId || targetName}`, async () => {
        try {
          const filter = matchByIdOnly
            ? `id.eq.${quotePgVal(targetId)}`
            : `name.eq.${quotePgVal(targetName)}`;
          let lastErr = null;
          if (filter) {
            const upRes = await sb.from("customers").update({ is_deleted: true, updated_at: meta.updatedAt }).or(filter);
            if (upRes && upRes.error) lastErr = upRes.error;
            const delRes = await sb.from("customers").delete().or(filter);
            if (delRes && delRes.error) lastErr = delRes.error;
            const verify = await this._verifyZeroRemaining(sb, "customers", q => q.or(filter), true);
            if (!verify.ok) {
              return { ok: false, error: lastErr || verify.error, remaining: verify.remaining };
            }
          }

          // Clean ONLY the matching ID from legacy settings.parties_list if present (so fallback never resurrects it)
          try {
            const { data: pData } = await sb.from("settings").select("value").eq("key", "parties_list").maybeSingle();
            if (pData && Array.isArray(pData.value) && pData.value.length > 0) {
              const filtered = pData.value.filter(p => {
                if (!p) return false;
                return matchByIdOnly
                  ? String(p.id || "").trim() !== targetId
                  : String(p.name || "").trim() !== targetName;
              });
              if (filtered.length !== pData.value.length) {
                await sb.from("settings").upsert({
                  key: "parties_list",
                  value: filtered,
                  updated_at: meta.updatedAt
                }, { onConflict: "key" });
              }
            }
          } catch (_) {}

          this.broadcastMutation({
            table: "customers",
            eventType: "DELETE",
            id: targetId || targetName,
            oldRow: { id: targetId || targetName, ...(matchByIdOnly ? {} : { name: targetName }) },
            ...meta
          });
          return { ok: true, remaining: 0 };
        } catch (err) {
          console.error("[Supabase] deleteCustomer error:", err);
          return { ok: false, error: err };
        }
      });
    },

    // --- AUTHORIZED USERS ALLOWLIST SYNC (Main Admin auto-syncs Settings users -> public.authorized_users) ---
    async upsertAuthorizedUser(email, role = "customer", isActive = true) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      const normEmail = String(email || "").trim().toLowerCase();
      if (!sb || !normEmail || normEmail === "kandukurijagan99@gmail.com" || normEmail === "backup-bot@aaryanaqua.internal") {
        return { ok: false, skipped: true };
      }
      const r = String(role || "").toLowerCase().trim();
      const dbRole = (r === "admin" || r === "full_access" || r === "client_admin" || r === "administrator")
        ? "admin"
        : ((r === "operator" || r === "staff" || r === "cashier" || r === "billing") ? "operator" : "viewer");
      try {
        const { error } = await sb.from("authorized_users").upsert({
          email: normEmail,
          role: dbRole,
          is_active: Boolean(isActive)
        }, { onConflict: "email" });
        if (error) {
          console.warn("[Supabase] upsertAuthorizedUser note:", error);
          return { ok: false, error };
        }
        invalidateAuthCache();
        return { ok: true, email: normEmail, role: dbRole, isActive: Boolean(isActive) };
      } catch (err) {
        return { ok: false, error: err };
      }
    },

    async deleteAuthorizedUserRow(email) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      const normEmail = String(email || "").trim().toLowerCase();
      if (!sb || !normEmail || normEmail === "kandukurijagan99@gmail.com" || normEmail === "backup-bot@aaryanaqua.internal") {
        return { ok: false, skipped: true };
      }
      try {
        const { error } = await sb.from("authorized_users").delete().eq("email", normEmail);
        if (error) {
          console.warn("[Supabase] deleteAuthorizedUserRow note:", error);
          return { ok: false, error };
        }
        invalidateAuthCache();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err };
      }
    },

    async syncAuthorizedUsersAllowlist(users) {
      if (isDemoActive() || !Array.isArray(users)) return { ok: false, skipped: true };
      const sb = initClient();
      if (!sb) return { ok: false, error: "not_configured" };
      const rows = [];
      const seen = new Set();
      users.forEach(u => {
        if (!u || !u.email) return;
        const normEmail = String(u.email).trim().toLowerCase();
        if (!normEmail || seen.has(normEmail) || normEmail === "kandukurijagan99@gmail.com" || normEmail === "backup-bot@aaryanaqua.internal") return;
        seen.add(normEmail);
        const r = String(u.role || "").toLowerCase().trim();
        const dbRole = (r === "admin" || r === "full_access" || r === "client_admin" || r === "administrator")
          ? "admin"
          : ((r === "operator" || r === "staff" || r === "cashier" || r === "billing") ? "operator" : "viewer");
        const isActive = String(u.status || "active").toLowerCase().trim() === "active";
        rows.push({ email: normEmail, role: dbRole, is_active: isActive });
      });
      if (rows.length === 0) return { ok: true, count: 0 };
      try {
        const { error } = await sb.from("authorized_users").upsert(rows, { onConflict: "email" });
        if (error) {
          console.warn("[Supabase] syncAuthorizedUsersAllowlist note:", error);
          return { ok: false, error };
        }
        invalidateAuthCache();
        return { ok: true, count: rows.length };
      } catch (err) {
        return { ok: false, error: err };
      }
    },

    // --- USER LOGIN ACTIVITY (Live Last Login Tracking Across Devices) ---
    async recordUserLogin(email, displayName = "", role = "") {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      const normEmail = String(email || "").trim().toLowerCase();
      if (!sb || !normEmail) return { ok: false, error: "not_configured" };
      const meta = makeWriteMeta();
      const row = {
        email: normEmail,
        display_name: String(displayName || "").trim(),
        role: String(role || "customer").trim(),
        last_login_at: meta.updatedAt,
        updated_at: meta.updatedAt
      };
      this.broadcastMutation({
        table: "user_activity",
        eventType: "UPSERT",
        id: normEmail,
        newRow: row,
        ...meta
      });
      return enqueueWrite(`user_activity:${normEmail}`, async () => {
        try {
          const { data, error } = await sb.from("user_activity").upsert(row, { onConflict: "email" });
          if (error) {
            const msg = String(error.message || "").toLowerCase();
            if (error.code === "PGRST205" || msg.includes("user_activity")) {
              return { ok: false, missingTable: true, error };
            }
            console.warn("[Supabase] recordUserLogin error:", error);
            return { ok: false, error };
          }
          return { ok: true, data, lastLoginAt: meta.updatedAt };
        } catch (err) {
          console.warn("[Supabase] recordUserLogin exception:", err);
          return { ok: false, error: err };
        }
      });
    },

    async fetchUserActivity() {
      if (isDemoActive()) return { ok: true, activity: [] };
      const sb = initClient();
      if (!sb) return { ok: false, error: "not_configured" };
      return dedupeRead("user_activity:all", async () => {
        try {
          const { data, error } = await sb
            .from("user_activity")
            .select("email, display_name, role, last_login_at, updated_at");
          if (error) {
            const msg = String(error.message || "").toLowerCase();
            if (error.code === "PGRST205" || msg.includes("user_activity")) {
              return { ok: false, missingTable: true, activity: [] };
            }
            return { ok: false, error, activity: [] };
          }
          return { ok: true, activity: Array.isArray(data) ? data : [] };
        } catch (err) {
          return { ok: false, error: err, activity: [] };
        }
      });
    },

    async clearUserActivity(email = null) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb) return { ok: false, error: "not_configured" };
      const normEmail = email ? String(email).trim().toLowerCase() : null;
      const meta = makeWriteMeta();
      this.broadcastMutation({
        table: "user_activity",
        eventType: normEmail ? "DELETE" : "BULK_SYNC",
        id: normEmail || "all",
        oldRow: normEmail ? { email: normEmail } : undefined,
        cleared: !normEmail,
        ...meta
      });
      try {
        let q = sb.from("user_activity").delete();
        if (normEmail) q = q.eq("email", normEmail);
        else q = q.neq("email", "___nonexistent___");
        const { error } = await q;
        if (error) {
          const msg = String(error.message || "").toLowerCase();
          if (error.code === "PGRST205" || msg.includes("user_activity")) {
            return { ok: false, missingTable: true, error };
          }
          return { ok: false, error };
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err };
      }
    },

    // --- SETTINGS ---
    async saveSettings(settings) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !settings) return { ok: false };
      const meta = makeWriteMeta();
      this.broadcastMutation({
        table: "settings",
        eventType: "UPSERT",
        id: "global_settings",
        newRow: { key: "global_settings", value: settings, updated_at: meta.updatedAt },
        ...meta
      });
      return enqueueWrite("settings:global_settings", async () => {
        const { error } = await sb.from("settings").upsert({
          key: "global_settings",
          value: settings,
          updated_at: meta.updatedAt
        }, { onConflict: "key" });
        if (error) {
          console.error("[Supabase] saveSettings error:", error);
          return { ok: false, error };
        }
        return { ok: true, updatedAt: meta.updatedAt };
      });
    },

    async fetchSettings() {
      const sb = initClient();
      if (!sb) {
        if (isDemoActive()) {
          const snap = getDemoSnapshot();
          return { ok: true, settings: (snap && snap.settings) ? JSON.parse(JSON.stringify(snap.settings)) : {} };
        }
        return { ok: false };
      }
      try {
        const { data, error } = await sb.from("settings").select("*").eq("key", "global_settings").maybeSingle();
        if (error) {
          console.error("[Supabase] fetchSettings error:", error);
          if (isDemoActive()) {
            const snap = getDemoSnapshot();
            return { ok: true, settings: (snap && snap.settings) ? JSON.parse(JSON.stringify(snap.settings)) : {} };
          }
          return { ok: false, error };
        }
        return { ok: true, settings: data?.value || null };
      } catch (err) {
        console.error("[Supabase] fetchSettings exception:", err);
        return { ok: false, error: err };
      }
    },

    // --- LOCKED INQUIRY EMAILS (Strict 1-Time Message Limit Per Email) ---
    async fetchLockedInquiryEmails() {
      const sb = initClient();
      if (!sb) return [];
      try {
        const { data, error } = await sb.from("settings").select("value").eq("key", "submitted_inquiry_emails").maybeSingle();
        if (data && Array.isArray(data.value)) {
          return data.value.map(e => String(e).trim().toLowerCase()).filter(Boolean);
        }
      } catch (e) {
        console.warn("[Supabase] fetchLockedInquiryEmails error:", e);
      }
      return [];
    },

    async recordLockedInquiryEmail(email) {
      const sb = initClient();
      if (!sb || !email) return { ok: false };
      const clean = String(email).trim().toLowerCase();
      try {
        const { data } = await sb.from("settings").select("value").eq("key", "submitted_inquiry_emails").maybeSingle();
        let list = (data && Array.isArray(data.value)) ? data.value.map(e => String(e).trim().toLowerCase()) : [];
        if (!list.includes(clean)) {
          list.push(clean);
          await sb.from("settings").upsert({
            key: "submitted_inquiry_emails",
            value: list,
            updated_at: new Date().toISOString()
          }, { onConflict: "key" });
        }
        return { ok: true, list };
      } catch (err) {
        console.warn("[Supabase] recordLockedInquiryEmail error:", err);
        return { ok: false, error: err };
      }
    },

    // --- REALTIME CHANGE STREAM (Private Broadcast ~30-100ms + Postgres WAL <400ms) ---
    onRealtimeEvent(callback) {
      if (typeof callback === 'function') {
        realtimeListeners.add(callback);
      }
      this.initRealtimeSubscription();
    },

    removeRealtimeListener(callback) {
      realtimeListeners.delete(callback);
    },

    broadcastMutation(payload) {
      if (isDemoActive() || !payload || typeof payload !== 'object') return false;
      if (!realtimeChannel || realtimeStatus !== 'SUBSCRIBED') return false;
      try {
        let outPayload = {
          ...payload,
          clientId: payload.clientId || CLIENT_ID,
          source: 'broadcast',
          sentAt: Date.now()
        };
        const encoded = JSON.stringify(outPayload);
        if (encoded.length > MAX_BROADCAST_BYTES) {
          outPayload = {
            table: outPayload.table,
            eventType: 'BULK_SYNC',
            id: outPayload.id,
            updatedAt: outPayload.updatedAt || new Date().toISOString(),
            clientId: outPayload.clientId,
            seq: outPayload.seq,
            writeId: outPayload.writeId,
            source: 'broadcast',
            sentAt: outPayload.sentAt
          };
        }
        Promise.resolve(realtimeChannel.send({
          type: 'broadcast',
          event: 'db_mutation',
          payload: outPayload
        })).catch(() => {});
        return true;
      } catch (err) {
        console.warn('[Supabase Realtime] Broadcast send note:', err);
        return false;
      }
    },

    _scheduleRealtimeReconnect() {
      if (realtimeReconnectTimer || isDemoActive() || realtimeListeners.size === 0) return;
      const delayMs = Math.min(15000, 1000 * Math.pow(2, realtimeReconnectAttempts));
      realtimeReconnectAttempts = Math.min(realtimeReconnectAttempts + 1, 6);
      realtimeReconnectTimer = setTimeout(() => {
        realtimeReconnectTimer = null;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          this._scheduleRealtimeReconnect();
          return;
        }
        this.teardownRealtimeSubscription(true);
        this.initRealtimeSubscription();
      }, delayMs);
    },

    teardownRealtimeSubscription(keepBackoff = false) {
      if (realtimeReconnectTimer && !keepBackoff) {
        clearTimeout(realtimeReconnectTimer);
        realtimeReconnectTimer = null;
      }
      if (!keepBackoff) {
        realtimeReconnectAttempts = 0;
        realtimeHasSubscribed = false;
      }
      realtimeStatus = "idle";
      if (realtimeChannel) {
        const ch = realtimeChannel;
        realtimeChannel = null;
        const sb = initClient();
        try {
          if (sb && typeof sb.removeChannel === "function") sb.removeChannel(ch);
          else if (typeof ch.unsubscribe === "function") ch.unsubscribe();
        } catch (e) {}
      }
    },

    async initRealtimeSubscription() {
      if (isDemoActive()) return;
      const sb = initClient();
      if (!sb || typeof sb.channel !== 'function') return;
      if (realtimeChannel && realtimeStatus === 'SUBSCRIBED') return;
      if (realtimeChannel && realtimeStatus === 'connecting' && realtimeInitPromise) return realtimeInitPromise;
      if (realtimeInitPromise) return realtimeInitPromise;

      realtimeInitPromise = (async () => {
        // Require an authenticated non-anonymous session before opening private Realtime channel
        let accessToken = null;
        if (sb.auth && typeof sb.auth.getSession === "function") {
          try {
            const { data } = await sb.auth.getSession();
            const session = data?.session;
            const user = session?.user;
            if (!user || user.is_anonymous) return;
            accessToken = session?.access_token || null;
          } catch (e) {
            return;
          }
        }
        if (realtimeChannel && (realtimeStatus === 'SUBSCRIBED' || realtimeStatus === 'connecting')) return;

        // Explicitly pass JWT to Realtime socket so private Broadcast RLS evaluates the authenticated user
        if (accessToken && sb.realtime && typeof sb.realtime.setAuth === "function") {
          try { await sb.realtime.setAuth(accessToken); } catch (e) {}
        }

        if (realtimeReconnectTimer) {
          clearTimeout(realtimeReconnectTimer);
          realtimeReconnectTimer = null;
        }
        if (realtimeChannel) {
          try {
            if (typeof sb.removeChannel === "function") sb.removeChannel(realtimeChannel);
          } catch (e) {}
          realtimeChannel = null;
        }

        realtimeStatus = "connecting";
        const ch = sb.channel(REALTIME_TOPIC, {
          config: {
            private: true,
            broadcast: { self: false, ack: false }
          }
        });
        realtimeChannel = ch;

        try {
          ch
            .on('broadcast', { event: 'db_mutation' }, (msg) => {
              const p = msg && msg.payload ? msg.payload : msg;
              if (!p || !p.table || p.clientId === CLIENT_ID) return;
              if (p.table === 'customers' || (p.table === 'settings' && p.newRow && p.newRow.key === 'parties_list')) {
                invalidatePartiesCache();
              }
              this._broadcastRealtime({ ...p, source: 'broadcast' });
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices' }, (payload) => {
              this._broadcastRealtime({
                table: 'invoices',
                eventType: payload.eventType,
                newRow: payload.new,
                oldRow: payload.old,
                source: 'postgres_changes'
              });
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'products' }, (payload) => {
              this._broadcastRealtime({
                table: 'products',
                eventType: payload.eventType,
                newRow: payload.new,
                oldRow: payload.old,
                source: 'postgres_changes'
              });
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'customers' }, (payload) => {
              invalidatePartiesCache();
              this._broadcastRealtime({
                table: 'customers',
                eventType: payload.eventType,
                newRow: payload.new,
                oldRow: payload.old,
                source: 'postgres_changes'
              });
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'settings' }, (payload) => {
              if ((payload.new && payload.new.key === 'parties_list') || (payload.old && payload.old.key === 'parties_list')) {
                invalidatePartiesCache();
              }
              this._broadcastRealtime({
                table: 'settings',
                eventType: payload.eventType,
                newRow: payload.new,
                oldRow: payload.old,
                source: 'postgres_changes'
              });
            })
            .on('postgres_changes', { event: '*', schema: 'public', table: 'user_activity' }, (payload) => {
              this._broadcastRealtime({
                table: 'user_activity',
                eventType: payload.eventType,
                newRow: payload.new,
                oldRow: payload.old,
                source: 'postgres_changes'
              });
            })
            .subscribe((status, err) => {
              if (realtimeChannel !== ch) return;
              realtimeStatus = status;
              if (status === 'SUBSCRIBED') {
                const wasReconnect = realtimeHasSubscribed;
                realtimeHasSubscribed = true;
                realtimeReconnectAttempts = 0;
                console.log(`⚡ [Supabase Realtime] Connected (${REALTIME_TOPIC}: private Broadcast + WAL stream)!`);
                if (typeof window !== 'undefined' && typeof window.updateCloudSyncBadge === 'function') {
                  window.updateCloudSyncBadge('live');
                }
                if (wasReconnect) {
                  this._broadcastRealtime({ type: 'STATUS', status: 'RECONNECTED', source: 'system' });
                }
              } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                console.warn('[Supabase Realtime] Channel status:', status, err || '');
                this._broadcastRealtime({ type: 'STATUS', status, source: 'system' });
                this._scheduleRealtimeReconnect();
              }
            });
        } catch (err) {
          realtimeStatus = "CHANNEL_ERROR";
          console.warn('[Supabase Realtime] Init note:', err);
          this._scheduleRealtimeReconnect();
        }
      })().finally(() => {
        realtimeInitPromise = null;
      });
      return realtimeInitPromise;
    },

    _broadcastRealtime(eventData) {
      realtimeListeners.forEach(listener => {
        try { listener(eventData); } catch (e) { console.warn("Realtime listener error:", e); }
      });
    }
  };

  if (typeof window !== "undefined") {
    window.SupabaseDB = SupabaseDB;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = SupabaseDB;
  }
})();
