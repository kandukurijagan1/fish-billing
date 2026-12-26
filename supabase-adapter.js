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

    hasPendingWrite(key) {
      return writeQueues.has(key);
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

    async signOut() {
      invalidateAuthCache();
      invalidatePartiesCache();
      this.teardownRealtimeSubscription();
      const sb = initClient();
      if (!sb || !sb.auth) return { ok: true };
      const { error } = await sb.auth.signOut();
      if (error) return { ok: false, error };
      return { ok: true };
    },

    async fetchAllData(options = {}) {
      const [invoicesRes, productsRes, customersRes, settingsRes] = await Promise.all([
        this.fetchInvoices(options),
        this.fetchProducts(options),
        this.fetchCustomers(options),
        this.fetchSettings()
      ]);
      return { invoicesRes, productsRes, customersRes, settingsRes };
    },
    async upsertInvoice(inv) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !inv || !inv.id) return { ok: false, error: "not_configured" };

      const safeInv = sanitizePayload(inv);
      const meta = makeWriteMeta();
      const row = {
        id: String(safeInv.id),
        invoice_no: String(safeInv.invoiceNo || safeInv.invoice_no || safeInv.id),
        date: String(safeInv.date || safeInv.invoiceDate || ""),
        customer_name: String(safeInv.customerName || safeInv.customer_name || ""),
        phone: String(safeInv.customerPhone || safeInv.phone || ""),
        items: Array.isArray(safeInv.items) ? safeInv.items : [],
        subtotal: Number(safeInv.subtotal || safeInv.subTotal || 0),
        tax: Number(safeInv.tax || 0),
        cgst: Number(safeInv.cgst || 0),
        sgst: Number(safeInv.sgst || 0),
        igst: Number(safeInv.igst || 0),
        discount: Number(safeInv.discount || 0),
        round_off: Number(safeInv.roundOff || safeInv.round_off || 0),
        grand_total: Number(safeInv.grandTotal || safeInv.grand_total || safeInv.total || 0),
        paid_amount: Number(safeInv.paidAmount || safeInv.paid_amount || 0),
        balance_due: Number(safeInv.balanceDue || safeInv.balance_due || 0),
        payment_status: String(safeInv.paymentStatus || safeInv.status || "PAID"),
        payment_mode: String(safeInv.paymentMode || "UPI / QR"),
        vehicle_no: String(safeInv.vehicleNo || ""),
        transport_name: String(safeInv.transportName || ""),
        destination: String(safeInv.destination || ""),
        raw_data: safeInv,
        is_deleted: Boolean(safeInv.isDeleted || safeInv._deleted),
        updated_at: meta.updatedAt
      };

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

    async bulkUpsertInvoices(invoices) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      if (!checkRateLimit()) return { ok: false, throttled: true };
      const sb = initClient();
      if (!sb || !Array.isArray(invoices) || invoices.length === 0) return { ok: false };

      const safeInvoices = sanitizePayload(invoices);
      const rows = safeInvoices.map(inv => {
        const raw = inv.details || inv;
        const gTot = Number(inv.total !== undefined ? inv.total : (inv.grandTotal !== undefined ? inv.grandTotal : (raw.total || raw.grandTotal || 0)));
        const paid = Number(inv.paidAmount !== undefined ? inv.paidAmount : (raw.paidAmount || 0));
        const bal = Number(inv.balanceDue !== undefined ? inv.balanceDue : (raw.balanceDue !== undefined ? raw.balanceDue : Math.max(0, gTot - paid)));
        const items = Array.isArray(inv.items) && inv.items.length > 0 ? inv.items : (Array.isArray(raw.items) ? raw.items : []);
        const invDate = String(inv.date || inv.invoiceDate || raw.date || raw.invoiceDate || "");
        const custName = String(inv.customerName || (raw.buyer && raw.buyer.name) || raw.customerName || "");
        const phone = String(inv.customerPhone || inv.phone || (raw.buyer && raw.buyer.phone) || "");

        return {
          id: String(inv.id || inv.invoiceNo),
          invoice_no: String(inv.invoiceNo || raw.invoiceNo || inv.id),
          date: invDate,
          customer_name: custName,
          phone: phone,
          items: items,
          subtotal: Number(inv.subtotal !== undefined ? inv.subtotal : (raw.subtotal !== undefined ? raw.subtotal : gTot)),
          tax: Number(inv.tax || raw.tax || 0),
          cgst: Number(inv.cgst || (raw.totals && raw.totals.cgst) || 0),
          sgst: Number(inv.sgst || (raw.totals && raw.totals.sgst) || 0),
          igst: Number(inv.igst || (raw.totals && raw.totals.igst) || 0),
          discount: Number(inv.discount || raw.discount || 0),
          round_off: Number(inv.roundOff || (raw.totals && raw.totals.roundOff) || 0),
          grand_total: gTot,
          paid_amount: paid,
          balance_due: bal,
          payment_status: String(inv.paymentStatus || raw.paymentStatus || (bal <= 0.01 ? "PAID" : (paid > 0 ? "PARTIAL" : "CREDIT"))),
          payment_mode: String(inv.paymentMode || raw.paymentMode || "UPI / QR"),
          vehicle_no: String(inv.vehicleNo || raw.vehicleNo || ""),
          transport_name: String(inv.transportName || raw.transportName || ""),
          destination: String(inv.destination || raw.destination || ""),
          raw_data: inv,
          is_deleted: Boolean(inv.isDeleted || inv._deleted),
          updated_at: new Date().toISOString()
        };
      });

      const batchErr = await runBatchesInParallel(rows, 100, 3, async (chunk) => {
        const { error } = await sb.from("invoices").upsert(chunk, { onConflict: "id" });
        if (error) {
          console.error("[Supabase] bulkUpsertInvoices chunk error:", error);
          return error;
        }
        return null;
      });
      if (batchErr) return { ok: false, error: batchErr };
      this.broadcastMutation({ table: "invoices", eventType: "BULK_SYNC", count: rows.length, ...makeWriteMeta() });
      return { ok: true, count: rows.length };
    },

    rowToInvoice(row) {
      if (!row) return null;
      const raw = row.raw_data || {};
      const { details: _nestedDetails, ...rawFlat } = raw;
      const grandTot = Number(row.grand_total !== undefined && row.grand_total !== null ? row.grand_total : (rawFlat.grandTotal || rawFlat.total || 0));
      const paidAmt = Number(row.paid_amount !== undefined && row.paid_amount !== null ? row.paid_amount : (rawFlat.paidAmount || 0));
      const balDue = Number(row.balance_due !== undefined && row.balance_due !== null ? row.balance_due : (rawFlat.balanceDue !== undefined ? rawFlat.balanceDue : Math.max(0, grandTot - paidAmt)));
      const hist = Array.isArray(rawFlat.paymentHistory) ? rawFlat.paymentHistory : [];
      return {
        ...rawFlat,
        id: row.id,
        invoiceNo: row.invoice_no,
        date: row.date,
        customerName: row.customer_name,
        customerPhone: row.phone,
        items: row.items,
        total: grandTot,
        grandTotal: grandTot,
        paidAmount: paidAmt,
        balanceDue: balDue,
        paymentStatus: row.payment_status || (balDue <= 0.01 ? "Paid" : (paidAmt > 0 ? "Partial" : "Unpaid")),
        paymentMode: row.payment_mode || "Cash",
        paymentHistory: hist,
        details: {
          ...rawFlat,
          id: row.id,
          invoiceNo: row.invoice_no,
          date: row.date,
          total: grandTot,
          grandTotal: grandTot,
          paidAmount: paidAmt,
          balanceDue: balDue,
          paymentStatus: row.payment_status || (balDue <= 0.01 ? "Paid" : (paidAmt > 0 ? "Partial" : "Unpaid")),
          paymentMode: row.payment_mode || "Cash",
          paymentHistory: hist
        }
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

        return { ok: true, invoices };
      });
    },

    async deleteInvoice(idOrInvoiceNo) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !idOrInvoiceNo) return { ok: false, error: "not_configured" };

      const rawId = String(idOrInvoiceNo).trim();
      const clean = rawId.replace(/^#/, '');
      const meta = makeWriteMeta();
      this.broadcastMutation({
        table: "invoices",
        eventType: "DELETE",
        id: rawId,
        oldRow: { id: rawId, invoice_no: clean },
        ...meta
      });
      return enqueueWrite(`invoice:${clean || rawId}`, async () => {
        try {
          const filter = `id.eq.${quotePgVal(rawId)},id.eq.${quotePgVal(clean)},invoice_no.eq.${quotePgVal(rawId)},invoice_no.eq.${quotePgVal(clean)}`;
          const upRes = await sb.from("invoices")
            .update({ is_deleted: true, updated_at: meta.updatedAt })
            .or(filter);
          if (upRes && upRes.error) {
            console.error("[Supabase] deleteInvoice update error:", upRes.error);
            return { ok: false, error: upRes.error };
          }

          const delRes = await sb.from("invoices")
            .delete()
            .or(filter);
          if (delRes && delRes.error) {
            console.error("[Supabase] deleteInvoice delete error:", delRes.error);
            return { ok: false, error: delRes.error };
          }

          return { ok: true };
        } catch (err) {
          console.error("[Supabase] Delete invoice error:", err);
          return { ok: false, error: err };
        }
      });
    },

    async clearAllInvoices() {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb) return { ok: false, error: "not_configured" };

      try {
        const upRes = await sb.from("invoices").update({ is_deleted: true, updated_at: new Date().toISOString() }).not("id", "is", null);
        if (upRes && upRes.error) return { ok: false, error: upRes.error };
        const delRes = await sb.from("invoices").delete().not("id", "is", null);
        if (delRes && delRes.error) return { ok: false, error: delRes.error };
        this.broadcastMutation({ table: "invoices", eventType: "BULK_SYNC", cleared: true, ...makeWriteMeta() });
        return { ok: true };
      } catch (err) {
        console.error("[Supabase] Clear all invoices error:", err);
        return { ok: false, error: err };
      }
    },

    // --- PRODUCTS ---
    async upsertProduct(p) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !p || !p.id) return { ok: false, error: "not_configured" };

      const sp = sanitizePayload(p);
      const meta = makeWriteMeta();
      const row = {
        id: String(sp.id),
        description: String(sp.description || ""),
        hsn: String(sp.hsn || ""),
        pack_size: String(sp.packSize || sp.pack_size || ""),
        unit: String(sp.unit || "NOS"),
        rate: Number(sp.rate || 0),
        discount: Number(sp.discount || 0),
        price: Number(sp.price !== undefined ? sp.price : (sp.rate || 0)),
        stock: Number(sp.stock || 0),
        total_value: Number(sp.totalValue !== undefined ? sp.totalValue : ((sp.stock || 0) * (sp.price !== undefined ? sp.price : (sp.rate || 0)))),
        status: String(sp.status || "In Stock"),
        barcode: String(sp.barcode || ""),
        is_deleted: Boolean(sp.isDeleted || sp._deleted),
        updated_at: meta.updatedAt
      };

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
        const { data, error } = await sb.from("products").upsert(row, { onConflict: "id" });
        if (error) {
          console.error("[Supabase] Upsert product failed:", error);
          return { ok: false, error };
        }
        return { ok: true, data, updatedAt: meta.updatedAt };
      });
    },

    async saveAllProducts(products) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      if (!checkRateLimit()) return { ok: false, throttled: true };
      const sb = initClient();
      if (!sb || !Array.isArray(products) || products.length === 0) return { ok: false };
      const safeProducts = sanitizePayload(products);
      const nowIso = new Date().toISOString();
      const rows = safeProducts.map(p => ({
        id: String(p.id),
        description: String(p.description || ""),
        hsn: String(p.hsn || ""),
        pack_size: String(p.packSize || p.pack_size || ""),
        unit: String(p.unit || "NOS"),
        rate: Number(p.rate || 0),
        discount: Number(p.discount || 0),
        price: Number(p.price !== undefined ? p.price : (p.rate || 0)),
        stock: Number(p.stock || 0),
        total_value: Number(p.totalValue !== undefined ? p.totalValue : ((p.stock || 0) * (p.price !== undefined ? p.price : (p.rate || 0)))),
        status: String(p.status || "In Stock"),
        barcode: String(p.barcode || ""),
        is_deleted: Boolean(p.isDeleted || p._deleted),
        updated_at: nowIso
      }));
      const batchErr = await runBatchesInParallel(rows, 100, 3, async (chunk) => {
        const { error } = await sb.from("products").upsert(chunk, { onConflict: "id" });
        if (error) {
          console.error("[Supabase] saveAllProducts error:", error);
          return error;
        }
        return null;
      });
      if (batchErr) return { ok: false, error: batchErr };
      this.broadcastMutation({ table: "products", eventType: "BULK_SYNC", count: rows.length, ...makeWriteMeta() });
      return { ok: true, count: rows.length };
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
      this.broadcastMutation({
        table: "products",
        eventType: "DELETE",
        id: targetId,
        oldRow: { id: targetId },
        ...meta
      });
      return enqueueWrite(`product:${targetId}`, async () => {
        try {
          const upRes = await sb.from("products").update({ is_deleted: true, updated_at: meta.updatedAt }).eq("id", targetId);
          if (upRes && upRes.error) return { ok: false, error: upRes.error };
          const delRes = await sb.from("products").delete().eq("id", targetId);
          if (delRes && delRes.error) return { ok: false, error: delRes.error };
          return { ok: true };
        } catch (err) {
          console.error("[Supabase] deleteProduct error:", err);
          return { ok: false, error: err };
        }
      });
    },

    async clearAllProducts() {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb) return { ok: false };
      try {
        const upRes = await sb.from("products").update({ is_deleted: true, updated_at: new Date().toISOString() }).not("id", "is", null);
        if (upRes && upRes.error) return { ok: false, error: upRes.error };
        const delRes = await sb.from("products").delete().not("id", "is", null);
        if (delRes && delRes.error) return { ok: false, error: delRes.error };
        this.broadcastMutation({ table: "products", eventType: "BULK_SYNC", cleared: true, ...makeWriteMeta() });
        return { ok: true };
      } catch (err) {
        console.error("[Supabase] clearAllProducts error:", err);
        return { ok: false, error: err };
      }
    },

    // --- CUSTOMERS & PARTIES ---
    async upsertCustomer(c) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      const sb = initClient();
      if (!sb || !c || !c.id) return { ok: false, error: "not_configured" };
      const sc = sanitizePayload(c);
      const meta = makeWriteMeta();

      const row = {
        id: String(sc.id),
        name: String(sc.name || ""),
        phone: String(sc.phone || ""),
        email: String(sc.email || ""),
        address: String(sc.address || ""),
        gstin: String(sc.gstin || ""),
        balance: Number(sc.balance || 0),
        is_deleted: Boolean(sc.isDeleted || sc._deleted),
        updated_at: meta.updatedAt
      };

      this.broadcastMutation({
        table: "customers",
        eventType: row.is_deleted ? "DELETE" : "UPSERT",
        id: row.id,
        newRow: {
          ...row,
          company: String(sc.company || sc.name || ""),
          customer_type: String(sc.type || "receiver"),
          city: String(sc.city || ""),
          state: String(sc.state || "Andhra Pradesh"),
          state_code: String(sc.stateCode || "37")
        },
        ...meta
      });

      return enqueueWrite(`customer:${row.id}`, async () => {
        if (!checkRateLimit()) return { ok: false, throttled: true };
        // Run customers table upsert and settings.parties_list sync in parallel to halve latency
        const syncPartiesList = async () => {
          try {
            let list = (partiesListCache && (Date.now() - partiesListCacheAt) < PARTIES_CACHE_TTL_MS)
              ? partiesListCache.slice()
              : null;
            if (!list) {
              const { data: pData } = await sb.from("settings").select("value").eq("key", "parties_list").maybeSingle();
              list = (pData && Array.isArray(pData.value)) ? pData.value : [];
            }
            // Match strictly by ID so a Receiver and Consignee with the same name NEVER overwrite each other!
            const idx = list.findIndex(p => p && String(p.id) === String(sc.id));
            if (idx >= 0) {
              list[idx] = Object.assign({}, list[idx], sc);
            } else {
              list.push(sc);
            }
            partiesListCache = list;
            partiesListCacheAt = Date.now();
            await sb.from("settings").upsert({
              key: "parties_list",
              value: list,
              updated_at: meta.updatedAt
            }, { onConflict: "key" });
          } catch (err) {
            invalidatePartiesCache();
            console.warn("[Supabase] sync parties_list on upsertCustomer error:", err);
          }
        };

        const [custRes] = await Promise.all([
          sb.from("customers").upsert(row, { onConflict: "id" }),
          syncPartiesList()
        ]);
        if (custRes.error) return { ok: false, error: custRes.error };
        return { ok: true, data: custRes.data, updatedAt: meta.updatedAt };
      });
    },

    async saveAllCustomers(customers) {
      if (isDemoActive()) return { ok: true, isDemo: true, blocked: true };
      if (!checkRateLimit()) return { ok: false, throttled: true };
      const sb = initClient();
      if (!sb || !Array.isArray(customers)) return { ok: false };
      const safeCustomers = sanitizePayload(customers);

      partiesListCache = safeCustomers;
      partiesListCacheAt = Date.now();
      if (safeCustomers.length === 0) {
        const { error: emptyErr } = await sb.from("settings").upsert({
          key: "parties_list",
          value: [],
          updated_at: new Date().toISOString()
        }, { onConflict: "key" });
        if (emptyErr) {
          invalidatePartiesCache();
          return { ok: false, error: emptyErr };
        }
        this.broadcastMutation({ table: "customers", eventType: "BULK_SYNC", cleared: true, count: 0, ...makeWriteMeta() });
        return { ok: true, count: 0 };
      }
      const rows = safeCustomers.map(c => ({
        id: String(c.id),
        name: String(c.name || ""),
        phone: String(c.phone || ""),
        email: String(c.email || ""),
        address: String(c.address || ""),
        gstin: String(c.gstin || ""),
        balance: Number(c.balance || 0),
        is_deleted: Boolean(c.isDeleted || c._deleted),
        updated_at: new Date().toISOString()
      }));

      // Save parties_list and chunked customer rows concurrently
      const savePartiesList = async () => {
        try {
          const { error: listErr } = await sb.from("settings").upsert({
            key: "parties_list",
            value: safeCustomers,
            updated_at: new Date().toISOString()
          }, { onConflict: "key" });
          if (listErr) {
            invalidatePartiesCache();
            console.warn("[Supabase] settings parties_list save error:", listErr);
          }
        } catch (err) {
          invalidatePartiesCache();
          console.warn("[Supabase] settings parties_list save error:", err);
        }
      };

      const [, batchErr] = await Promise.all([
        savePartiesList(),
        runBatchesInParallel(rows, 100, 3, async (chunk) => {
          const { error } = await sb.from("customers").upsert(chunk, { onConflict: "id" });
          if (error) {
            console.error("[Supabase] saveAllCustomers error:", error);
            return error;
          }
          return null;
        })
      ]);
      if (batchErr) return { ok: false, error: batchErr };
      this.broadcastMutation({ table: "customers", eventType: "BULK_SYNC", count: rows.length, ...makeWriteMeta() });
      return { ok: true, count: rows.length };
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

        // Authoritative Supabase read: NEVER filter out rows using stale local deleted_party_ids tombstones
        // (avoids split-brain where one device hides parties that still exist in PostgreSQL).
        const filterParties = (arr) => arr.filter(Boolean);

        // Use short-TTL cache when fresh
        if (!options.since && partiesListCache && (Date.now() - partiesListCacheAt) < PARTIES_CACHE_TTL_MS) {
          return { ok: true, customers: filterParties(partiesListCache) };
        }

        // 1. First retrieve rich parties_list from settings table (contains type, state, etc.)
        try {
          const { data: pData, error: pErr } = await sb.from("settings").select("value").eq("key", "parties_list").maybeSingle();
          if (!pErr && pData && Array.isArray(pData.value)) {
            partiesListCache = pData.value;
            partiesListCacheAt = Date.now();
            return { ok: true, customers: filterParties(pData.value) };
          }
        } catch (e) {
          console.warn("[Supabase] parties_list fetch note:", e);
        }

        // 2. Fallback to customers table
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
      this.broadcastMutation({
        table: "customers",
        eventType: "DELETE",
        id: targetId || targetName,
        oldRow: { id: targetId || targetName, ...(matchByIdOnly ? {} : { name: targetName }) },
        ...meta
      });
      return enqueueWrite(`customer:${targetId || targetName}`, async () => {
        try {
          const filter = matchByIdOnly
            ? `id.eq.${quotePgVal(targetId)}`
            : `name.eq.${quotePgVal(targetName)}`;
          if (filter) {
            const upRes = await sb.from("customers").update({ is_deleted: true, updated_at: meta.updatedAt }).or(filter);
            if (upRes && upRes.error) return { ok: false, error: upRes.error };
            const delRes = await sb.from("customers").delete().or(filter);
            if (delRes && delRes.error) return { ok: false, error: delRes.error };
          }

          // Also remove ONLY the matching row from settings.parties_list
          const { data: pData, error: pReadErr } = await sb.from("settings").select("value").eq("key", "parties_list").maybeSingle();
          if (pReadErr) return { ok: false, error: pReadErr };
          if (pData && Array.isArray(pData.value)) {
            const filtered = pData.value.filter(p => {
              if (!p) return false;
              const pId = String(p.id || '').trim();
              const pName = String(p.name || '').trim();
              if (matchByIdOnly) {
                return pId !== targetId;
              }
              return pName !== targetName;
            });
            partiesListCache = filtered;
            partiesListCacheAt = Date.now();
            const { error: pUpErr } = await sb.from("settings").upsert({
              key: "parties_list",
              value: filtered,
              updated_at: meta.updatedAt
            }, { onConflict: "key" });
            if (pUpErr) {
              invalidatePartiesCache();
              return { ok: false, error: pUpErr };
            }
          }
          return { ok: true };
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
      if (realtimeChannel && (realtimeStatus === 'SUBSCRIBED' || realtimeStatus === 'connecting')) return;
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
