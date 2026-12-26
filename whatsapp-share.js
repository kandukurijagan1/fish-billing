/**
 * Aaryan Aqua Needs — Native Device WhatsApp Invoice Sharing (v5.5.39)
 * Zero-bot, zero-API, zero-QR sharing using:
 *   Method A: Web Share API (navigator.share) for actual PDF document sharing
 *   Method B: Standard WhatsApp Click-to-Chat (https://wa.me/<phone>?text=...)
 *
 * Works completely offline from any WhatsApp companion server or MQTT broker.
 * Never claims a message was "sent" — user always reviews and presses Send.
 */
(function () {
  "use strict";

  const MODAL_ID = "native-wa-share-modal";
  const inFlightUploads = new Map();

  function formatINR(value) {
    const n = Number(value);
    if (!isFinite(n)) return "0.00";
    try {
      return n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    } catch (_) {
      return n.toFixed(2);
    }
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeWhatsAppPhone(rawPhone) {
    if (!rawPhone) return "";
    const trimmed = String(rawPhone).trim();
    const hasPlus = trimmed.startsWith("+");
    const digits = trimmed.replace(/\D/g, "");
    if (!digits) return "";
    // 10-digit Indian mobile number -> prepend 91
    if (digits.length === 10 && /^[6-9]/.test(digits)) return "91" + digits;
    if (digits.length === 10) return "91" + digits;
    // Leading 0 + 10-digit Indian number -> replace 0 with 91
    if (digits.length === 11 && digits.startsWith("0")) return "91" + digits.slice(1);
    // Already has 91 prefix (avoid doubling 91)
    if (digits.length === 12 && digits.startsWith("91")) return digits;
    // Valid international numbers (11–15 digits)
    if ((hasPlus || digits.length >= 11) && digits.length >= 11 && digits.length <= 15) return digits;
    return "";
  }

  function isSafeHttpsUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    try {
      const u = new URL(rawUrl.trim());
      return u.protocol === "https:" && !/^(localhost|127\.0\.0\.1)$/i.test(u.hostname);
    } catch (_) {
      return false;
    }
  }

  function isUrlExpired(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return true;
    try {
      const u = new URL(rawUrl.trim());
      const token = u.searchParams.get("token");
      if (!token) return false;
      const parts = token.split(".");
      if (parts.length !== 3) return false;
      const payloadStr = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
      const payload = JSON.parse(payloadStr);
      if (payload && typeof payload.exp === "number") {
        // Consider expired if within 60 seconds of expiry
        return payload.exp * 1000 <= Date.now() + 60000;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function pickPreferredPdfUrl(details) {
    const d = (details && details.details && typeof details.details === "object") ? details.details : (details || {});
    const candidates = [
      details?.googleDriveUrl,
      d?.googleDriveUrl,
      details?.supabasePdfUrl,
      d?.supabasePdfUrl,
      details?.pdfUrl,
      d?.pdfUrl,
      details?.viewUrl,
      d?.viewUrl
    ];
    for (const c of candidates) {
      if (isSafeHttpsUrl(c) && !isUrlExpired(c)) return c.trim();
    }
    return "";
  }

  function resolveInvoiceFields(details) {
    const d = (details && details.details && typeof details.details === "object") ? details.details : (details || {});
    const rawName = (
      details?.consignee?.name || d?.consignee?.name ||
      details?.buyer?.name || d?.buyer?.name ||
      details?.customerName || d?.customerName || "Customer"
    ).toString().trim();
    const customerName = rawName || "Customer";
    const invoiceNo = String(details?.invoiceNo || d?.invoiceNo || details?.id || "INV").trim().replace(/^#/, "");
    const rawDate = details?.invoiceDate || d?.invoiceDate || details?.date || d?.date || "";
    let invoiceDate = "";
    if (rawDate) {
      const dt = new Date(rawDate);
      invoiceDate = isNaN(dt.getTime()) ? String(rawDate) : dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    } else {
      invoiceDate = new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
    }

    const total = Number(details?.grandTotal ?? details?.total ?? d?.grandTotal ?? d?.total ?? 0) || 0;
    const paid = Number(details?.paidAmount ?? d?.paidAmount ?? 0) || 0;
    const balance = Math.max(0, Number(details?.balanceDue ?? d?.balanceDue ?? (total - paid)) || 0);
    const pdfUrl = pickPreferredPdfUrl(details);
    const rawPhone = (
      details?.consignee?.phone || d?.consignee?.phone ||
      details?.buyer?.phone || d?.buyer?.phone ||
      details?.customerPhone || d?.customerPhone ||
      details?.phone || d?.phone || ""
    );

    return {
      customerName,
      invoiceNo,
      invoiceDate,
      total,
      paid,
      balance,
      pdfUrl,
      phone: normalizeWhatsAppPhone(rawPhone),
      rawPhone: String(rawPhone || "").trim()
    };
  }

  function buildInvoiceWhatsAppMessage(details, overridePdfUrl) {
    const f = resolveInvoiceFields(details);
    const finalPdfUrl = isSafeHttpsUrl(overridePdfUrl) ? overridePdfUrl : f.pdfUrl;
    let msg = `*AARYAN AQUA NEEDS*\n\n`;
    msg += `Dear ${f.customerName} Garu,\n\n`;
    msg += `Thank you for your purchase.\n\n`;
    msg += `*Invoice Details*\n`;
    msg += `Invoice No: ${f.invoiceNo}\n`;
    msg += `Date: ${f.invoiceDate}\n`;
    msg += `Total Amount: ₹${formatINR(f.total)}\n`;
    msg += `Paid Amount: ₹${formatINR(f.paid)}\n`;
    msg += `Balance Due: ₹${formatINR(f.balance)}\n`;
    if (finalPdfUrl) {
      msg += `\n*Download Invoice PDF:*\n${finalPdfUrl}\n`;
    }
    msg += `\nThank you for choosing Aaryan Aqua Needs!`;
    return msg;
  }

  function buildWhatsAppUrl(phone, message) {
    const cleanPhone = normalizeWhatsAppPhone(phone);
    if (!cleanPhone) return "";
    return `https://wa.me/${cleanPhone}?text=${encodeURIComponent(message || "")}`;
  }

  function toast(msg, type) {
    if (typeof window.showFloatingToast === "function") {
      window.showFloatingToast(msg, type || "info", 4000);
    }
  }

  async function ensurePdfBlob(details, statusCb) {
    const key = String(details?.id || details?.invoiceNo || "inv");
    if (inFlightUploads.has(key)) return inFlightUploads.get(key);

    const p = (async () => {
      if (typeof window.generateInvoicePdfBlob !== "function") {
        throw new Error("PDF generator unavailable");
      }
      if (statusCb) statusCb("Preparing invoice PDF...");
      const res = await window.generateInvoicePdfBlob(details);
      const url = pickPreferredPdfUrl({
        googleDriveUrl: res?.googleDriveUrl || details?.googleDriveUrl,
        supabasePdfUrl: res?.supabasePdfUrl || details?.supabasePdfUrl,
        pdfUrl: res?.pdfUrl || details?.pdfUrl
      });
      const safeInvNo = String(details?.invoiceNo || "Invoice").replace(/[^a-zA-Z0-9_-]/g, "_");
      const filename = `Aaryan_Aqua_Invoice_${safeInvNo}.pdf`;
      return {
        blob: res?.blob || null,
        filename,
        pdfUrl: url
      };
    })().finally(() => {
      inFlightUploads.delete(key);
    });

    inFlightUploads.set(key, p);
    return p;
  }

  function closeModal() {
    const el = document.getElementById(MODAL_ID);
    if (el) el.remove();
  }

  function ensureStyles() {
    if (document.getElementById("native-wa-share-styles")) return;
    const style = document.createElement("style");
    style.id = "native-wa-share-styles";
    style.textContent = `
      #${MODAL_ID} { position: fixed; inset: 0; background: rgba(15,23,42,.72); backdrop-filter: blur(4px); z-index: 2147483646; display: flex; align-items: center; justify-content: center; padding: 12px; }
      #${MODAL_ID} .nws-card { background: #fff; color: #0f172a; width: 100%; max-width: 440px; max-height: calc(100dvh - 24px); overflow-y: auto; border-radius: 16px; box-shadow: 0 24px 48px rgba(15,23,42,.35); padding: 18px; font-family: inherit; }
      #${MODAL_ID} .nws-hdr { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 12px; }
      #${MODAL_ID} .nws-title { font-size: 16px; font-weight: 800; color: #0f172a; display: flex; align-items: center; gap: 8px; margin: 0; }
      #${MODAL_ID} .nws-close { border: 1px solid #e2e8f0; background: #f8fafc; color: #334155; width: 38px; height: 38px; border-radius: 10px; font-size: 18px; cursor: pointer; }
      #${MODAL_ID} .nws-meta { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 12px; font-size: 13px; margin-bottom: 12px; line-height: 1.5; }
      #${MODAL_ID} .nws-phone-wrap { margin-bottom: 12px; }
      #${MODAL_ID} .nws-phone-wrap label { display: block; font-size: 12px; font-weight: 700; color: #334155; margin-bottom: 4px; }
      #${MODAL_ID} .nws-phone-wrap input { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 10px; font-size: 16px; }
      #${MODAL_ID} .nws-status { font-size: 12px; font-weight: 600; color: #0369a1; background: #e0f2fe; border-radius: 8px; padding: 8px 10px; margin-bottom: 12px; display: none; }
      #${MODAL_ID} .nws-status.err { color: #991b1b; background: #fee2e2; }
      #${MODAL_ID} .nws-status.ok { color: #065f46; background: #d1fae5; }
      #${MODAL_ID} .nws-actions { display: grid; grid-template-columns: 1fr; gap: 8px; }
      #${MODAL_ID} .nws-btn { width: 100%; min-height: 44px; border-radius: 10px; border: 1px solid #e2e8f0; padding: 10px 14px; font-size: 14px; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; gap: 8px; }
      #${MODAL_ID} .nws-btn-primary { background: #16a34a; border-color: #16a34a; color: #fff; }
      #${MODAL_ID} .nws-btn-secondary { background: #0284c7; border-color: #0284c7; color: #fff; }
      #${MODAL_ID} .nws-btn-light { background: #f8fafc; color: #0f172a; }
      #${MODAL_ID} .nws-grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      #${MODAL_ID} .nws-note { font-size: 11px; color: #64748b; margin-top: 10px; line-height: 1.4; }
    `;
    document.head.appendChild(style);
  }

  function open(details) {
    if (!details) {
      toast("No invoice selected to share.", "warning");
      return;
    }
    ensureStyles();
    closeModal();

    const f = resolveInvoiceFields(details);
    let cachedBlob = null;
    let cachedFilename = `Aaryan_Aqua_Invoice_${f.invoiceNo.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`;
    let cachedPdfUrl = f.pdfUrl;

    const overlay = document.createElement("div");
    overlay.id = MODAL_ID;
    overlay.innerHTML = `
      <div class="nws-card" role="dialog" aria-modal="true" aria-label="Share Invoice on WhatsApp">
        <div class="nws-hdr">
          <h3 class="nws-title"><i class="fa-brands fa-whatsapp" style="color:#16a34a;font-size:20px;"></i> Share Invoice #${escapeHtml(f.invoiceNo)}</h3>
          <button type="button" class="nws-close" id="nws-close-btn" aria-label="Close">×</button>
        </div>
        <div class="nws-meta">
          <strong>${escapeHtml(f.customerName)}</strong><br>
          Date: ${escapeHtml(f.invoiceDate)} &nbsp;•&nbsp; Total: <strong>₹${escapeHtml(formatINR(f.total))}</strong><br>
          Paid: ₹${escapeHtml(formatINR(f.paid))} &nbsp;•&nbsp; Balance: <strong>₹${escapeHtml(formatINR(f.balance))}</strong>
        </div>
        <div class="nws-phone-wrap">
          <label for="nws-phone-input">Customer WhatsApp Number</label>
          <input id="nws-phone-input" type="tel" inputmode="tel" placeholder="10-digit mobile number" value="${escapeHtml(f.rawPhone || f.phone)}">
        </div>
        <div class="nws-status" id="nws-status"></div>
        <div class="nws-actions">
          <button type="button" class="nws-btn nws-btn-primary" id="nws-open-wa-btn">
            <i class="fa-brands fa-whatsapp"></i> Open WhatsApp with Invoice Link
          </button>
          <button type="button" class="nws-btn nws-btn-secondary" id="nws-share-pdf-btn">
            <i class="fa-solid fa-file-pdf"></i> Share Invoice PDF
          </button>
          <div class="nws-grid2">
            <button type="button" class="nws-btn nws-btn-light" id="nws-download-btn">
              <i class="fa-solid fa-download"></i> Download PDF
            </button>
            <button type="button" class="nws-btn nws-btn-light" id="nws-copy-btn">
              <i class="fa-regular fa-copy"></i> Copy Message
            </button>
          </div>
        </div>
        <div class="nws-note">
          Uses your device's normal WhatsApp app. You will review the message and press <strong>Send</strong> yourself.
        </div>
      </div>
    `;
    overlay.addEventListener("click", (e) => { if (e.target === overlay) closeModal(); });
    document.body.appendChild(overlay);

    const statusEl = document.getElementById("nws-status");
    const phoneInput = document.getElementById("nws-phone-input");
    const openWaBtn = document.getElementById("nws-open-wa-btn");
    const setStatus = (msg, kind) => {
      if (!statusEl) return;
      statusEl.style.display = msg ? "block" : "none";
      statusEl.className = "nws-status" + (kind ? " " + kind : "");
      statusEl.textContent = msg || "";
    };
    const setOpenWaState = (state) => {
      if (!openWaBtn) return;
      if (state === "preparing") {
        openWaBtn.disabled = true;
        openWaBtn.style.opacity = "0.7";
        openWaBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Preparing Invoice PDF...`;
      } else if (state === "no-link") {
        openWaBtn.disabled = false;
        openWaBtn.style.opacity = "1";
        openWaBtn.innerHTML = `<i class="fa-brands fa-whatsapp"></i> Send Message Without Invoice Link`;
      } else {
        openWaBtn.disabled = false;
        openWaBtn.style.opacity = "1";
        openWaBtn.innerHTML = `<i class="fa-brands fa-whatsapp"></i> Open WhatsApp with Invoice Link`;
      }
    };

    if (!f.phone) {
      setStatus("Customer phone number is missing. Please enter a valid mobile number.", "err");
    } else if (cachedPdfUrl) {
      setStatus("Invoice link ready.", "ok");
    }

    document.getElementById("nws-close-btn").onclick = closeModal;

    // Option 1: Open WhatsApp with Invoice Link (synchronous -> zero popup block)
    openWaBtn.onclick = () => {
      const phone = normalizeWhatsAppPhone(phoneInput ? phoneInput.value : f.phone);
      if (!phone) {
        setStatus("Customer phone number is missing or invalid.", "err");
        if (phoneInput) phoneInput.focus();
        return;
      }
      const msg = buildInvoiceWhatsAppMessage(details, cachedPdfUrl);
      const waUrl = buildWhatsAppUrl(phone, msg);
      const win = window.open(waUrl, "_blank");
      if (!win) window.location.href = waUrl;
      setStatus("WhatsApp opened. Please review and send your message.", "ok");
    };

    // Option 2: Native PDF File Sharing (Web Share API)
    // Uses pre-prepared cachedBlob directly inside user gesture when available
    document.getElementById("nws-share-pdf-btn").onclick = async () => {
      const invokeShare = async (blob, filename) => {
        const file = new File([blob], filename, { type: "application/pdf" });
        const canShareFiles = typeof navigator !== "undefined" && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
        if (!canShareFiles || typeof navigator.share !== "function") {
          setStatus("PDF sharing is unavailable on this device. Use Download PDF or Open WhatsApp with Invoice Link.", "err");
          return;
        }
        await navigator.share({
          title: filename,
          text: buildInvoiceWhatsAppMessage(details, cachedPdfUrl),
          files: [file]
        });
        setStatus("Share menu closed. Review and send in WhatsApp if selected.", "ok");
      };
      try {
        if (cachedBlob) {
          await invokeShare(cachedBlob, cachedFilename);
          return;
        }
        const pdfRes = await ensurePdfBlob(details, (m) => setStatus(m, ""));
        cachedBlob = pdfRes.blob;
        cachedFilename = pdfRes.filename;
        if (pdfRes.pdfUrl) cachedPdfUrl = pdfRes.pdfUrl;
        if (!cachedBlob) {
          setStatus("Unable to prepare PDF. Please try Download PDF.", "err");
          return;
        }
        await invokeShare(cachedBlob, cachedFilename);
      } catch (err) {
        if (err && err.name === "AbortError") {
          setStatus("Share cancelled.", "");
          return;
        }
        setStatus("Unable to share PDF on this device. Use Download PDF or Copy Message.", "err");
      }
    };

    // Option 3: Download PDF locally
    document.getElementById("nws-download-btn").onclick = async () => {
      try {
        if (!cachedBlob) {
          const pdfRes = await ensurePdfBlob(details, (m) => setStatus(m, ""));
          cachedBlob = pdfRes.blob;
          cachedFilename = pdfRes.filename;
          if (pdfRes.pdfUrl) cachedPdfUrl = pdfRes.pdfUrl;
        }
        if (!cachedBlob) {
          setStatus("Unable to generate PDF.", "err");
          return;
        }
        const url = URL.createObjectURL(cachedBlob);
        const a = document.createElement("a");
        a.href = url;
        a.download = cachedFilename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1500);
        setStatus("PDF downloaded: " + cachedFilename, "ok");
      } catch (_) {
        setStatus("Unable to download invoice PDF.", "err");
      }
    };

    // Option 4: Copy Message
    document.getElementById("nws-copy-btn").onclick = async () => {
      const msg = buildInvoiceWhatsAppMessage(details, cachedPdfUrl);
      try {
        await navigator.clipboard.writeText(msg);
        setStatus("Message copied to clipboard.", "ok");
      } catch (_) {
        prompt("Copy invoice message:", msg);
      }
    };

    // Prepare PDF + Drive/Supabase link (prevents race condition & ensures navigator.share runs on user tap)
    if (typeof window.generateInvoicePdfBlob === "function") {
      if (!cachedPdfUrl) {
        setOpenWaState("preparing");
        setStatus("Preparing Invoice PDF...", "");
      }
      ensurePdfBlob(details).then((res) => {
        if (res.blob) cachedBlob = res.blob;
        if (res.filename) cachedFilename = res.filename;
        if (res.pdfUrl) {
          cachedPdfUrl = res.pdfUrl;
          setOpenWaState("ready");
          setStatus("Invoice link ready.", "ok");
        } else if (!cachedPdfUrl) {
          setOpenWaState("no-link");
          setStatus("Unable to upload invoice. Use Share PDF, Download PDF, or Send Message Without Invoice Link.", "err");
        }
      }).catch(() => {
        if (!cachedPdfUrl) {
          setOpenWaState("no-link");
          setStatus("Unable to upload invoice. Use Share PDF, Download PDF, or Send Message Without Invoice Link.", "err");
        }
      });
    } else if (!cachedPdfUrl) {
      setOpenWaState("no-link");
    }
  }

  const api = {
    open,
    close: closeModal,
    normalizeWhatsAppPhone,
    buildInvoiceWhatsAppMessage,
    buildWhatsAppUrl,
    resolveInvoiceFields,
    pickPreferredPdfUrl,
    isUrlExpired,
    isSafeHttpsUrl
  };

  if (typeof window !== "undefined") window.NativeWhatsAppShare = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
