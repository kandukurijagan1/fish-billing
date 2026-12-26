/**
 * ============================================================================
 * AARYAN AQUA BILLING SYSTEM - GOOGLE APPS SCRIPT SECURE BACKEND (v5.0 PROD)
 * 100% Google Cloud Services Architecture: Google Apps Script + Google Sheets + Google Drive
 * 
 * NOTE: For production deployment:
 * 1. Open your master spreadsheet in Google Sheets -> Extensions -> Apps Script.
 * 2. Paste this Code.gs content.
 * 3. Go to Project Settings -> Script Properties and set:
 *    - MASTER_SPREADSHEET_ID = <your Google Sheet ID>
 *    - API_SECRET_KEY = <your chosen API token>
 * 4. Deploy -> New deployment -> Web app -> Execute as: Me -> Who has access: Anyone.
 * ============================================================================
 */


// ============================================================================
// MODULE 1: AUTHENTICATION & SECURITY
// ============================================================================
/**
 * ============================================================================
 * AuthService.gs - Google Apps Script Security & Authentication Module
 * ============================================================================
 */

function getApiSecretKey() {
  var props = PropertiesService.getScriptProperties();
  // Never provide a fallback key: a fallback becomes public when the app ships.
  return props.getProperty("API_SECRET_KEY");
}

// AUTHORIZED_USERS_JSON: [{"email":"owner@example.com","role":"admin"}]
// AUTHORIZED_USERS (comma-separated) remains supported during migration.
function getAuthorizedUsers() {
  var props = PropertiesService.getScriptProperties();
  var raw = String(props.getProperty("AUTHORIZED_USERS_JSON") || "").trim();
  var users = [];
  if (raw) {
    try { users = JSON.parse(raw); } catch (e) { throw new Error("AUTHORIZED_USERS_JSON must be valid JSON."); }
  } else {
    users = String(props.getProperty("AUTHORIZED_USERS") || "").split(",").map(function(email) {
      return { email: email.trim(), role: "cashier" };
    });
  }
  return users.filter(function(user) {
    return user && typeof user.email === "string" && user.email.indexOf("@") > 0;
  }).map(function(user) {
    return { email: user.email.trim().toLowerCase(), role: String(user.role || "cashier").trim().toLowerCase() };
  });
}

function findAuthorizedUser(email) {
  var normalized = String(email || "").trim().toLowerCase();
  var users = getAuthorizedUsers();
  for (var i = 0; i < users.length; i++) if (users[i].email === normalized) return users[i];
  return null;
}

function allowOtpRequest(email) {
  var cache = CacheService.getScriptCache();
  var key = "otp_attempts_" + Utilities.base64EncodeWebSafe(email).slice(0, 80);
  var count = parseInt(cache.get(key) || "0", 10);
  if (count >= 5) return false;
  cache.put(key, String(count + 1), 15 * 60);
  return true;
}

function allowOtpVerifyAttempt(email) {
  var cache = CacheService.getScriptCache();
  var key = "otp_verify_fails_" + Utilities.base64EncodeWebSafe(email).slice(0, 80);
  var count = parseInt(cache.get(key) || "0", 10);
  return count < 5;
}

function recordOtpVerifyFailure(email) {
  var cache = CacheService.getScriptCache();
  var key = "otp_verify_fails_" + Utilities.base64EncodeWebSafe(email).slice(0, 80);
  var count = parseInt(cache.get(key) || "0", 10) + 1;
  cache.put(key, String(count), 15 * 60);
  if (count >= 5) {
    try {
      PropertiesService.getScriptProperties().deleteProperty("AUTH_OTP_" + email);
      PropertiesService.getScriptProperties().deleteProperty("AUTH_OTP_EXP_" + email);
    } catch (_) {}
  }
}

function clearOtpVerifyFailures(email) {
  try {
    var cache = CacheService.getScriptCache();
    cache.remove("otp_verify_fails_" + Utilities.base64EncodeWebSafe(email).slice(0, 80));
  } catch (_) {}
}

function escapeHtmlGs(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  var result = 0;
  for (var i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function extractRequestToken(e, data) {
  var token = "";
  
  // 1. Check query parameter ?token=... or ?apiKey=... or ?auth=...
  if (e && e.parameter) {
    if (e.parameter.token) token = e.parameter.token;
    else if (e.parameter.apiKey) token = e.parameter.apiKey;
    else if (e.parameter.auth) token = e.parameter.auth;
  }
  
  // 2. Check JSON payload { auth: "...", token: "...", apiKey: "..." }
  if (!token && data && typeof data === 'object') {
    if (data.token) token = data.token;
    else if (data.apiKey) token = data.apiKey;
    else if (data.auth) token = data.auth;
  }
  
  return String(token || "").trim();
}

function verifySupabaseStaffJwt(jwtToken) {
  var token = String(jwtToken || "").trim();
  if (!token || token.split(".").length !== 3) {
    return { ok: false, error: "Unauthorized: Invalid Supabase session token." };
  }
  var props = PropertiesService.getScriptProperties();
  var sbUrl = String(props.getProperty("SUPABASE_URL") || "").trim().replace(/\/+$/, "");
  var sbPub = String(props.getProperty("SUPABASE_PUBLISHABLE_KEY") || "").trim();
  if (!sbUrl || !sbPub) {
    return { ok: false, error: "Server configuration error: SUPABASE_URL / SUPABASE_PUBLISHABLE_KEY missing in Script Properties." };
  }
  try {
    var userRes = UrlFetchApp.fetch(sbUrl + "/auth/v1/user", {
      method: "get",
      headers: {
        "apikey": sbPub,
        "Authorization": "Bearer " + token,
        "Accept": "application/json"
      },
      muteHttpExceptions: true
    });
    if (userRes.getResponseCode() !== 200) {
      return { ok: false, error: "Unauthorized: Supabase session expired or invalid. Please sign out and sign in again." };
    }
    var user = JSON.parse(userRes.getContentText() || "{}");
    var email = String(user.email || "").trim().toLowerCase();
    if (!email || user.is_anonymous === true) {
      return { ok: false, error: "Unauthorized: Verified non-anonymous staff account required." };
    }

    var allowRes = UrlFetchApp.fetch(
      sbUrl + "/rest/v1/authorized_users?select=email,role,is_active&email=eq." + encodeURIComponent(email),
      {
        method: "get",
        headers: {
          "apikey": sbPub,
          "Authorization": "Bearer " + token,
          "Accept": "application/json"
        },
        muteHttpExceptions: true
      }
    );
    if (allowRes.getResponseCode() !== 200) {
      return { ok: false, error: "Unauthorized: Could not verify account permissions in Supabase." };
    }
    var rows = JSON.parse(allowRes.getContentText() || "[]");
    var row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    var allowedRoles = ["super_admin", "admin", "cashier", "operator"];
    if (!row || row.is_active !== true || allowedRoles.indexOf(String(row.role || "")) === -1) {
      return { ok: false, error: "Unauthorized: Account '" + email + "' does not have active staff/admin backup access." };
    }
    return { ok: true, user: email, role: row.role, method: "supabase_jwt" };
  } catch (err) {
    Logger.log("verifySupabaseStaffJwt error: " + err.message);
    return { ok: false, error: "Unauthorized: Supabase JWT verification error (" + err.message + ")." };
  }
}

function authenticateRequest(e, data) {
  // 1. Preferred zero-shared-secret path: verify the caller's live Supabase Auth JWT
  var sbJwt = "";
  if (data && typeof data === "object") {
    sbJwt = data.supabaseToken || data.jwt || "";
  }
  if (!sbJwt && e && e.parameter) {
    sbJwt = e.parameter.supabaseToken || e.parameter.jwt || "";
  }
  if (sbJwt) {
    return verifySupabaseStaffJwt(sbJwt);
  }

  // 2. Legacy server/CLI path: constant-time API_SECRET_KEY verification
  var expectedKey = getApiSecretKey();
  var providedToken = extractRequestToken(e, data);

  if (!expectedKey) {
    return { 
      ok: false, 
      error: "Server configuration error: 'API_SECRET_KEY' is not configured in Google Apps Script Project Settings -> Script Properties." 
    };
  }

  if (!providedToken) {
    return { 
      ok: false, 
      error: "Unauthorized: Authentication required. Please sign in with Google or provide a valid API token." 
    };
  }

  if (!constantTimeEquals(providedToken, expectedKey)) {
    return { 
      ok: false, 
      error: "Unauthorized: Invalid API authentication token." 
    };
  }

  return { ok: true, user: "Authorized_Admin_User" };
}


// ============================================================================
// MODULE 2: VALIDATION & FINANCIAL ENGINE
// ============================================================================
/**
 * ============================================================================
 * ValidationService.gs - Strict Server-Side Validation & Financial Calculations
 * ============================================================================
 */

function roundToTwo(num) {
  return Math.round((Number(num) || 0) * 100) / 100;
}

function validateAndComputeInvoice(invoiceData, existingInvoices) {
  if (!invoiceData || typeof invoiceData !== 'object') {
    return { valid: false, error: "Invalid invoice payload: Object required" };
  }

  var d = (invoiceData.details && typeof invoiceData.details === 'object') ? invoiceData.details : invoiceData;

  // 1. Validate Customer Information
  var buyer = invoiceData.buyer || d.buyer || {};
  var customerName = String(buyer.name || invoiceData.customerName || d.customerName || "").trim();
  if (!customerName) {
    return { valid: false, error: "Validation failed: Customer/Party name is required" };
  }

  // 2. Validate Items Array
  var items = invoiceData.items || d.items || [];
  if (!Array.isArray(items) || items.length === 0) {
    return { valid: false, error: "Validation failed: Invoice must contain at least one line item" };
  }

  var sellerStateCode = String(invoiceData.supplyStateCode || "37").trim();
  var buyerStateCode = String((buyer && buyer.stateCode) || invoiceData.buyerStateCode || "37").trim();
  var isLocal = sellerStateCode === buyerStateCode;

  var computedItems = [];
  var taxableSubtotal = 0;
  var totalCgst = 0;
  var totalSgst = 0;
  var totalIgst = 0;

  for (var i = 0; i < items.length; i++) {
    var itm = items[i];
    if (!itm || typeof itm !== 'object') {
      return { valid: false, error: "Validation failed: Line item #" + (i + 1) + " is invalid" };
    }

    var desc = String(itm.description || itm.name || "").trim();
    if (!desc) {
      return { valid: false, error: "Validation failed: Line item #" + (i + 1) + " must have a description or product name" };
    }

    var qty = Number(itm.quantity !== undefined ? itm.quantity : (itm.qty !== undefined ? itm.qty : 0));
    if (isNaN(qty) || qty <= 0) {
      return { valid: false, error: "Validation failed: Quantity for '" + desc + "' must be a positive number greater than zero" };
    }

    var rate = Number(itm.rate !== undefined ? itm.rate : (itm.price !== undefined ? itm.price : 0));
    if (isNaN(rate) || rate < 0) {
      return { valid: false, error: "Validation failed: Rate/Price for '" + desc + "' cannot be negative" };
    }

    var discount = Number(itm.discount || 0);
    if (isNaN(discount) || discount < 0 || discount > 100) {
      return { valid: false, error: "Validation failed: Discount for '" + desc + "' must be between 0% and 100%" };
    }

    var taxRate = Number(itm.taxRate !== undefined ? itm.taxRate : (itm.gst !== undefined ? itm.gst : 0));
    if (isNaN(taxRate) || taxRate < 0 || taxRate > 100) {
      return { valid: false, error: "Validation failed: Tax/GST rate for '" + desc + "' must be between 0% and 100%" };
    }

    // Line item financial calculation
    var lineGross = roundToTwo(qty * rate);
    var lineDiscountAmt = roundToTwo(lineGross * (discount / 100));
    var lineTaxable = roundToTwo(lineGross - lineDiscountAmt);
    taxableSubtotal += lineTaxable;

    // GST calculation
    var lineGstAmt = roundToTwo(lineTaxable * (taxRate / 100));
    var lineCgst = 0;
    var lineSgst = 0;
    var lineIgst = 0;

    if (isLocal) {
      lineCgst = roundToTwo(lineGstAmt / 2);
      lineSgst = roundToTwo(lineGstAmt - lineCgst);
      totalCgst += lineCgst;
      totalSgst += lineSgst;
    } else {
      lineIgst = lineGstAmt;
      totalIgst += lineIgst;
    }

    var lineTotal = roundToTwo(lineTaxable + lineGstAmt);

    computedItems.push({
      id: itm.id || ("item_" + (i + 1)),
      productId: itm.productId || itm.id || "",
      description: desc,
      hsn: String(itm.hsn || ""),
      quantity: qty,
      unit: String(itm.unit || "NOS"),
      rate: rate,
      discount: discount,
      taxRate: taxRate,
      amount: lineTaxable,
      cgst: lineCgst,
      sgst: lineSgst,
      igst: lineIgst,
      total: lineTotal
    });
  }

  taxableSubtotal = roundToTwo(taxableSubtotal);
  totalCgst = roundToTwo(totalCgst);
  totalSgst = roundToTwo(totalSgst);
  totalIgst = roundToTwo(totalIgst);

  var totalTax = roundToTwo(totalCgst + totalSgst + totalIgst);
  var rawTotal = roundToTwo(taxableSubtotal + totalTax);
  var grandTotal = Math.round(rawTotal);
  var roundOff = roundToTwo(grandTotal - rawTotal);

  // 3. Validate Payments
  var paymentStatus = String(invoiceData.paymentStatus || (invoiceData.details && invoiceData.details.paymentStatus) || "Paid").trim();
  var inputPaid = Number(invoiceData.paidAmount !== undefined ? invoiceData.paidAmount : (invoiceData.details && invoiceData.details.paidAmount !== undefined ? invoiceData.details.paidAmount : (paymentStatus === 'Paid' ? grandTotal : 0)));
  
  if (isNaN(inputPaid) || inputPaid < 0) {
    return { valid: false, error: "Validation failed: Paid amount cannot be negative" };
  }

  var paidAmount = roundToTwo(inputPaid);
  if (paymentStatus.toLowerCase() === "paid") {
    paidAmount = grandTotal;
  }
  var balanceDue = roundToTwo(Math.max(0, grandTotal - paidAmount));

  // 4. Validate Invoice Number Uniqueness
  var invNo = String(invoiceData.invoiceNo || (invoiceData.details && invoiceData.details.invoiceNo) || "").trim();
  var invId = String(invoiceData.id || "").trim();

  if (existingInvoices && Array.isArray(existingInvoices) && invNo) {
    for (var k = 0; k < existingInvoices.length; k++) {
      var existing = existingInvoices[k];
      var existingNo = String(existing.invoiceNo || (existing.details && existing.details.invoiceNo) || "").trim();
      var existingId = String(existing.id || "").trim();

      // If matching invoiceNo but different ID -> Duplicate invoice number!
      if (existingNo === invNo && existingId && invId && existingId !== invId) {
        return { 
          valid: false, 
          error: "Validation failed: Invoice #" + invNo + " already exists. Duplicate invoice numbers are strictly rejected." 
        };
      }
    }
  }

  return {
    valid: true,
    computed: {
      invoiceNo: invNo,
      id: invId || ("inv_" + Date.now()),
      invoiceDate: invoiceData.invoiceDate || Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Kolkata", "yyyy-MM-dd"),
      customerName: customerName,
      taxableSubtotal: taxableSubtotal,
      cgst: totalCgst,
      sgst: totalSgst,
      igst: totalIgst,
      totalTax: totalTax,
      roundOff: roundOff,
      total: grandTotal,
      paidAmount: paidAmount,
      balanceDue: balanceDue,
      paymentStatus: balanceDue <= 0 ? "Paid" : (paidAmount > 0 ? "Partial" : "Unpaid"),
      items: computedItems
    }
  };
}


// ============================================================================
// MODULE 3: PRIVATE GOOGLE DRIVE STORAGE
// ============================================================================
/**
 * ============================================================================
 * DriveService.gs - Secure Google Drive Document & PDF Storage Engine
 * ============================================================================
 */

var ROOT_FOLDER_NAME = "Aaryan_Aqua_Billing_Data";
var INVOICES_FOLDER_NAME = "Aaryan_Aqua_Invoices";
var MAX_PDF_SIZE_BYTES = 15 * 1024 * 1024; // 15MB max

function getRootFolder() {
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty("ROOT_FOLDER_ID");
  if (folderId) {
    try {
      var existing = DriveApp.getFolderById(folderId);
      if (existing && !existing.isTrashed()) return existing;
    } catch (e) {}
  }

  var folders = DriveApp.getFoldersByName(ROOT_FOLDER_NAME);
  if (folders.hasNext()) {
    var f = folders.next();
    try { props.setProperty("ROOT_FOLDER_ID", f.getId()); } catch (e) {}
    return f;
  }

  var newFolder = DriveApp.createFolder(ROOT_FOLDER_NAME);
  try { props.setProperty("ROOT_FOLDER_ID", newFolder.getId()); } catch (e) {}
  return newFolder;
}

function getInvoicesFolder() {
  var props = PropertiesService.getScriptProperties();
  var folderId = props.getProperty("INVOICES_FOLDER_ID");
  if (folderId) {
    try {
      var existing = DriveApp.getFolderById(folderId);
      if (existing && !existing.isTrashed()) return existing;
    } catch (e) {}
  }

  var root = getRootFolder();
  var folders = root.getFoldersByName(INVOICES_FOLDER_NAME);
  var invFolder = null;
  if (folders.hasNext()) {
    invFolder = folders.next();
  } else {
    invFolder = root.createFolder(INVOICES_FOLDER_NAME);
  }

  // Enforce Privacy: Ensure folder is NOT public
  try {
    invFolder.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
  } catch (e) {}

  try { props.setProperty("INVOICES_FOLDER_ID", invFolder.getId()); } catch (e) {}
  return invFolder;
}

function saveInvoicePdfSecure(data) {
  if (!data || typeof data !== 'object') {
    return { ok: false, error: "Upload failed: Missing payload" };
  }

  var pdfBase64 = data.pdfBase64;
  if (!pdfBase64) {
    return { ok: false, error: "Upload failed: Missing pdfBase64 payload" };
  }

  // 1. Sanitize Filename
  var invNo = String(data.invoiceNo || "").trim();
  var rawFilename = String(data.filename || ("Invoice_" + (invNo || Date.now()) + ".pdf")).trim();
  var safeFilename = rawFilename.replace(/[^a-zA-Z0-9_\.-]/g, "_");
  if (!safeFilename.toLowerCase().endsWith(".pdf")) safeFilename += ".pdf";

  // 2. Validate Base64 Payload & PDF Header
  var cleanBase64 = pdfBase64.replace(/^data:application\/pdf;base64,/, "").replace(/\s/g, '');
  if (cleanBase64.length > (MAX_PDF_SIZE_BYTES * 1.37)) {
    return { ok: false, error: "Upload rejected: File size exceeds 15MB limit" };
  }

  var decodedBytes = null;
  try {
    decodedBytes = Utilities.base64Decode(cleanBase64);
  } catch (e) {
    return { ok: false, error: "Upload rejected: Invalid base64 encoding" };
  }

  if (!decodedBytes || decodedBytes.length === 0) {
    return { ok: false, error: "Upload rejected: Empty PDF content" };
  }

  // 3. Verify PDF Magic Bytes (%PDF)
  var isPdf = false;
  if (decodedBytes.length >= 4) {
    // 0x25 = %, 0x50 = P, 0x44 = D, 0x46 = F
    if (decodedBytes[0] === 37 && decodedBytes[1] === 80 && decodedBytes[2] === 68 && decodedBytes[3] === 70) {
      isPdf = true;
    }
  }

  if (!isPdf && !pdfBase64.startsWith("data:application/pdf")) {
    return { ok: false, error: "Upload rejected: File is not a valid PDF document" };
  }

  var blob = Utilities.newBlob(decodedBytes, "application/pdf", safeFilename);
  var invFolder = getInvoicesFolder();

  // Trash existing file with exact same name to keep archive clean
  var existingFiles = invFolder.getFilesByName(safeFilename);
  while (existingFiles.hasNext()) {
    try { existingFiles.next().setTrashed(true); } catch (e) {}
  }

  var file = invFolder.createFile(blob);
  
  // File Access: Allow view access with link for customers and billing operators
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (e) {}

  var fileId = file.getId();
  var viewUrl = "https://drive.google.com/file/d/" + fileId + "/view";

  return {
    ok: true,
    fileId: fileId,
    filename: safeFilename,
    url: viewUrl,
    pdfUrl: viewUrl,
    invoiceNo: invNo
  };
}


// ============================================================================
// MODULE 4: GOOGLE SHEETS AUTHORITATIVE STORAGE
// ============================================================================
/**
 * ============================================================================
 * SpreadsheetService.gs - Authoritative Data Store Engine using Google Sheets
 * ============================================================================
 */

var SPREADSHEET_NAME = "Aaryan_Aqua_Live_Master_Sheet";

function getMasterSpreadsheetId() {
  var props = PropertiesService.getScriptProperties();
  return props.getProperty("MASTER_SPREADSHEET_ID");
}

function getMasterSpreadsheet() {
  var ss = null;
  var sheetId = getMasterSpreadsheetId();
  if (sheetId) {
    try {
      ss = SpreadsheetApp.openById(sheetId);
    } catch (e) {
      Logger.log("Could not open spreadsheet by configured ID: " + e.message);
    }
  }

  if (!ss) {
    var root = getRootFolder();
    var files = root.getFilesByName(SPREADSHEET_NAME);
    if (files.hasNext()) {
      ss = SpreadsheetApp.open(files.next());
    } else {
      ss = SpreadsheetApp.create(SPREADSHEET_NAME);
      var ssFile = DriveApp.getFileById(ss.getId());
      root.addFile(ssFile);
      DriveApp.getRootFolder().removeFile(ssFile);
    }
    try {
      PropertiesService.getScriptProperties().setProperty("MASTER_SPREADSHEET_ID", ss.getId());
    } catch (pe) {}
  }

  // Only run setupSpreadsheetTabs if Invoices sheet is missing
  if (!ss.getSheetByName("Invoices")) {
    setupSpreadsheetTabs(ss);
  }
  return ss;
}

function setupSpreadsheetTabs(ss) {
  if (!ss) ss = getMasterSpreadsheet();

  var invoiceHeaders = [
    "Invoice No", "Date", "Customer Name", "Items Count", "Total (₹)", 
    "Payment Status", "Payment Mode", "Paid (₹)", "Balance (₹)", 
    "Buyer Order No", "Transport", "Destination", "PDF Link", "Last Updated", "Invoice Data JSON"
  ];

  var inventoryHeaders = [
    "Product ID", "Product Description", "HSN Code", "Pack Size", 
    "Unit", "Base Rate (₹)", "Discount (%)", "Price After Disc (₹)", "Stock Qty", "Total Value (₹)", "Status"
  ];

  var customerHeaders = [
    "Party ID", "Customer / Party Name", "Type", "GSTIN / UIN", 
    "Phone Number", "State", "State Code", "Full Address"
  ];

  var settingsHeaders = ["Setting Key", "Setting Value JSON", "Last Updated"];
  var auditHeaders = ["Timestamp", "Action", "User / Client", "Record ID", "Status", "Details"];

  ensureSheetWithHeaders(ss, "Invoices", invoiceHeaders, "#1a73e8");
  ensureSheetWithHeaders(ss, "Inventory", inventoryHeaders, "#0d9488");
  ensureSheetWithHeaders(ss, "Customers", customerHeaders, "#7c3aed");
  ensureSheetWithHeaders(ss, "Settings", settingsHeaders, "#ea580c");
  ensureSheetWithHeaders(ss, "Audit_Logs", auditHeaders, "#475569");

  var sheet1 = ss.getSheetByName("Sheet1");
  if (sheet1 && ss.getSheets().length > 1) {
    try { ss.deleteSheet(sheet1); } catch (e) {}
  }
}

function ensureSheetWithHeaders(ss, sheetName, headers, headerColor) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
  }

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    var headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setBackground(headerColor || "#1a73e8");
    headerRange.setFontColor("#ffffff");
    headerRange.setFontWeight("bold");
    headerRange.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);

    for (var i = 1; i <= headers.length; i++) {
      sheet.setColumnWidth(i, 150);
    }
  }
  return sheet;
}

// --- INVOICES CRUD FROM AUTHORITATIVE GOOGLE SHEET ---

function readInvoicesFromSheet(ss) {
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Invoices");
  if (!sheet || sheet.getLastRow() < 2) return [];

  var lastRow = sheet.getLastRow();
  var numCols = sheet.getLastColumn() || 15;
  var values = sheet.getRange(2, 1, lastRow - 1, numCols).getValues();
  var invoices = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var invNo = String(row[0] || "").trim();
    if (!invNo) continue;

    var rawJson = "";
    var invObj = null;

    // Dynamically search for JSON payload from right to left to survive manual column insertions!
    for (var colIdx = row.length - 1; colIdx >= 0; colIdx--) {
      var cellVal = String(row[colIdx] || "").trim();
      if (cellVal.startsWith("{") || cellVal.startsWith("[")) {
        if (cellVal.indexOf('"id"') !== -1 || cellVal.indexOf('"invoiceNo"') !== -1) {
          rawJson = cellVal;
          break;
        }
      }
    }

    if (rawJson) {
      try {
        invObj = JSON.parse(rawJson);
      } catch (e) {}
    }

    if (!invObj) {
      invObj = {
        id: "inv_" + invNo,
        invoiceNo: invNo,
        invoiceDate: row[1] ? String(row[1]) : "",
        customerName: row[2] ? String(row[2]) : "",
        itemsCount: Number(row[3] || 1),
        total: Number(row[4] || 0),
        paymentStatus: row[5] ? String(row[5]) : "Paid",
        paymentMode: row[6] ? String(row[6]) : "Cash",
        paidAmount: Number(row[7] || 0),
        balanceDue: Number(row[8] || 0),
        buyerOrderNo: row[9] ? String(row[9]) : "",
        transportMode: row[10] ? String(row[10]) : "",
        destination: row[11] ? String(row[11]) : "",
        pdfUrl: row[12] ? String(row[12]) : "",
        updatedAt: row[13] ? String(row[13]) : ""
      };
      invObj.details = Object.assign({}, invObj);
    }

    invoices.push(invObj);
  }

  return invoices;
}

function writeInvoiceToSheet(inv, ss) {
  if (!inv) return;
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Invoices");
  if (!sheet) return;

  var invNo = String(inv.invoiceNo || (inv.details && inv.details.invoiceNo) || inv.id || "").trim();
  var invDate = inv.invoiceDate || (inv.details && inv.details.invoiceDate) || "";
  var custName = inv.customerName || (inv.details && inv.details.buyer ? inv.details.buyer.name : "") || "";
  var itemsCount = inv.itemsCount || (inv.details && inv.details.items ? inv.details.items.length : 0);
  var total = Number(inv.total || (inv.details && inv.details.total) || 0);

  var d = inv.details || {};
  var payStatus = d.paymentStatus || inv.paymentStatus || "Paid";
  var payMode = d.paymentMode || inv.paymentMode || "";
  var paidAmt = Number(d.paidAmount !== undefined ? d.paidAmount : (inv.paidAmount !== undefined ? inv.paidAmount : total));
  var balDue = Number(d.balanceDue !== undefined ? d.balanceDue : (inv.balanceDue !== undefined ? inv.balanceDue : (total - paidAmt)));
  var orderNo = d.buyerOrderNo || inv.buyerOrderNo || "";
  var transport = d.transportMode || inv.transportMode || "";
  var dest = d.destination || inv.destination || "";
  var lastUpdated = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Kolkata", "yyyy-MM-dd HH:mm:ss");
  var pdfUrl = inv.pdfUrl || d.pdfUrl || "";

  var fullJson = JSON.stringify(inv);
  var targetRow = -1;
  var lastRow = sheet.getLastRow();
  var numCols = sheet.getLastColumn() || 15;

  if (lastRow >= 2) {
    var idColVals = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var r = 0; r < idColVals.length; r++) {
      if (String(idColVals[r][0]).trim() === invNo) {
        targetRow = r + 2;
        break;
      }
    }
  }

  var headers = sheet.getRange(1, 1, 1, numCols).getValues()[0];
  var rowData = new Array(headers.length);
  for (var i = 0; i < rowData.length; i++) rowData[i] = "";

  for (var i = 0; i < headers.length; i++) {
    var h = String(headers[i]).trim().toLowerCase();
    if (h === "invoice no") rowData[i] = invNo;
    else if (h === "date") rowData[i] = invDate;
    else if (h.indexOf("customer") !== -1) rowData[i] = custName;
    else if (h.indexOf("items") !== -1) rowData[i] = itemsCount;
    else if (h.indexOf("taxable") !== -1) rowData[i] = Number(inv.taxableSubtotal !== undefined ? inv.taxableSubtotal : (d.taxableSubtotal !== undefined ? d.taxableSubtotal : total));
    else if (h === "total" || h === "total (₹)") rowData[i] = total;
    else if (h.indexOf("cgst") !== -1) rowData[i] = Number(inv.cgst !== undefined ? inv.cgst : (d.cgst || 0));
    else if (h.indexOf("sgst") !== -1) rowData[i] = Number(inv.sgst !== undefined ? inv.sgst : (d.sgst || 0));
    else if (h.indexOf("igst") !== -1) rowData[i] = Number(inv.igst !== undefined ? inv.igst : (d.igst || 0));
    else if (h.indexOf("grand total") !== -1) rowData[i] = total;
    else if (h.indexOf("paid") !== -1) rowData[i] = paidAmt;
    else if (h.indexOf("balance") !== -1) rowData[i] = balDue;
    else if (h.indexOf("status") !== -1) rowData[i] = payStatus;
    else if (h.indexOf("mode") !== -1) rowData[i] = payMode;
    else if (h.indexOf("order") !== -1) rowData[i] = orderNo;
    else if (h.indexOf("transport") !== -1) rowData[i] = transport;
    else if (h.indexOf("destination") !== -1) rowData[i] = dest;
    else if (h.indexOf("pdf") !== -1) rowData[i] = pdfUrl;
    else if (h.indexOf("last updated") !== -1) rowData[i] = lastUpdated;
    else if (h.indexOf("json") !== -1) rowData[i] = fullJson;
  }

  if (rowData.indexOf(fullJson) === -1) {
    rowData.push(fullJson);
  }

  if (targetRow > -1) {
    if (sheet.getMaxColumns() < rowData.length) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), rowData.length - sheet.getMaxColumns());
    }
    sheet.getRange(targetRow, 1, 1, rowData.length).setValues([rowData]);
  } else {
    sheet.appendRow(rowData);
  }
}

function deleteInvoiceFromSheet(delId, ss) {
  if (!delId) return false;
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Invoices");
  if (!sheet || sheet.getLastRow() < 2) return false;

  var lastRow = sheet.getLastRow();
  var numCols = sheet.getLastColumn() || 15;
  var values = sheet.getRange(2, 1, lastRow - 1, numCols).getValues();
  var targetStr = String(delId).trim().toLowerCase();
  var cleanTarget = targetStr.replace(/^#/, '').replace(/^inv_/, '');
  var numTarget = parseInt(cleanTarget, 10);
  var deletedAny = false;

  for (var r = values.length - 1; r >= 0; r--) {
    var row = values[r];
    var cellVal = String(row[0] || "").trim().toLowerCase();
    var cleanCell = cellVal.replace(/^#/, '').replace(/^inv_/, '');
    var numCell = parseInt(cleanCell, 10);
    
    var rawJson = "";
    for (var colIdx = row.length - 1; colIdx >= 0; colIdx--) {
      var cv = String(row[colIdx] || "").trim();
      if (cv.startsWith("{") || cv.startsWith("[")) {
        if (cv.indexOf('"id"') !== -1 || cv.indexOf('"invoiceNo"') !== -1) {
          rawJson = cv;
          break;
        }
      }
    }


    var match = false;
    if (cellVal === targetStr || cleanCell === cleanTarget) match = true;
    if (/^\d+$/.test(cleanTarget) && /^\d+$/.test(cleanCell) && !isNaN(numTarget) && !isNaN(numCell) && numTarget === numCell) match = true;
    if (cellVal === "inv_" + cleanTarget || (/^\d+$/.test(cleanTarget) && cellVal === "inv_" + numTarget)) match = true;

    // Check raw JSON payload in column 15
    if (!match && rawJson) {
      if (rawJson.indexOf(delId) !== -1 || rawJson.indexOf('"' + cleanTarget + '"') !== -1) {
        try {
          var j = JSON.parse(rawJson);
          if (j.id == delId || j.invoiceNo == delId || j.invoiceNo == cleanTarget) {
            match = true;
          }
        } catch(e) {}
      }
    }

    if (match) {
      sheet.deleteRow(r + 2);
      deletedAny = true;
    }
  }
  return deletedAny;
}

// --- INVENTORY CRUD FROM AUTHORITATIVE GOOGLE SHEET ---

function readInventoryFromSheet(ss) {
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Inventory");
  if (!sheet || sheet.getLastRow() < 2) return [];

  var lastRow = sheet.getLastRow();
  var values = sheet.getRange(2, 1, lastRow - 1, 11).getValues();
  var products = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var id = String(row[0] || "").trim();
    if (!id && !row[1]) continue;

    function safeNum(val) {
      if (val instanceof Date) return 0;
      var n = Number(val);
      if (isNaN(n) || n < -100000 || n > 10000000) return 0; // Heal massive epoch timestamp corruptions
      return n;
    }

    var sVal = safeNum(row[8]);
    var rVal = safeNum(row[5]);
    var dVal = safeNum(row[6]);
    var pVal = safeNum(row[7] || row[5]);
    var totVal = safeNum(row[9]);
    if (sVal === 0 && totVal > 0 && pVal > 0) {
      sVal = Math.round(totVal / pVal);
    }

    products.push({
      id: id || ("prod_" + (i + 1)),
      description: String(row[1] || ""),
      hsn: String(row[2] || ""),
      packSize: String(row[3] || ""),
      unit: String(row[4] || "NOS"),
      rate: rVal,
      discount: dVal,
      price: pVal,
      stock: sVal,
      totalValue: totVal > 0 ? totVal : Math.round(sVal * pVal * 100) / 100,
      status: sVal <= 0 ? "Out of Stock" : (sVal <= 5 ? "Low Stock" : "In Stock"),
      updatedAt: new Date().toISOString()
    });
  }
  return products;
}

function writeInventoryToSheet(products, ss) {
  if (!Array.isArray(products)) return;
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Inventory");
  if (!sheet) return;

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, 11).clearContent();
  }

  if (products.length === 0) return;

  var rows = products.map(function(p, idx) {
    var rate = Number(p.rate || 0);
    var disc = Number(p.discount || 0);
    var valAfterDisc = roundToTwo(Math.max(0, rate - (rate * disc / 100)));
    var stock = Number(p.stock || 0);
    if (isNaN(stock) || stock < -100000 || stock > 10000000) stock = 0; // Server-side healing of incoming corrupted data
    var totalVal = roundToTwo(stock * valAfterDisc);
    var status = stock <= 0 ? "Out of Stock" : (stock <= 5 ? "Low Stock" : "In Stock");
    return [
      p.id || ("prod_" + (idx + 1)),
      p.description || "",
      p.hsn || "",
      p.packSize || "",
      p.unit || "NOS",
      rate,
      disc,
      valAfterDisc,
      stock,
      totalVal,
      status
    ];
  });

  sheet.getRange(2, 1, rows.length, 11).setValues(rows);
}

// --- CUSTOMERS CRUD FROM AUTHORITATIVE GOOGLE SHEET ---

function readCustomersFromSheet(ss) {
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Customers");
  if (!sheet || sheet.getLastRow() < 2) return [];

  var lastRow = sheet.getLastRow();
  var values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
  var parties = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var id = String(row[0] || "").trim();
    if (!id && !row[1]) continue;

    parties.push({
      id: id || ("party_" + (i + 1)),
      name: String(row[1] || ""),
      type: String(row[2] || "buyer"),
      gstin: String(row[3] || ""),
      phone: String(row[4] || ""),
      state: String(row[5] || "Andhra Pradesh"),
      stateCode: String(row[6] || "37"),
      address: String(row[7] || "")
    });
  }
  return parties;
}

function writeCustomersToSheet(parties, ss) {
  if (!Array.isArray(parties)) return;
  if (!ss) ss = getMasterSpreadsheet();
  var sheet = ss.getSheetByName("Customers");
  if (!sheet) return;

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    sheet.getRange(2, 1, lastRow - 1, 8).clearContent();
  }

  if (parties.length === 0) return;

  var rows = parties.map(function(p, idx) {
    return [
      p.id || ("party_" + (idx + 1)),
      p.name || "",
      p.type || "buyer",
      p.gstin || "",
      p.phone || "",
      p.state || "Andhra Pradesh",
      p.stateCode || "37",
      p.address || ""
    ];
  });

  sheet.getRange(2, 1, rows.length, 8).setValues(rows);
}

// --- AUDIT LOGGING ---

function appendAuditLog(action, user, recordId, status, details, ss) {
  try {
    if (!ss) ss = getMasterSpreadsheet();
    var sheet = ss.getSheetByName("Audit_Logs");
    if (!sheet) return;

    var timestamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Kolkata", "yyyy-MM-dd HH:mm:ss");
    var row = [
      timestamp,
      String(action || ""),
      String(user || "System"),
      String(recordId || "—"),
      String(status || "SUCCESS"),
      String(details || "")
    ];
    sheet.appendRow(row);
  } catch (e) {
    Logger.log("Audit log failed: " + e.message);
  }
}


// ============================================================================
// MODULE 5: INVOICE & INVENTORY SERVICE (LOCKSERVICE CONCURRENCY)
// ============================================================================
/**
 * ============================================================================
 * InvoiceService.gs - Business Logic, Concurrency & Inventory Integration
 * ============================================================================
 */

function clearDatabaseCache() {
  try {
    var cache = CacheService.getScriptCache();
    var count = cache.get("db_chunks_count");
    var keys = ["latest_sync_hash", "db_chunks_count", "cache_sync_bundle"];
    if (count) {
      var n = parseInt(count, 10);
      for (var i = 0; i < n + 10; i++) {
        keys.push("db_chunk_" + i);
      }
    }
    cache.removeAll(keys);
  } catch (e) {}
}

function processSaveInvoice(invoiceData, user, ss) {
  if (!ss) ss = getMasterSpreadsheet();

  // 1. Concurrency Locking via LockService
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000); // Wait up to 30 seconds for lock
  } catch (lockErr) {
    return {
      ok: false,
      error: "Server busy: Could not acquire concurrency lock. Another transaction is in progress. Please retry."
    };
  }

  try {
    // 2. Read Authoritative State from Sheets
    var existingInvoices = readInvoicesFromSheet(ss);
    var inventory = readInventoryFromSheet(ss);

    // 3. Strict Server-Side Validation & Recalculation
    var valResult = validateAndComputeInvoice(invoiceData, existingInvoices);
    if (!valResult.valid) {
      return { ok: false, error: valResult.error };
    }

    var computed = valResult.computed;

    // 4. Concurrency Guard: Check if editing existing invoice strictly by ID
    var existingIdx = -1;
    if (computed.id) {
      for (var i = 0; i < existingInvoices.length; i++) {
        if (existingInvoices[i].id === computed.id) {
          existingIdx = i;
          break;
        }
      }
    }

    // Check if suggested invoiceNo is already occupied by a DIFFERENT invoice
    var isNumberCollision = false;
    if (computed.invoiceNo) {
      for (var k = 0; k < existingInvoices.length; k++) {
        if (String(existingInvoices[k].invoiceNo).trim() === String(computed.invoiceNo).trim()) {
          if (existingIdx === -1 || existingInvoices[k].id !== computed.id) {
            isNumberCollision = true;
            break;
          }
        }
      }
    }

    // Auto-Generate Next Sequential Invoice Number if empty OR if collided with concurrent user
    if (!computed.invoiceNo || (existingIdx === -1 && isNumberCollision)) {
      var maxNo = 0;
      for (var idx = 0; idx < existingInvoices.length; idx++) {
        var n = parseInt(String(existingInvoices[idx].invoiceNo).replace(/\D/g, ""), 10);
        if (!isNaN(n) && n > maxNo) maxNo = n;
      }
      computed.invoiceNo = String(maxNo + 1).padStart(4, "0");
    }

    // 5. Atomic Inventory Stock Adjustment
    // If editing existing invoice, first restore previous items

    if (existingIdx > -1) {
      var oldInv = existingInvoices[existingIdx];
      var oldItems = (oldInv.details && oldInv.details.items) || oldInv.items || [];
      for (var oi = 0; oi < oldItems.length; oi++) {
        var oldItm = oldItems[oi];
        var oldDesc = String(oldItm.description || oldItm.name || "").trim().toLowerCase();
        for (var p = 0; p < inventory.length; p++) {
          var prod = inventory[p];
          if ((prod.id && prod.id === oldItm.productId) || (prod.description && prod.description.trim().toLowerCase() === oldDesc)) {
            prod.stock = roundToTwo(Number(prod.stock || 0) + Number(oldItm.quantity || 0));
            break;
          }
        }
      }
    }

    // Deduct new items from inventory
    var updatedInventory = JSON.parse(JSON.stringify(inventory));
    for (var ni = 0; ni < computed.items.length; ni++) {
      var newItm = computed.items[ni];
      var newDesc = String(newItm.description || "").trim().toLowerCase();
      var foundProduct = null;

      for (var pi = 0; pi < updatedInventory.length; pi++) {
        var pr = updatedInventory[pi];
        if ((pr.id && pr.id === newItm.productId) || (pr.description && pr.description.trim().toLowerCase() === newDesc)) {
          foundProduct = pr;
          break;
        }
      }

      if (foundProduct) {
        var currentStock = Number(foundProduct.stock || 0);
        foundProduct.stock = roundToTwo(currentStock - Number(newItm.quantity || 0));
        foundProduct.status = foundProduct.stock <= 0 ? "Out of Stock" : (foundProduct.stock <= 5 ? "Low Stock" : "In Stock");
      }
    }

    // 6. Build Consolidated Full Invoice Record
    var fullInvoice = Object.assign({}, invoiceData, {
      id: computed.id,
      invoiceNo: computed.invoiceNo,
      invoiceDate: computed.invoiceDate,
      customerName: computed.customerName,
      itemsCount: computed.items.length,
      total: computed.total,
      paidAmount: computed.paidAmount,
      balanceDue: computed.balanceDue,
      paymentStatus: computed.paymentStatus,
      items: computed.items,
      taxableSubtotal: computed.taxableSubtotal,
      cgst: computed.cgst,
      sgst: computed.sgst,
      igst: computed.igst,
      totalTax: computed.totalTax,
      roundOff: computed.roundOff,
      updatedAt: Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Kolkata", "yyyy-MM-dd HH:mm:ss")
    });

    fullInvoice.details = Object.assign({}, fullInvoice);

    // 7. Write Authoritative Data to Sheets in Batches
    writeInvoiceToSheet(fullInvoice, ss);
    writeInventoryToSheet(updatedInventory, ss);

    // 8. Invalidate High-Speed Cache Bundle & Generate New Global Sync Hash
    var newHash = Utilities.getUuid().substr(0, 8) + "_" + Date.now();
    try {
      clearDatabaseCache();
    } catch (e) {}

    // 9. Audit Logging
    appendAuditLog("SAVE_INVOICE", user || "Admin", computed.invoiceNo, "SUCCESS", "Total: ₹" + computed.total + " | Paid: ₹" + computed.paidAmount + " | Items: " + computed.items.length, ss);

    return {
      ok: true,
      hash: newHash,
      invoice: fullInvoice,
      record: fullInvoice,
      serverTime: Date.now()
    };

  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

function processDeleteRecord(type, id, user, ss) {
  if (!ss) ss = getMasterSpreadsheet();

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
  } catch (lockErr) {
    return { ok: false, error: "Server busy: Could not acquire lock for deletion." };
  }

  try {
    if (type === "invoice") {
      var existingInvoices = readInvoicesFromSheet(ss);
      var targetInv = null;
      for (var i = 0; i < existingInvoices.length; i++) {
        if (existingInvoices[i].id === id || existingInvoices[i].invoiceNo === id) {
          targetInv = existingInvoices[i];
          break;
        }
      }

      // Restore inventory stock for deleted invoice
      if (targetInv) {
        var items = (targetInv.details && targetInv.details.items) || targetInv.items || [];
        var inventory = readInventoryFromSheet(ss);
        for (var j = 0; j < items.length; j++) {
          var itm = items[j];
          var desc = String(itm.description || itm.name || "").trim().toLowerCase();
          for (var p = 0; p < inventory.length; p++) {
            var prod = inventory[p];
            if ((prod.id && prod.id === itm.productId) || (prod.description && prod.description.trim().toLowerCase() === desc)) {
              prod.stock = roundToTwo(Number(prod.stock || 0) + Number(itm.quantity || 0));
              prod.status = prod.stock <= 0 ? "Out of Stock" : (prod.stock <= 5 ? "Low Stock" : "In Stock");
              break;
            }
          }
        }
        writeInventoryToSheet(inventory, ss);
      }

      var targetNo = targetInv ? (targetInv.invoiceNo || id) : id;
      deleteInvoiceFromSheet(targetNo, ss);
      deleteInvoiceFromSheet(id, ss);
      if (targetNo) {
        deleteInvoiceFromSheet(String(targetNo).replace(/^#/, ''), ss);
        var tNum = parseInt(String(targetNo).replace(/^#/, ''), 10);
        if (!isNaN(tNum)) deleteInvoiceFromSheet(String(tNum), ss);
      }
      if (id) {
        deleteInvoiceFromSheet(String(id).replace(/^inv_/, ''), ss);
        var idNum = parseInt(String(id).replace(/^inv_/, ''), 10);
        if (!isNaN(idNum)) deleteInvoiceFromSheet(String(idNum), ss);
      }

      try { clearDatabaseCache(); } catch (e) {}

      appendAuditLog("DELETE_INVOICE", user || "Admin", id, "SUCCESS", "Invoice deleted and inventory stock restored", ss);
      return { ok: true, deletedId: id, type: "invoice" };

    } else if (type === "product") {
      var inventoryProduct = readInventoryFromSheet(ss);
      var filtered = inventoryProduct.filter(function(p) { return p.id !== id; });
      writeInventoryToSheet(filtered, ss);
      try { clearDatabaseCache(); } catch (e) {}
      appendAuditLog("DELETE_PRODUCT", user || "Admin", id, "SUCCESS", "Product removed from inventory", ss);
      return { ok: true, deletedId: id, type: "product" };

    } else if (type === "party" || type === "customer") {
      var customers = readCustomersFromSheet(ss);
      var filteredC = customers.filter(function(c) { return c && c.id !== id && c.name !== id; });
      writeCustomersToSheet(filteredC, ss);
      try { clearDatabaseCache(); } catch (e) {}
      appendAuditLog("DELETE_CUSTOMER", user || "Admin", id, "SUCCESS", "Customer removed from parties database", ss);
      return { ok: true, deletedId: id, type: "party" };
    }

    return { ok: false, error: "Invalid record type: " + type };

  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}


// ============================================================================
// MODULE 6: API ROUTER & WEB APP ENTRY POINTS (doGet / doPost)
// ============================================================================
/**
 * ============================================================================
 * ApiRouter.gs - Action Allowlist, Security Filter & HTTP Dispatcher
 * ============================================================================
 */

var ALLOWED_ACTIONS = [
  "status",
  "ping",
  "sync",
  "pull",
  "get_invoice",
  "verify",
  "verify_invoice",
  "save_invoice",
  "delete_record",
  "save_products",
  "save_parties",
  "save_settings",
  "upload_pdf",
  "send_login_otp",
  "verify_login_otp",
  "submit_client_inquiry",
  "email_backup",
  "setup_backup_schedule"
];

function computeSyncDataHash(invs, prods, parts) {
  var str = (invs ? invs.length : 0) + '|' + (prods ? prods.length : 0) + '|' + (parts ? parts.length : 0);
  if (invs && invs.length > 0) {
    var lastInv = invs[invs.length - 1];
    str += '|' + (lastInv.id || lastInv.invoiceNo || '') + '|' + (lastInv.updatedAt || lastInv.invoiceDate || '');
  }
  if (prods && prods.length > 0) {
    str += '|' + (prods[0].stock || 0) + '|' + (prods[prods.length - 1].stock || 0);
  }
  var hash = 0x811c9dc5;
  for (var i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return (hash >>> 0).toString(16);
}

function handleApiGet(e) {
  var action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action).trim() : "status";

  // Check allowlist
  if (ALLOWED_ACTIONS.indexOf(action) === -1) {
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "Unknown or unauthorized action: " + action
    })).setMimeType(ContentService.MimeType.JSON);
  }

  // 0. Ultra-Fast Ping — keeps V8 container warm, zero sheet access (<50ms)
  if (action === "ping") {
    return ContentService.createTextOutput(JSON.stringify({
      ok: true, pong: true, t: Date.now()
    })).setMimeType(ContentService.MimeType.JSON);
  }

  // 1. Status Health Check
  if (action === "status") {
    return ContentService.createTextOutput(JSON.stringify({
      ok: true,
      status: "healthy",
      serverTime: Date.now(),
      timestamp: new Date().toISOString()
    })).setMimeType(ContentService.MimeType.JSON);
  }

  // 1.5 Prospective Client Service Inquiries via GET (Authentication-exempt & URL-safe)
  if (action === "submit_client_inquiry") {
    var getData = (e && e.parameter) ? e.parameter : {};
    return handleClientInquirySubmission(getData);
  }

  // 2. Authoritative Sync / Pull from Google Sheets with Fast RAM Cache & Delta Validation
  if (action === "sync" || action === "pull") {
    var auth = authenticateRequest(e, null);
    if (!auth.ok) {
      return ContentService.createTextOutput(JSON.stringify(auth)).setMimeType(ContentService.MimeType.JSON);
    }

    var clientHash = e && e.parameter && e.parameter.hash ? String(e.parameter.hash).trim() : "";

    // ⚡ Ultra-Fast RAM Cache Check (<20ms)
    var cache = CacheService.getScriptCache();
    var latestSyncHash = cache.get("latest_sync_hash");
    if (clientHash && latestSyncHash && clientHash === latestSyncHash) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        notModified: true,
        hash: latestSyncHash,
        serverTime: Date.now()
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var cachedBundleJson = cache.get("cache_sync_bundle");
    if (cachedBundleJson) {
      try {
        var cachedObj = JSON.parse(cachedBundleJson);
        if (clientHash && clientHash === cachedObj.hash) {
          return ContentService.createTextOutput(JSON.stringify({
            ok: true,
            notModified: true,
            hash: cachedObj.hash,
            serverTime: Date.now()
          })).setMimeType(ContentService.MimeType.JSON);
        }
        return ContentService.createTextOutput(cachedBundleJson).setMimeType(ContentService.MimeType.JSON);
      } catch (ce) {}
    }

    // Read Authoritative Data directly from Google Sheets
    var ssMaster = getMasterSpreadsheet();
    var invs = readInvoicesFromSheet(ssMaster);
    var prods = readInventoryFromSheet(ssMaster);
    var parts = readCustomersFromSheet(ssMaster);

    var serverHash = computeSyncDataHash(invs, prods, parts);
    try {
      cache.put("latest_sync_hash", serverHash, 21600);
    } catch (_) {}

    // If client data matches server hash, return ultra-lightweight notModified response (< 50 bytes)
    if (clientHash && clientHash === serverHash) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: true,
        notModified: true,
        hash: serverHash,
        serverTime: Date.now()
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var settingsData = readSettingsFromSheet(ssMaster);
    var fullBundle = {
      ok: true,
      hash: serverHash,
      invoices: invs,
      products: prods,
      parties: parts,
      settings: settingsData,
      globalSettings: settingsData,
      serverTime: Date.now(),
      timestamp: new Date().toISOString()
    };

    var fullBundleStr = JSON.stringify(fullBundle);
    try {
      if (fullBundleStr.length < 100000) {
        cache.put("cache_sync_bundle", fullBundleStr, 600); // 10-minute ultra-fast RAM cache
      }
    } catch (ce) {}

    return ContentService.createTextOutput(fullBundleStr).setMimeType(ContentService.MimeType.JSON);
  }

  // 3. Fast Single Invoice Lookup / Public QR Verification (No Full Download Needed)
  if (action === "get_invoice" || action === "verify" || action === "verify_invoice") {
    var queryNo = e && e.parameter ? (e.parameter.invoiceNo || e.parameter.id || e.parameter.inv || e.parameter.token || e.parameter.q || "") : "";
    var ssMasterGet = getMasterSpreadsheet();
    var allInvs = readInvoicesFromSheet(ssMasterGet);
    var found = null;
    if (queryNo) {
      var cleanQ = String(queryNo).trim().toLowerCase().replace(/^#/, '');
      for (var k = 0; k < allInvs.length; k++) {
        var invItem = allInvs[k];
        if (!invItem) continue;
        var iNo = String(invItem.invoiceNo || "").trim().toLowerCase().replace(/^#/, '');
        var iId = String(invItem.id || "").trim().toLowerCase();
        var iTok = String(invItem.qrToken || (invItem.details && invItem.details.qrToken) || "").trim().toLowerCase();
        if (iNo === cleanQ || iId === cleanQ || iId.replace(/^inv_/, '') === cleanQ || (iTok && iTok === cleanQ)) {
          found = invItem;
          break;
        }
      }
    }
    if (found) {
      var isAuthVerify = authenticateRequest(e, null).ok;
      var payloadInvoice = isAuthVerify ? found : {
        id: found.id,
        invoiceNo: found.invoiceNo,
        invoiceDate: found.invoiceDate || found.date || "",
        customerName: found.customerName || "",
        itemsCount: found.itemsCount || (found.items ? found.items.length : 0),
        total: found.total || 0,
        paymentStatus: found.paymentStatus || (found.details && found.details.paymentStatus) || "",
        status: found.status || (found.details && found.details.status) || "",
        qrToken: found.qrToken || (found.details && found.details.qrToken) || "",
        verified: true,
        details: {
          invoiceNo: found.invoiceNo,
          invoiceDate: found.invoiceDate || found.date || "",
          total: found.total || 0,
          paymentStatus: found.paymentStatus || (found.details && found.details.paymentStatus) || "",
          status: found.status || (found.details && found.details.status) || "",
          buyer: { name: found.customerName || (found.details && found.details.buyer && found.details.buyer.name) || "" }
        }
      };
      return ContentService.createTextOutput(JSON.stringify({ ok: true, found: true, invoice: payloadInvoice })).setMimeType(ContentService.MimeType.JSON);
    } else {
      return ContentService.createTextOutput(JSON.stringify({ ok: true, found: false, error: "Invoice record not found in master database" })).setMimeType(ContentService.MimeType.JSON);
    }
  }

  return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Unknown GET action: " + action })).setMimeType(ContentService.MimeType.JSON);
}

function handleApiPost(e) {
  if (!e || !e.postData || !e.postData.contents) {
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "Missing POST request payload"
    })).setMimeType(ContentService.MimeType.JSON);
  }

  try {
    var rawBody = e.postData.contents;
    var data = JSON.parse(rawBody || "{}");
    var action = String(data.action || "").trim();

    // 1. Action Allowlist Enforcement
    if (!action || ALLOWED_ACTIONS.indexOf(action) === -1) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: false,
        error: "Unknown or forbidden action: '" + action + "'. Request rejected."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // 1.5 Authentication-exempt Actions
    if (action === "send_login_otp") {
      var targetEmail = String(data.email || "").trim().toLowerCase();
      var otpUser = findAuthorizedUser(targetEmail);
      if (!targetEmail || !otpUser) {
        return ContentService.createTextOutput(JSON.stringify({
          ok: false,
          error: "This email is not authorized to access the billing system."
        })).setMimeType(ContentService.MimeType.JSON);
      }
      if (!allowOtpRequest(targetEmail)) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Too many login-code requests. Try again in 15 minutes." })).setMimeType(ContentService.MimeType.JSON);
      }
      var otpCode = String(Math.floor(100000 + Math.random() * 900000));
      try {
        PropertiesService.getScriptProperties().setProperty("AUTH_OTP_" + targetEmail, otpCode);
        PropertiesService.getScriptProperties().setProperty("AUTH_OTP_EXP_" + targetEmail, String(Date.now() + 15 * 60 * 1000));
      } catch (pe) {}

      try {
        var directLoginLink = "https://kandukurijagan1.github.io/fish-billing/?auth_otp=" + otpCode + "&auth_email=" + encodeURIComponent(targetEmail);
        MailApp.sendEmail({
          to: targetEmail,
          subject: "🔐 Aaryan Aqua Needs - Direct Login Link & Security Code: " + otpCode,
          htmlBody: "<div style='font-family: Arial, sans-serif; padding: 24px; color: #1e293b; max-width: 500px; margin: auto; border: 1px solid #e2e8f0; border-radius: 12px;'>" +
                    "<div style='text-align: center; margin-bottom: 20px;'>" +
                    "  <h2 style='color: #0284c7; margin: 0;'>Aaryan Aqua Needs</h2>" +
                    "  <p style='color: #64748b; font-size: 13px; margin: 4px 0 0 0;'>GST Billing & Aquaculture Management</p>" +
                    "</div>" +
                    "<p>Hello,</p>" +
                    "<p>You requested direct mail access. Click the button below to <strong>instantly open and unlock</strong> the billing system without entering a password:</p>" +
                    "<div style='text-align: center; margin: 24px 0;'>" +
                    "  <a href='" + directLoginLink + "' style='background: #0284c7; color: #ffffff; padding: 14px 28px; text-decoration: none; font-size: 15px; font-weight: bold; border-radius: 8px; display: inline-block; box-shadow: 0 4px 12px rgba(2,132,199,0.3);'>🔓 Open Billing System Directly</a>" +
                    "</div>" +
                    "<p style='font-size: 13px; color: #475569;'>Or use this 6-digit one-time code on the lock screen:</p>" +
                    "<div style='font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #0f172a; background: #f1f5f9; padding: 14px; border-radius: 8px; text-align: center; margin: 15px 0; border: 1px dashed #cbd5e1;'>" + otpCode + "</div>" +
                    "<p style='font-size: 11.5px; color: #94a3b8; margin-top: 20px; border-top: 1px solid #f1f5f9; padding-top: 12px;'>Authorized login access. Expires in 15 minutes.</p>" +
                    "</div>"
        });
        try {
          var ssLog = getMasterSpreadsheet();
          appendAuditLog("SEND_LOGIN_OTP", targetEmail, "—", "SUCCESS", "Security OTP & direct access email dispatched", ssLog);
        } catch (_) {}
        return ContentService.createTextOutput(JSON.stringify({ ok: true, role: otpUser.role, message: "Login code sent." })).setMimeType(ContentService.MimeType.JSON);
      } catch (me) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Failed to send email: " + me.message })).setMimeType(ContentService.MimeType.JSON);
      }
    }

    if (action === "verify_login_otp") {
      var targetEmailVerify = String(data.email || "").trim().toLowerCase();
      var enteredCode = String(data.otp || "").trim();
      var verifiedUser = findAuthorizedUser(targetEmailVerify);
      if (!targetEmailVerify || !verifiedUser) {
        return ContentService.createTextOutput(JSON.stringify({
          ok: false,
          error: "This email is not authorized to access the billing system."
        })).setMimeType(ContentService.MimeType.JSON);
      }
      if (!allowOtpVerifyAttempt(targetEmailVerify)) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Too many failed verification attempts. Request a new code in 15 minutes." })).setMimeType(ContentService.MimeType.JSON);
      }
      var storedOtp = PropertiesService.getScriptProperties().getProperty("AUTH_OTP_" + targetEmailVerify);
      var expStr = PropertiesService.getScriptProperties().getProperty("AUTH_OTP_EXP_" + targetEmailVerify);
      var expTime = expStr ? parseInt(expStr, 10) : 0;
      if (storedOtp && constantTimeEquals(enteredCode, storedOtp) && Date.now() < expTime) {
        clearOtpVerifyFailures(targetEmailVerify);
        try {
          PropertiesService.getScriptProperties().deleteProperty("AUTH_OTP_" + targetEmailVerify);
          PropertiesService.getScriptProperties().deleteProperty("AUTH_OTP_EXP_" + targetEmailVerify);
        } catch (_) {}
        try {
          var ssLog2 = getMasterSpreadsheet();
          appendAuditLog("VERIFY_LOGIN_OTP", targetEmailVerify, "—", "SUCCESS", "6-Digit OTP verified successfully", ssLog2);
        } catch (_) {}
        return ContentService.createTextOutput(JSON.stringify({ ok: true, verified: true, role: verifiedUser.role, email: verifiedUser.email })).setMimeType(ContentService.MimeType.JSON);
      } else {
        recordOtpVerifyFailure(targetEmailVerify);
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Invalid or expired security code." })).setMimeType(ContentService.MimeType.JSON);
      }
    }

    // 1.6 Prospective Client Service Inquiries (Authentication-exempt)
    if (action === "submit_client_inquiry") {
      return handleClientInquirySubmission(data);
    }

    // 2. Authentication Enforcement
    var auth = authenticateRequest(e, data);
    if (!auth.ok) {
      return ContentService.createTextOutput(JSON.stringify(auth)).setMimeType(ContentService.MimeType.JSON);
    }

    var user = auth.user;

    // 2.1 Store Database Backup to Email (authenticated)
    if (action === "email_backup") {
      return handleEmailBackupRequest(data);
    }

    // 2.2 Automated Backup Schedule Setup (authenticated)
    if (action === "setup_backup_schedule") {
      return handleSetupBackupSchedule(data);
    }

    var ss = getMasterSpreadsheet();

    // 3. Dispatch to Specialized Service Handlers
    if (action === "sync" || action === "pull") {
      var cache = CacheService.getScriptCache();
      
      // Try fetching from High-Speed Cache chunks
      var cachedHash = cache.get("latest_sync_hash");
      var clientHash = data.hash;
      
      if (clientHash && cachedHash && clientHash === cachedHash) {
        return ContentService.createTextOutput(JSON.stringify({
          ok: true, notModified: true, hash: cachedHash,
          serverTime: Date.now()
        })).setMimeType(ContentService.MimeType.JSON);
      }
      
      var chunksCount = cache.get("db_chunks_count");
      var fullJson = "";
      var cacheHit = false;
      
      if (chunksCount && cachedHash) {
        cacheHit = true;
        for (var i = 0; i < parseInt(chunksCount, 10); i++) {
          var chunk = cache.get("db_chunk_" + i);
          if (!chunk) { cacheHit = false; break; }
          fullJson += chunk;
        }
      }
      
      if (cacheHit && fullJson) {
        try {
          var payloadObj = JSON.parse(fullJson);
          payloadObj.ok = true;
          payloadObj.timestamp = new Date().toISOString();
          return ContentService.createTextOutput(JSON.stringify(payloadObj)).setMimeType(ContentService.MimeType.JSON);
        } catch(e) {}
      }

      // Cache Miss: Read from Google Sheets
      var invs = readInvoicesFromSheet(ss);
      var prods = readInventoryFromSheet(ss);
      var parts = readCustomersFromSheet(ss);
      var sets = readSettingsFromSheet(ss);
      var sHash = computeSyncDataHash(invs, prods, parts);

      var freshPayload = {
        ok: true, hash: sHash, invoices: invs, products: prods,
        parties: parts, settings: sets, serverTime: Date.now()
      };
      
      var freshJson = JSON.stringify(freshPayload);
      
      // Write to High-Speed Cache in 90KB chunks
      try {
        var chunkSize = 90000;
        var chunks = [];
        for (var c = 0; c < freshJson.length; c += chunkSize) {
          chunks.push(freshJson.substring(c, c + chunkSize));
        }
        var cacheMap = { "db_chunks_count": String(chunks.length), "latest_sync_hash": sHash };
        for (var j = 0; j < chunks.length; j++) {
          cacheMap["db_chunk_" + j] = chunks[j];
        }
        cache.putAll(cacheMap, 21600);
      } catch (ce) {}

      freshPayload.timestamp = new Date().toISOString();
      return ContentService.createTextOutput(JSON.stringify(freshPayload)).setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "save_invoice") {
      var invoicePayload = data.invoice || data.data || data;
      var saveRes = processSaveInvoice(invoicePayload, user, ss);
      return ContentService.createTextOutput(JSON.stringify(saveRes)).setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "delete_record") {
      var delType = data.type || data.recordType;
      var delId = data.id || data.recordId;
      var delNo = data.invoiceNo || data.no;
      if (delNo && delType === "invoice") {
        deleteInvoiceFromSheet(delNo, ss);
        deleteInvoiceFromSheet(String(delNo).replace(/^#/, ''), ss);
      }
      var delRes = processDeleteRecord(delType, delId, user, ss);
      clearDatabaseCache();
      return ContentService.createTextOutput(JSON.stringify(delRes)).setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "save_products") {
      var prodList = data.products || [];
      if (!Array.isArray(prodList)) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Products must be an array" })).setMimeType(ContentService.MimeType.JSON);
      }
      writeInventoryToSheet(prodList, ss);
      clearDatabaseCache();
      appendAuditLog("SAVE_PRODUCTS", user, "—", "SUCCESS", "Saved " + prodList.length + " products", ss);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, count: prodList.length })).setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "save_parties") {
      var partyList = data.parties || [];
      if (!Array.isArray(partyList)) {
        return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Parties must be an array" })).setMimeType(ContentService.MimeType.JSON);
      }
      writeCustomersToSheet(partyList, ss);
      clearDatabaseCache();
      appendAuditLog("SAVE_PARTIES", user, "—", "SUCCESS", "Saved " + partyList.length + " customers", ss);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, count: partyList.length })).setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "save_settings") {
      var settingsObj = data.settings || {};
      writeSettingsToSheet(settingsObj, ss);
      clearDatabaseCache();
      appendAuditLog("SAVE_SETTINGS", user, "—", "SUCCESS", "System settings updated", ss);
      return ContentService.createTextOutput(JSON.stringify({ ok: true, settings: settingsObj })).setMimeType(ContentService.MimeType.JSON);
    }

    if (action === "upload_pdf") {
      var uploadRes = saveInvoicePdfSecure(data);
      if (uploadRes && uploadRes.ok && uploadRes.invoiceNo) {
        var invSheet = ss.getSheetByName("Invoices");
        if (invSheet && invSheet.getLastRow() >= 2) {
          var idVals = invSheet.getRange(2, 1, invSheet.getLastRow() - 1, 1).getValues();
          for (var r = 0; r < idVals.length; r++) {
            if (String(idVals[r][0]).trim() === String(uploadRes.invoiceNo).trim()) {
              invSheet.getRange(r + 2, 13).setValue(uploadRes.pdfUrl);
              break;
            }
          }
        }
      }
      appendAuditLog("UPLOAD_PDF", user, uploadRes.invoiceNo || "—", uploadRes.ok ? "SUCCESS" : "FAILED", uploadRes.filename || "Invoice PDF", ss);
      return ContentService.createTextOutput(JSON.stringify(uploadRes)).setMimeType(ContentService.MimeType.JSON);
    }

    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Unhandled action" })).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log("API Handler error: " + err.message);
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "Server-side error: " + err.message
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

// ============================================================================
// Global Web App Entry Points
// ============================================================================


// --- SETTINGS STORAGE IN AUTHORITATIVE GOOGLE SHEET ---

function readSettingsFromSheet(ss) {
  try {
    if (!ss) ss = getMasterSpreadsheet();
    var sheet = ss.getSheetByName("Settings");
    if (!sheet) return {};

    var data = sheet.getDataRange().getValues();
    if (!data || data.length < 2) return {};

    for (var i = 1; i < data.length; i++) {
      if (String(data[i][0] || "").trim() === "GLOBAL_SETTINGS") {
        var rawJson = String(data[i][1] || "");
        if (rawJson) {
          return JSON.parse(rawJson);
        }
      }
    }
    return {};
  } catch (e) {
    Logger.log("Failed to read settings from sheet: " + e.message);
    return {};
  }
}

function writeSettingsToSheet(settingsObj, ss) {
  try {
    if (!settingsObj || typeof settingsObj !== "object") return;
    if (!ss) ss = getMasterSpreadsheet();
    var sheet = ss.getSheetByName("Settings");
    if (!sheet) {
      sheet = ensureSheetWithHeaders(ss, "Settings", ["Setting Key", "Setting Value JSON", "Last Updated"], "#ea580c");
    }

    var jsonStr = JSON.stringify(settingsObj);
    var nowIso = new Date().toISOString();
    var data = sheet.getDataRange().getValues();
    var rowIdx = -1;

    for (var i = 1; i < data.length; i++) {
      if (String(data[i][0] || "").trim() === "GLOBAL_SETTINGS") {
        rowIdx = i + 1;
        break;
      }
    }

    if (rowIdx !== -1) {
      sheet.getRange(rowIdx, 2).setValue(jsonStr);
      sheet.getRange(rowIdx, 3).setValue(nowIso);
    } else {
      sheet.appendRow(["GLOBAL_SETTINGS", jsonStr, nowIso]);
    }
  } catch (e) {
    Logger.log("Failed to write settings to sheet: " + e.message);
  }
}

/**
 * Handles prospective client service / project inquiries.
 * STRICT ZERO-DATA-STORAGE INQUIRY ENGINE:
 * - NO customer inquiries, personal information, or requirements are stored in any Google Sheet or database.
 * - Storing customer inquiry data in spreadsheets is strictly prohibited for privacy & data compliance.
 * - Enforces 1-inquiry per email address using an irreversible SHA-256 hash in PropertiesService (contains 0 personal data).
 * - Dispatches message directly to developer's email inbox (kandukurijagan99@gmail.com) via GmailApp/MailApp.
 * - Automatically deletes any legacy "Client Inquiries" sheet from the Google Spreadsheet.
 */
function handleClientInquirySubmission(data) {
  try {
    var rawName = String(data.name || "").trim();
    var rawEmail = String(data.email || "").trim().toLowerCase();
    var rawPhone = String(data.phone || "").trim();
    var rawBusiness = String(data.businessName || data.business || "").trim();
    var rawService = String(data.service || "").trim();
    var rawIndustry = String(data.industry || "").trim();
    var rawTimeline = String(data.timeline || "").trim();
    var rawRequirements = String(data.requirements || data.message || "").trim();
    var clientDevice = String(data.device || data.userAgent || "Web Browser").trim();

    // 1. Validation
    if (!rawName) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: false,
        error: "Please provide your full name."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!rawEmail || !emailPattern.test(rawEmail)) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: false,
        error: "Please provide a valid email address."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    var cleanPhone = rawPhone.replace(/[^0-9]/g, "");
    if (cleanPhone.length < 10) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: false,
        error: "Please enter a valid 10-digit WhatsApp / phone number."
      })).setMimeType(ContentService.MimeType.JSON);
    }
    var tenDigitPhone = cleanPhone.length > 10 ? cleanPhone.slice(-10) : cleanPhone;

    // 2. Strict One-Time Submission Enforcement with ZERO PII Storage (SHA-256 Hash Only)
    // ZERO personal data (no names, no emails, no phones, no requirements) is ever stored in any spreadsheet or database.
    var emailBytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, rawEmail, Utilities.Charset.UTF_8);
    var emailHashHex = "";
    for (var i = 0; i < emailBytes.length; i++) {
      var byteVal = emailBytes[i];
      if (byteVal < 0) byteVal += 256;
      var hexByte = byteVal.toString(16);
      if (hexByte.length === 1) hexByte = "0" + hexByte;
      emailHashHex += hexByte;
    }
    var propKey = "INQ_" + emailHashHex;
    var scriptProps = PropertiesService.getScriptProperties();
    var existingSub = scriptProps.getProperty(propKey);
    if (existingSub) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: false,
        duplicate: true,
        error: "duplicate_submission",
        message: "An inquiry from this email address has already been submitted. Software Engineer Kandukuri Jagan has received your requirements directly in his inbox and will contact you via WhatsApp / Phone shortly!"
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // 3. Privacy Compliance: Remove any legacy 'Client Inquiries' sheet if it exists
    try {
      var ss = getMasterSpreadsheet();
      if (ss) {
        var legacySheet = ss.getSheetByName("Client Inquiries");
        if (legacySheet) {
          ss.deleteSheet(legacySheet);
          Logger.log("Deleted legacy Client Inquiries sheet for strict data protection compliance.");
        }
      }
    } catch (_) {}

    var nowTimestamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "Asia/Kolkata", "dd-MMM-yyyy hh:mm:ss a");
    var escName = escapeHtmlGs(rawName);
    var escEmail = escapeHtmlGs(rawEmail);
    var escBusiness = escapeHtmlGs(rawBusiness || "Individual");
    var escService = escapeHtmlGs(rawService);
    var escIndustry = escapeHtmlGs(rawIndustry);
    var escTimeline = escapeHtmlGs(rawTimeline);
    var escRequirements = escapeHtmlGs(rawRequirements);

    // 4. Direct Email Notification to Developer Inbox (kandukurijagan99@gmail.com & script owner)
    var devEmailList = ["kandukurijagan99@gmail.com"];
    try {
      var eff = (Session.getEffectiveUser().getEmail() || "").toLowerCase().trim();
      if (eff && devEmailList.indexOf(eff) === -1) devEmailList.push(eff);
    } catch (_) {}
    try {
      var act = (Session.getActiveUser().getEmail() || "").toLowerCase().trim();
      if (act && devEmailList.indexOf(act) === -1) devEmailList.push(act);
    } catch (_) {}
    var developerEmail = devEmailList.join(", ");

    var whatsappUrl = "https://wa.me/91" + tenDigitPhone + "?text=" + encodeURIComponent(
      "Hello " + rawName + ", this is Kandukuri Jagan. I received your project inquiry for " + (rawService || "software development") + " (" + (rawBusiness || "") + "). Let's discuss your project requirements!"
    );

    var devEmailSubject = "📥 [NEW CLIENT INQUIRY] " + rawName + " • " + (rawService || "Aaryan Aqua Billing");

    var devPlainTextBody = 
      "====================================================\n" +
      "📥 NEW CLIENT INQUIRY RECEIVED VIA AARYAN AQUA BILLING\n" +
      "====================================================\n\n" +
      "Client Name:       " + rawName + "\n" +
      "Email Address:     " + rawEmail + "\n" +
      "WhatsApp Phone:    +91 " + tenDigitPhone + "\n" +
      "Business / Farm:   " + (rawBusiness || "Individual / Not Specified") + "\n" +
      "Service Requested: " + rawService + "\n" +
      "Industry Sector:   " + rawIndustry + "\n" +
      "Project Timeline:  " + rawTimeline + "\n" +
      "Received On:       " + nowTimestamp + "\n\n" +
      "----------------------------------------------------\n" +
      "CLIENT PROJECT REQUIREMENTS / SCOPE:\n" +
      (rawRequirements || "No additional requirements provided.") + "\n" +
      "----------------------------------------------------\n\n" +
      "QUICK ACTIONS:\n" +
      "• Chat on WhatsApp: " + whatsappUrl + "\n" +
      "• Reply via Email: Click 'Reply' in your email client to write directly to " + rawEmail + "\n\n" +
      "Device Context: " + clientDevice + "\n" +
      "Privacy Note: Zero data saved to Google Sheets or databases. Direct email delivery only.\n";

    var devEmailBody = 
      "<div style='font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif; background: #0f172a; padding: 32px 16px; color: #f8fafc;'>" +
        "<div style='max-width: 620px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.5);'>" +
          "<div style='background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); padding: 24px 28px; text-align: left;'>" +
            "<span style='background: rgba(255,255,255,0.2); color: #ffffff; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; padding: 4px 10px; border-radius: 20px; display: inline-block;'>Direct Client Inquiry</span>" +
            "<h2 style='margin: 10px 0 4px 0; color: #ffffff; font-size: 22px; font-weight: 800;'>New Project Requirement Submitted</h2>" +
            "<p style='margin: 0; color: #e0f2fe; font-size: 13px;'>Direct Inbox Delivery • Zero Data Storage • " + nowTimestamp + "</p>" +
          "</div>" +

          "<div style='padding: 24px 28px;'>" +
            "<table style='width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;'>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; width: 140px; font-weight: 600;'>Client Name:</td><td style='padding: 10px 0; color: #f8fafc; font-weight: 700; font-size: 16px;'>" + escName + "</td></tr>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; font-weight: 600;'>Email Address:</td><td style='padding: 10px 0; color: #38bdf8;'><a href='mailto:" + escEmail + "' style='color: #38bdf8; text-decoration: none;'>" + escEmail + "</a></td></tr>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; font-weight: 600;'>WhatsApp / Phone:</td><td style='padding: 10px 0; color: #22c55e; font-weight: 700;'>+91 " + escapeHtmlGs(tenDigitPhone) + "</td></tr>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; font-weight: 600;'>Business / Farm:</td><td style='padding: 10px 0; color: #f8fafc;'>" + escBusiness + "</td></tr>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; font-weight: 600;'>Service Requested:</td><td style='padding: 10px 0; color: #f59e0b; font-weight: 700;'>" + escService + "</td></tr>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; font-weight: 600;'>Industry:</td><td style='padding: 10px 0; color: #f8fafc;'>" + escIndustry + "</td></tr>" +
              "<tr style='border-bottom: 1px solid #334155;'><td style='padding: 10px 0; color: #94a3b8; font-weight: 600;'>Timeline / Urgency:</td><td style='padding: 10px 0; color: #a855f7; font-weight: 600;'>" + escTimeline + "</td></tr>" +
            "</table>" +

            "<div style='margin-bottom: 24px;'>" +
              "<div style='color: #94a3b8; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 8px;'>Detailed Requirements / Scope:</div>" +
              "<div style='background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 16px; color: #e2e8f0; font-size: 14px; line-height: 1.6; white-space: pre-wrap;'>" +
                (escRequirements ? escRequirements : "<em>No additional details provided.</em>") +
              "</div>" +
            "</div>" +

            "<div style='text-align: center; margin-top: 28px; padding-top: 20px; border-top: 1px solid #334155;'>" +
              "<a href='" + whatsappUrl + "' target='_blank' style='display: inline-block; background: #22c55e; color: #ffffff; font-weight: 700; font-size: 15px; text-decoration: none; padding: 14px 28px; border-radius: 10px; margin-right: 12px; box-shadow: 0 4px 12px rgba(34,197,94,0.3);'>💬 Chat with " + escName + " on WhatsApp</a>" +
              "<a href='mailto:" + escEmail + "?subject=" + encodeURIComponent("Regarding your inquiry: " + rawService) + "' style='display: inline-block; background: #38bdf8; color: #0f172a; font-weight: 700; font-size: 15px; text-decoration: none; padding: 14px 24px; border-radius: 10px;'>✉️ Reply via Email</a>" +
            "</div>" +
          "</div>" +

          "<div style='background: #090d16; padding: 16px 28px; text-align: center; color: #64748b; font-size: 12px; border-top: 1px solid #1e293b;'>" +
            "Strict Zero-Storage Privacy Protocol • Delivered directly to developer inbox • Zero data saved to Google Sheets" +
          "</div>" +
        "</div>" +
      "</div>";

    var devMailSuccess = false;
    // Method 1: GmailApp (sends directly from authenticated Google Account, best inbox delivery)
    try {
      if (typeof GmailApp !== "undefined" && GmailApp.sendEmail) {
        GmailApp.sendEmail(developerEmail, devEmailSubject, devPlainTextBody, {
          name: "Client Inquiry • " + rawName,
          replyTo: rawEmail,
          htmlBody: devEmailBody
        });
        devMailSuccess = true;
        Logger.log("Inquiry delivered to developer inbox via GmailApp to: " + developerEmail);
      }
    } catch (gmErr) {
      Logger.log("GmailApp dispatch failed, trying MailApp: " + gmErr.message);
    }

    // Method 2: MailApp fallback if GmailApp lacks scope
    if (!devMailSuccess) {
      try {
        MailApp.sendEmail({
          to: developerEmail,
          subject: devEmailSubject,
          body: devPlainTextBody,
          htmlBody: devEmailBody,
          name: "Client Inquiry • " + rawName,
          replyTo: rawEmail
        });
        devMailSuccess = true;
        Logger.log("Inquiry delivered to developer inbox via MailApp to: " + developerEmail);
      } catch (mlErr) {
        Logger.log("MailApp dispatch failed: " + mlErr.message);
      }
    }

    if (!devMailSuccess) {
      return ContentService.createTextOutput(JSON.stringify({
        ok: false,
        error: "Unable to dispatch inquiry email right now. Please try again shortly or message on WhatsApp directly."
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // Mark the irreversible cryptographic hash key only after developer delivery succeeds (0 personal data)
    scriptProps.setProperty(propKey, "1");

    // 5. Send Polite Confirmation Email to Client
    var clientEmailSubject = "Inquiry Received: Custom Software Development - Kandukuri Jagan";
    var clientEmailBody =
      "<div style='font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif; background: #f8fafc; padding: 32px 16px; color: #1e293b;'>" +
        "<div style='max-width: 600px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 16px rgba(0,0,0,0.06);'>" +
          "<div style='background: #0284c7; padding: 24px 28px; text-align: center; color: #ffffff;'>" +
            "<h2 style='margin: 0; font-size: 22px; font-weight: 800; color: #ffffff;'>Kandukuri Jagan</h2>" +
            "<p style='margin: 4px 0 0 0; color: #e0f2fe; font-size: 14px;'>Full-Stack Developer &amp; Software Architect</p>" +
          "</div>" +

          "<div style='padding: 28px;'>" +
            "<h3 style='margin-top: 0; color: #0f172a; font-size: 18px;'>Hello " + escName + ",</h3>" +
            "<p style='color: #475569; font-size: 14px; line-height: 1.6;'>" +
              "Thank you for reaching out! Your project inquiry for <strong>" + escService + "</strong> has been delivered directly to my personal inbox." +
            "</p>" +
            "<p style='color: #475569; font-size: 14px; line-height: 1.6;'>" +
              "I am personally reviewing your requirements and will connect with you directly on WhatsApp / Phone (<strong>+91 " + escapeHtmlGs(tenDigitPhone) + "</strong>) within <strong>24 hours</strong> to discuss your workflow, technical specifications, and timeline." +
            "</p>" +

            "<div style='background: #f1f5f9; border-left: 4px solid #0284c7; border-radius: 8px; padding: 16px; margin: 20px 0; font-size: 13.5px; color: #334155;'>" +
              "<strong>Summary of your submission:</strong><br>" +
              "• <strong>Business / Farm:</strong> " + escBusiness + "<br>" +
              "• <strong>Service:</strong> " + escService + "<br>" +
              "• <strong>Timeline:</strong> " + escTimeline + "<br>" +
              "• <strong>Registered Email:</strong> " + escEmail + "<br>" +
              "• <strong>Submitted On:</strong> " + nowTimestamp +
            "</div>" +

            "<p style='color: #475569; font-size: 13.5px; line-height: 1.6;'>" +
              "Need immediate assistance or have urgent project details? Feel free to message me directly on WhatsApp:" +
            "</p>" +

            "<div style='text-align: center; margin: 24px 0;'>" +
              "<a href='https://wa.me/918367047947?text=" + encodeURIComponent("Hello Jagan, I submitted an inquiry with email " + rawEmail + ". Can we talk?") + "' target='_blank' style='display: inline-block; background: #22c55e; color: #ffffff; font-weight: 700; font-size: 14px; text-decoration: none; padding: 12px 24px; border-radius: 8px; box-shadow: 0 4px 10px rgba(34,197,94,0.3);'>💬 Direct WhatsApp (+91 8367047947)</a>" +
            "</div>" +

            "<p style='color: #64748b; font-size: 12px; margin-top: 24px; border-top: 1px solid #f1f5f9; padding-top: 16px; text-align: center;'>" +
              "Strict Zero-Storage Privacy Protocol: Your personal details are not stored in any spreadsheet or database.<br>" +
              "<strong>Kandukuri Jagan</strong> • Software Development Services" +
            "</p>" +
          "</div>" +
        "</div>" +
      "</div>";

    var clientPlainTextBody = 
      "Hello " + rawName + ",\n\n" +
      "Thank you for reaching out! Your project inquiry for " + rawService + " has been delivered directly to my personal inbox.\n\n" +
      "I am personally reviewing your requirements and will connect with you directly on WhatsApp / Phone (+91 " + tenDigitPhone + ") within 24 hours to discuss your workflow and specifications.\n\n" +
      "Summary of your submission:\n" +
      "• Business / Farm: " + (rawBusiness || "Individual") + "\n" +
      "• Service: " + rawService + "\n" +
      "• Timeline: " + rawTimeline + "\n" +
      "• Registered Email: " + rawEmail + "\n" +
      "• Submitted On: " + nowTimestamp + "\n\n" +
      "Need immediate assistance? Feel free to message me directly on WhatsApp: https://wa.me/918367047947\n\n" +
      "Best regards,\n" +
      "Kandukuri Jagan\n" +
      "Software Development Services | kandukurijagan99@gmail.com\n";

    try {
      MailApp.sendEmail({
        to: rawEmail,
        subject: clientEmailSubject,
        body: clientPlainTextBody,
        htmlBody: clientEmailBody,
        name: "Kandukuri Jagan • Software Engineer",
        replyTo: "kandukurijagan99@gmail.com"
      });
      Logger.log("Confirmation email delivered to client: " + rawEmail);
    } catch (e2) {
      Logger.log("Failed to send acknowledgment email to client: " + e2.message);
    }

    return ContentService.createTextOutput(JSON.stringify({
      ok: true,
      success: true,
      email: rawEmail,
      timestamp: nowTimestamp,
      message: "Your message has been sent directly to Kandukuri Jagan's inbox. No personal data has been stored."
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (err) {
    Logger.log("handleClientInquirySubmission error: " + err.message);
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "Failed to process inquiry: " + err.message
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

// ============================================================================
// Automated Store Backup Email Dispatcher & Excel (.xlsx) Engine
// ============================================================================
function parseBackupRecipients(rawSources) {
  var emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var seen = {};
  var result = [];
  var list = Array.isArray(rawSources) ? rawSources : [rawSources];
  for (var i = 0; i < list.length; i++) {
    var item = list[i];
    if (!item) continue;
    var parts = Array.isArray(item) ? item : String(item).split(/[\s,;]+/);
    for (var j = 0; j < parts.length; j++) {
      var em = String(parts[j] || "").trim().toLowerCase();
      if (em && emailPattern.test(em) && !seen[em]) {
        seen[em] = true;
        result.push(em);
      }
    }
  }
  return result;
}

function handleEmailBackupRequest(data) {
  try {
    var recipientList = parseBackupRecipients([
      data.recipients,
      data.email,
      data.adminEmail,
      data.clientEmail
    ]);
    if (recipientList.length === 0) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "At least one valid email address (Admin or Client) is required." })).setMimeType(ContentService.MimeType.JSON);
    }

    var backupObj = data.backup || {};
    var invoices = backupObj.invoices || [];
    var products = backupObj.products || [];
    var parties = backupObj.parties || [];
    var settings = backupObj.settings || {};
    var compName = (settings.company && settings.company.name) || "AARYAN AQUA NEEDS";
    var escCompName = escapeHtmlGs(compName);
    var todayStr = Utilities.formatDate(new Date(), "Asia/Kolkata", "dd-MMM-yyyy HH:mm");
    var fileDate = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
    var scheduleType = String(data.scheduleType || "MANUAL").toUpperCase();

    // Calculate total inventory valuation & revenue
    var totalStockVal = 0;
    for (var p = 0; p < products.length; p++) {
      var prod = products[p];
      var qty = Number(prod.stock || 0);
      var prc = Number(prod.price || prod.rate || 0);
      totalStockVal += (Number(prod.totalValue || 0) || (qty * prc));
    }

    var totalRev = 0;
    for (var v = 0; v < invoices.length; v++) {
      totalRev += (Number(invoices[v].totalAmount || invoices[v].grandTotal || invoices[v].total || 0));
    }

    var attachments = [];

    // 1. Attach Master Excel Workbook (.xlsx)
    var hasExcel = false;
    if (data.excelBlob) {
      attachments.push(data.excelBlob);
      hasExcel = true;
    } else if (data.excelBase64) {
      try {
        var cleanBase64 = String(data.excelBase64).replace(/^data:.*base64,/, '').trim();
        var excelBytes = Utilities.base64Decode(cleanBase64);
        var excelBlob = Utilities.newBlob(excelBytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", compName.replace(/[^a-zA-Z0-9]/g, "_") + "_Master_Database_" + fileDate + ".xlsx");
        attachments.push(excelBlob);
        hasExcel = true;
      } catch (errXlsx) {
        Logger.log("Failed attaching client Excel base64: " + errXlsx.message);
      }
    }

    // 2. Attach JSON snapshot
    var jsonStr = JSON.stringify(backupObj, null, 2);
    var jsonBlob = Utilities.newBlob(jsonStr, "application/json", compName.replace(/[^a-zA-Z0-9]/g, "_") + "_Vault_Backup_" + fileDate + ".json");
    attachments.push(jsonBlob);

    // Subject customization based on schedule
    var subjectPrefix = "📦 [Store Backup]";
    var scheduleLabel = "Manual Store Snapshot";
    if (scheduleType === "WEEKLY_AUTOMATED") {
      subjectPrefix = "📅 [Weekly Auto-Backup - Saturday 6 PM]";
      scheduleLabel = "Weekly Automated Cloud Vault (Every Saturday 6:00 PM IST)";
    } else if (scheduleType === "MONTHLY_AUTOMATED") {
      subjectPrefix = "📊 [Monthly Auto-Backup]";
      scheduleLabel = "Monthly Automated Cloud Vault";
    }

    var emailSubject = subjectPrefix + " " + compName + " (" + todayStr + ") - Excel & JSON Data";

    var htmlBody = 
      "<div style='font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif; background: #f8fafc; padding: 32px 16px; color: #1e293b;'>" +
        "<div style='max-width: 620px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 16px rgba(0,0,0,0.06);'>" +
          "<div style='background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); padding: 26px 28px; text-align: center; color: #ffffff;'>" +
            "<h2 style='margin: 0; font-size: 22px; font-weight: 800; color: #ffffff;'>" + escCompName + "</h2>" +
            "<p style='margin: 4px 0 0 0; color: #e0f2fe; font-size: 13.5px; font-weight: 600;'>" + scheduleLabel + "</p>" +
          "</div>" +
          "<div style='padding: 28px;'>" +
            "<h3 style='margin-top: 0; color: #0f172a; font-size: 17px;'>Namaste Store Owner,</h3>" +
            "<p style='color: #475569; font-size: 14px; line-height: 1.6;'>" +
              "Attached to this email is your complete <strong>Store Database Backup</strong> generated on <strong>" + todayStr + "</strong>." +
            "</p>" +
            "<div style='background: #f1f5f9; border-left: 4px solid #0284c7; border-radius: 8px; padding: 18px; margin: 20px 0; font-size: 13.5px; color: #334155; line-height: 1.8;'>" +
              "<strong>📊 Executive Store Summary:</strong><br>" +
              "• 📄 <strong>Total Invoices Billed:</strong> " + invoices.length + " (₹ " + totalRev.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ")<br>" +
              "• 📦 <strong>Product Master Catalog:</strong> " + products.length + " items (Stock Valuation: ₹ " + totalStockVal.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ")<br>" +
              "• 👥 <strong>Customer Directory &amp; Ledger:</strong> " + parties.length + " registered accounts<br>" +
              "• 🕒 <strong>Snapshot Generated:</strong> " + todayStr + "<br>" +
              "• 🔒 <strong>Schedule Frequency:</strong> " + scheduleLabel +
            "</div>" +
            "<div style='background: #f0fdf4; border: 1.5px solid #86efac; border-radius: 8px; padding: 14px; margin: 18px 0; font-size: 13px; color: #166534;'>" +
              "<strong>📎 Attached Files in this Email:</strong><br>" +
              "1. <strong>" + (hasExcel ? "✅ " + escapeHtmlGs(compName.replace(/[^a-zA-Z0-9]/g, "_")) + "_Master_Database_" + fileDate + ".xlsx" : "Spreadsheet export") + "</strong>: Multi-tab Microsoft Excel file containing full products, stock levels, customers, exact invoices, and all payment dates.<br>" +
              "2. <strong>✅ " + escapeHtmlGs(compName.replace(/[^a-zA-Z0-9]/g, "_")) + "_Vault_Backup_" + fileDate + ".json</strong>: Direct 1-click database restore file." +
            "</div>" +
            "<p style='color: #475569; font-size: 13px; line-height: 1.6;'>" +
              "<strong>How to restore or open:</strong><br>" +
              "• <strong>To view/edit in Excel:</strong> Double-click the attached <code>.xlsx</code> file to open it in Microsoft Excel, Google Sheets, or LibreOffice.<br>" +
              "• <strong>To restore into software:</strong> Go to <em>Settings &gt; Backup &amp; Data Recovery Center &gt; Import Excel (.xlsx)</em> or <em>Import Backup (.json)</em>." +
            "</p>" +
            "<p style='color: #64748b; font-size: 12px; margin-top: 24px; border-top: 1px solid #f1f5f9; padding-top: 16px; text-align: center;'>" +
              "Aaryan Aqua Needs • High-Speed GST Cloud Billing Hub<br>" +
              "Automated Saturday 6:00 PM IST Cloud Backup Service" +
            "</p>" +
          "</div>" +
        "</div>" +
      "</div>";

        var plainTextBody = [
      "Namaste Store Owner,",
      "",
      "Attached is your complete Store Database Backup generated on " + todayStr + " (" + scheduleLabel + ").",
      "",
      "Summary:",
      "• Total Invoices: " + invoices.length + " (₹ " + totalRev.toFixed(2) + ")",
      "• Total Products: " + products.length + " (Stock Valuation: ₹ " + totalStockVal.toFixed(2) + ")",
      "• Total Customers: " + parties.length,
      "",
      "Attached Files:",
      "1. Master Excel Workbook (.xlsx) with products, stock, customers, invoices, and payments.",
      "2. Complete JSON Database Vault (.json) for 1-click restore.",
      "",
      compName
    ].join("\n");

    var delivered = [];
    var failed = [];
    for (var rIdx = 0; rIdx < recipientList.length; rIdx++) {
      var targetTo = recipientList[rIdx];
      try {
        MailApp.sendEmail({
          to: targetTo,
          subject: emailSubject,
          body: plainTextBody,
          htmlBody: htmlBody,
          name: compName + " Vault",
          attachments: attachments
        });
        delivered.push(targetTo);
      } catch (sendErr) {
        Logger.log("Backup email send failed for " + targetTo + ": " + sendErr.message);
        failed.push({ email: targetTo, error: sendErr.message });
      }
    }

    return ContentService.createTextOutput(JSON.stringify({
      ok: delivered.length > 0,
      success: delivered.length > 0,
      email: delivered.join(", "),
      delivered: delivered,
      failed: failed,
      scheduleType: scheduleType,
      hasExcel: hasExcel,
      invoicesCount: invoices.length,
      productsCount: products.length,
      partiesCount: parties.length,
      timestamp: todayStr,
      message: delivered.length > 0
        ? "Backup files (.xlsx + .json) successfully delivered to " + delivered.join(", ") + (failed.length > 0 ? " (failed: " + failed.map(function(f) { return f.email; }).join(", ") + ")" : "")
        : "Failed delivering backup email to all recipients."
    })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    Logger.log("handleEmailBackupRequest error: " + err.message);
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "Failed to send backup email: " + err.message
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

// ============================================================================
// AUTOMATED BACKUP SCHEDULE SETUP & TIME-DRIVEN TRIGGERS
// ============================================================================
function handleSetupBackupSchedule(data) {
  try {
    var freq = String(data.frequency || "weekly").toLowerCase().trim();
    var props = PropertiesService.getScriptProperties();
    var adminList = parseBackupRecipients([data.adminEmail, data.email]);
    var clientList = parseBackupRecipients([data.clientEmail]);
    var allList = parseBackupRecipients([data.recipients, adminList, clientList]);
    if (adminList.length > 0) {
      props.setProperty("BACKUP_TARGET_EMAIL", adminList.join(","));
    }
    if (data.clientEmail !== undefined) {
      if (clientList.length > 0) props.setProperty("BACKUP_CLIENT_EMAIL", clientList.join(","));
      else props.deleteProperty("BACKUP_CLIENT_EMAIL");
    }
    if (allList.length > 0) {
      props.setProperty("BACKUP_RECIPIENTS", allList.join(","));
    }
    setupAutomaticBackupTriggers(freq);
    return ContentService.createTextOutput(JSON.stringify({
      ok: true,
      frequency: freq,
      timezone: "Asia/Kolkata",
      recipients: allList,
      schedule: freq === "manual" ? "Manual only" : "Every Saturday at 6:00 PM IST",
      message: "Automated backup schedule configured for " + allList.join(", ") + " (" + freq + " - Saturday 6:00 PM IST)."
    })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    Logger.log("handleSetupBackupSchedule error: " + err.message);
    return ContentService.createTextOutput(JSON.stringify({
      ok: false,
      error: "Failed configuring backup schedule: " + err.message
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Run once directly in Apps Script Editor to install the default Saturday 6:00 PM IST backup trigger.
 */
function installDefaultSaturdayBackupTrigger() {
  setupAutomaticBackupTriggers("weekly");
  Logger.log("Installed default weekly backup trigger: Every Saturday at 6:00 PM IST.");
}

function setupAutomaticBackupTriggers(frequency) {
  var freq = String(frequency || "weekly").toLowerCase().trim();
  try {
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      var h = triggers[i].getHandlerFunction();
      if (h === "triggerWeeklyStoreBackup" || h === "triggerMonthlyStoreBackup") {
        ScriptApp.deleteTrigger(triggers[i]);
      }
    }

    if (freq === "weekly" || freq === "both") {
      ScriptApp.newTrigger("triggerWeeklyStoreBackup")
        .timeBased()
        .onWeekDay(ScriptApp.WeekDay.SATURDAY)
        .atHour(18)
        .nearMinute(0)
        .inTimezone("Asia/Kolkata")
        .create();
    }

    if (freq === "monthly" || freq === "both") {
      ScriptApp.newTrigger("triggerMonthlyStoreBackup")
        .timeBased()
        .onMonthDay(1)
        .atHour(18)
        .nearMinute(0)
        .inTimezone("Asia/Kolkata")
        .create();
    }
  } catch (e) {
    Logger.log("setupAutomaticBackupTriggers note: " + e.message);
    throw e;
  }
}

function fetchSupabaseBackupSnapshot() {
  var props = PropertiesService.getScriptProperties();
  var sbUrl = String(props.getProperty("SUPABASE_URL") || "").trim().replace(/\/+$/, "");
  var sbSecret = String(props.getProperty("SUPABASE_SECRET_KEY") || props.getProperty("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  var sbPub = String(props.getProperty("SUPABASE_PUBLISHABLE_KEY") || "").trim();
  var backupAuthEmail = String(props.getProperty("SUPABASE_BACKUP_EMAIL") || "").trim().toLowerCase();
  var backupAuthPass = String(props.getProperty("SUPABASE_BACKUP_PASSWORD") || "").trim();
  if (!sbUrl || (!sbSecret && !(sbPub && backupAuthEmail && backupAuthPass))) return null;

  var headers = { "Accept": "application/json" };
  if (sbPub && backupAuthEmail && backupAuthPass) {
    // Preferred for Apps Script (avoids Supabase's Mozilla/5.0 block on sb_secret_* keys & works past 2027)
    var tokenRes = UrlFetchApp.fetch(sbUrl + "/auth/v1/token?grant_type=password", {
      method: "post",
      contentType: "application/json",
      headers: { "apikey": sbPub },
      payload: JSON.stringify({ email: backupAuthEmail, password: backupAuthPass }),
      muteHttpExceptions: true
    });
    if (tokenRes.getResponseCode() < 200 || tokenRes.getResponseCode() >= 300) {
      throw new Error("Supabase backup auth failed: HTTP " + tokenRes.getResponseCode() + " - " + tokenRes.getContentText().slice(0, 200));
    }
    var tokenJson = JSON.parse(tokenRes.getContentText() || "{}");
    if (!tokenJson.access_token) throw new Error("Supabase backup auth returned no access_token");
    headers["apikey"] = sbPub;
    headers["Authorization"] = "Bearer " + tokenJson.access_token;
  } else if (sbSecret.indexOf("eyJ") === 0) {
    // Legacy JWT service_role key
    headers["apikey"] = sbSecret;
    headers["Authorization"] = "Bearer " + sbSecret;
  } else {
    // New sb_secret_* key (must be sent in apikey header only; note Apps Script's Mozilla/5.0 UA may trigger HTTP 403)
    headers["apikey"] = sbSecret;
  }

  function fetchTable(path) {
    var res = UrlFetchApp.fetch(sbUrl + "/rest/v1/" + path, {
      method: "get",
      headers: headers,
      muteHttpExceptions: true
    });
    if (res.getResponseCode() < 200 || res.getResponseCode() >= 300) {
      throw new Error("Supabase fetch failed (" + path + "): HTTP " + res.getResponseCode() + " - " + res.getContentText().slice(0, 200));
    }
    return JSON.parse(res.getContentText() || "[]");
  }

  var invRows = fetchTable("invoices?select=*&is_deleted=eq.false&order=created_at.desc");
  var prodRows = fetchTable("products?select=*&is_deleted=eq.false&order=description.asc");
  var custRows = fetchTable("customers?select=*&is_deleted=eq.false&order=name.asc");
  var setRows = fetchTable("settings?select=*");

  var settingsObj = {};
  var partiesFromSettings = null;
  for (var s = 0; s < setRows.length; s++) {
    if (setRows[s].key === "global_settings" && setRows[s].value) settingsObj = setRows[s].value;
    if (setRows[s].key === "parties_list" && Array.isArray(setRows[s].value)) partiesFromSettings = setRows[s].value;
  }

  var invoices = invRows.map(function(r) {
    var raw = r.raw_data || {};
    return Object.assign({}, raw, {
      id: r.id,
      invoiceNo: r.invoice_no,
      date: r.date,
      customerName: r.customer_name,
      customerPhone: r.phone,
      items: r.items || [],
      total: Number(r.grand_total || 0),
      grandTotal: Number(r.grand_total || 0),
      paidAmount: Number(r.paid_amount || 0),
      balanceDue: Number(r.balance_due || 0),
      paymentStatus: r.payment_status || "PAID",
      paymentMode: r.payment_mode || "UPI / QR"
    });
  });

  var products = prodRows.map(function(r) {
    return {
      id: r.id,
      description: r.description || "",
      hsn: r.hsn || "",
      packSize: r.pack_size || "",
      unit: r.unit || "NOS",
      rate: Number(r.rate || 0),
      discount: Number(r.discount || 0),
      price: Number(r.price || 0),
      stock: Number(r.stock || 0),
      totalValue: Number(r.total_value || 0),
      costPrice: Number(r.cost_price || 0),
      gstRate: Number(r.gst_rate || 0),
      status: r.status || "In Stock",
      barcode: r.barcode || ""
    };
  });

  var normalizedCustRows = custRows.map(function(r) {
    return {
      id: r.id,
      name: r.name || "",
      company: r.company || r.name || "",
      type: r.customer_type || "receiver",
      phone: r.phone || "",
      email: r.email || "",
      address: r.address || "",
      city: r.city || "",
      state: r.state || "Andhra Pradesh",
      stateCode: r.state_code || "37",
      gstin: r.gstin || "",
      balance: Number(r.balance || 0)
    };
  });
  var parties = normalizedCustRows.length > 0 ? normalizedCustRows : (partiesFromSettings || []);

  return {
    source: "supabase",
    invoices: invoices,
    products: products,
    parties: parties,
    settings: settingsObj
  };
}

function buildTempExcelBlobFromData(compName, fileDate, invoices, products, parties) {
  var tempSs = null;
  try {
    tempSs = SpreadsheetApp.create("TMP_Backup_" + fileDate);
    var invSheet = tempSs.getActiveSheet().setName("Invoices");
    var invRows = [["Invoice No", "Date", "Customer Name", "Phone", "Total", "Paid", "Balance", "Status", "Mode"]];
    for (var i = 0; i < invoices.length; i++) {
      var inv = invoices[i];
      invRows.push([
        inv.invoiceNo || inv.id || "",
        inv.date || inv.invoiceDate || "",
        inv.customerName || "",
        inv.customerPhone || inv.phone || "",
        Number(inv.grandTotal || inv.total || 0),
        Number(inv.paidAmount || 0),
        Number(inv.balanceDue || 0),
        inv.paymentStatus || "",
        inv.paymentMode || ""
      ]);
    }
    invSheet.getRange(1, 1, invRows.length, invRows[0].length).setValues(invRows);

    var prodSheet = tempSs.insertSheet("Products");
    var prodRows = [["ID", "Description", "HSN", "Pack Size", "Unit", "Rate", "Discount %", "Price", "Stock", "Total Value", "Status"]];
    for (var p = 0; p < products.length; p++) {
      var pr = products[p];
      prodRows.push([
        pr.id || "", pr.description || "", pr.hsn || "", pr.packSize || "", pr.unit || "",
        Number(pr.rate || 0), Number(pr.discount || 0), Number(pr.price || 0),
        Number(pr.stock || 0), Number(pr.totalValue || 0), pr.status || ""
      ]);
    }
    prodSheet.getRange(1, 1, prodRows.length, prodRows[0].length).setValues(prodRows);

    var custSheet = tempSs.insertSheet("Customers");
    var custRows = [["ID", "Name", "Phone", "Email", "GSTIN", "Address", "Balance"]];
    for (var c = 0; c < parties.length; c++) {
      var cu = parties[c];
      custRows.push([
        cu.id || "", cu.name || "", cu.phone || "", cu.email || "",
        cu.gstin || "", cu.address || "", Number(cu.balance || 0)
      ]);
    }
    custSheet.getRange(1, 1, custRows.length, custRows[0].length).setValues(custRows);
    SpreadsheetApp.flush();

    var url = "https://docs.google.com/feeds/download/spreadsheets/Export?key=" + tempSs.getId() + "&exportFormat=xlsx";
    var res = UrlFetchApp.fetch(url, {
      method: "get",
      headers: { "Authorization": "Bearer " + ScriptApp.getOAuthToken() },
      muteHttpExceptions: true
    });
    if (res && res.getResponseCode() === 200) {
      return res.getBlob().setName(compName.replace(/[^a-zA-Z0-9]/g, "_") + "_Master_Database_" + fileDate + ".xlsx");
    }
  } catch (e) {
    Logger.log("Temp Excel export note: " + e.message);
  } finally {
    if (tempSs) {
      try { DriveApp.getFileById(tempSs.getId()).setTrashed(true); } catch (_) {}
    }
  }
  return null;
}

function triggerWeeklyStoreBackup() {
  runScheduledCloudBackup("WEEKLY_AUTOMATED");
}

function triggerMonthlyStoreBackup() {
  runScheduledCloudBackup("MONTHLY_AUTOMATED");
}

function runScheduledCloudBackup(scheduleType) {
  try {
    var ss = null;
    var snap = null;
    try {
      snap = fetchSupabaseBackupSnapshot();
    } catch (sbErr) {
      Logger.log("Supabase backup snapshot failed, falling back to Google Sheets: " + sbErr.message);
    }

    var invoices = [];
    var products = [];
    var parties = [];
    var rawSettings = {};
    if (snap) {
      invoices = snap.invoices;
      products = snap.products;
      parties = snap.parties;
      rawSettings = snap.settings;
    } else {
      ss = getMasterSpreadsheet();
      invoices = readInvoicesFromSheet(ss);
      products = readInventoryFromSheet(ss);
      parties = readCustomersFromSheet(ss);
      rawSettings = readSettingsFromSheet(ss);
    }

    var props = PropertiesService.getScriptProperties();
    var sched = (rawSettings && rawSettings.backupSchedule) || {};
    var recipients = parseBackupRecipients([
      sched.targetEmail,
      sched.clientEmail,
      sched.recipients,
      props.getProperty("BACKUP_TARGET_EMAIL"),
      props.getProperty("BACKUP_CLIENT_EMAIL"),
      props.getProperty("BACKUP_RECIPIENTS"),
      rawSettings && rawSettings.company && rawSettings.company.email,
      "kandukurijagan99@gmail.com"
    ]);
    var targetEmail = recipients.join(",");

    var backupObj = {
      app: "Aaryan Aqua GST Billing & Store Management",
      version: "5.4.0",
      source: snap ? "supabase" : "google_sheets",
      exportDate: new Date().toISOString(),
      scheduleType: scheduleType,
      invoices: invoices,
      products: products,
      parties: parties,
      settings: rawSettings
    };

    var compName = (rawSettings && rawSettings.company && rawSettings.company.name) || "AARYAN_AQUA";
    var fileDate = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
    var excelBlob = null;
    if (snap) {
      excelBlob = buildTempExcelBlobFromData(compName, fileDate, invoices, products, parties);
    } else if (ss) {
      try {
        var url = "https://docs.google.com/feeds/download/spreadsheets/Export?key=" + ss.getId() + "&exportFormat=xlsx";
        var params = {
          method: "get",
          headers: { "Authorization": "Bearer " + ScriptApp.getOAuthToken() },
          muteHttpExceptions: true
        };
        var res = UrlFetchApp.fetch(url, params);
        if (res && res.getResponseCode() === 200) {
          excelBlob = res.getBlob().setName(compName.replace(/[^a-zA-Z0-9]/g, "_") + "_Master_Database_" + fileDate + ".xlsx");
        }
      } catch (eXls) {
        Logger.log("Automated spreadsheet export to xlsx error: " + eXls.message);
      }
    }

    handleEmailBackupRequest({
      email: targetEmail,
      recipients: recipients,
      backup: backupObj,
      excelBlob: excelBlob,
      scheduleType: scheduleType
    });
  } catch (err) {
    Logger.log("runScheduledCloudBackup error: " + err.message);
  }
}

function doGet(e) {
  return handleApiGet(e);
}

function doPost(e) {
  return handleApiPost(e);
}
