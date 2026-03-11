const FB_PIXEL_ID      = "1409260700949296";          // TODO: Vedatarang Meta Pixel ID
const FB_ACCESS_TOKEN  = "EAALwxalNNZBgBQ5ZASwOu8bmMNqrgDQuYeZCoNx0bf5VEtLfX9h8AusxN4VpPpZBSZBOet7vD49uCfuVt5ZAmzUE8CiuPZCZConxghDQXjIeQ5KrkkkZAZCDGCsZAMV9XpMMZCZCR6P8ECqZA0pZCDUWniYO5xZC8IanPJzgf4avMI1pt1M6Il6e2eJXFxRv2uXl8JXc5AZDZD";   // TODO: Vedatarang Meta CAPI Access Token
const FB_API_VERSION   = "v24.0";
const FB_API_URL       = `https://graph.facebook.com/${FB_API_VERSION}/${FB_PIXEL_ID}/events`;

const ATTRIBUTE        = "Vedatarang - Sacred Blueprint Reading";
const EVENT_SOURCE_URL = "https://vedatarang.com/checkout"; // TODO: Update to actual checkout page URL

// ── PRICE CONTROLLED ENTIRELY BY BACKEND ─────────────────
// Frontend sends no amount. Worker enforces ₹1001 always.
const PRODUCT_PRICE    = 1001.00;   // INR — single fixed price, no addons
const PRODUCT_ID       = "sacred_blueprint_reading";
const CURRENCY         = "INR";


// ── Razorpay Keys (Test — replace with live before launch) ─
const RZP_KEY    = "rzp_live_SPq3JUKW4BwJpU";   // TODO: Vedatarang live key
const RZP_SECRET = "uQJO0fpZe1ogyQN7ScuAXvoI";    // TODO: Vedatarang live secret
// const RZP_KEY    = "rzp_test_wd5p3uqcyA57W3";
// const RZP_SECRET = "lBp8GkRSzOJuh9T1esBU1oAC";

// ── Webhook / Pabbly ──────────────────────────────────────
// const WEBHOOK_URL = "https://connect.pabbly.com/workflow/sendwebhookdata/YOUR_PABBLY_URL"; // TODO: Vedatarang Pabbly
const WEBHOOK_URL = "https://webhook.site/ecba20ae-420c-4ff1-a8a3-819a5106cd4f"; // dev/test fallback

// ─── RESPONSE HEADERS ─────────────────────────────────────
const responseHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ─── LOGGER ───────────────────────────────────────────────
const globalLog = {
  info: (message, data = {}) =>
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: "INFO", message, ...data })),
  error: (message, error = {}, data = {}) =>
    console.error(JSON.stringify({ timestamp: new Date().toISOString(), level: "ERROR", message,
      error: error.message || String(error), stack: error.stack || "", ...data })),
  debug: (message, data = {}) =>
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: "DEBUG", message, ...data })),
  warn: (message, data = {}) =>
    console.warn(JSON.stringify({ timestamp: new Date().toISOString(), level: "WARN", message, ...data })),
};

function truncate(str, maxLength = 256) {
  if (typeof str !== "string") str = JSON.stringify(str);
  return str.length > maxLength ? str.slice(0, maxLength - 3) + "..." : str;
}

// ─── ROUTER ───────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    globalLog.info("Incoming request", { method: request.method, pathname, url: request.url });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: responseHeaders });
    }

    if (request.method === "GET" && pathname === "/") {
      return new Response(JSON.stringify({ message: "Vedatarang Payment Worker is running 🕉️" }),
        { status: 200, headers: responseHeaders });
    }

    if (request.method === "POST" && pathname === "/create-pending-order") return createPendingOrder(request, env, ctx);
    if (request.method === "POST" && pathname === "/create-order")          return createOrder(request, env, ctx);
    if (request.method === "POST" && pathname === "/verify-payment")        return verifyPayment(request, env, ctx);
    if (request.method === "POST" && pathname === "/razorpay-webhook")      return handleRazorpayWebhook(request, env, ctx);
    if (request.method === "GET"  && pathname.startsWith("/status/"))       return getPaymentStatus(request, env);

    return new Response(JSON.stringify({ error: "Not Found" }), { status: 404, headers: responseHeaders });
  },
};

// ─── KV: STORE PAYMENT STATUS ─────────────────────────────
async function storePaymentStatus(env, paymentId, status, details = {}) {
  try {
    if (!env.PAYMENTS) {
      globalLog.warn("KV storage not available (PAYMENTS binding missing)", { paymentId, status });
      return;
    }

    const key = `payment_${paymentId}`;
    const existingData = await env.PAYMENTS.get(key);

    if (existingData) {
      try {
        const existing = JSON.parse(existingData);
        if (existing.status === "success" && status !== "success") {
          globalLog.warn("❌ BLOCKED: Attempted to downgrade from success to " + status, {
            paymentId, existing_status: existing.status, attempted_status: status,
            existing_processed_by: existing.processed_by, attempted_processed_by: details.processed_by,
          });
          return;
        }
        if (existing.status === "success" && status === "success") {
          globalLog.info("ℹ️ Payment already marked success — skipping duplicate", {
            paymentId, first_success: existing.timestamp, first_processed_by: existing.processed_by,
          });
          return;
        }
      } catch (parseError) {
        globalLog.warn("Failed to parse existing KV data, proceeding", { paymentId, parseError: parseError.message });
      }
    }

    const minimalData = {
      status,
      order_id:   details.razorpay_order_id || details.event_id || paymentId,
      payment_id: details.razorpay_payment_id || paymentId,
      amount:     details.totalValue || details.totalAmount || PRODUCT_PRICE,
      processed_by: details.processed_by || "unknown",
      timestamp:  new Date().toISOString(),
    };

    await env.PAYMENTS.put(key, JSON.stringify(minimalData), { expirationTtl: 604800 }); // 7 days

    globalLog.info("✅ Payment status stored", {
      paymentId, status,
      data_size: JSON.stringify(minimalData).length + " bytes",
      previous_status: existingData ? JSON.parse(existingData).status : "new",
    });

    // Archive full debug data on success (1-day expiry)
    if (status === "success" && Object.keys(details).length > 5) {
      await env.PAYMENTS.put(`payment_full_${paymentId}`, JSON.stringify(details), { expirationTtl: 86400 });
      globalLog.debug("Full payment data archived", { paymentId });
    }
  } catch (error) {
    globalLog.error("Error storing payment status (non-blocking)", error, { paymentId, status });
  }
}

// ─── KV: GET PAYMENT STATUS ───────────────────────────────
async function getPaymentStatusFromKV(env, paymentId) {
  try {
    if (!env.PAYMENTS) { globalLog.warn("KV not available for get", { paymentId }); return null; }
    const value = await env.PAYMENTS.get(`payment_${paymentId}`);
    const parsed = value ? JSON.parse(value) : null;
    globalLog.debug("Retrieved payment status from KV", { paymentId, status: parsed?.status });
    return parsed;
  } catch (error) {
    globalLog.error("Error retrieving payment status from KV", error, { paymentId });
    return null;
  }
}

// ─── KV: FB PURCHASE DEDUPLICATION ────────────────────────
async function isFacebookEventSent(env, paymentId) {
  try {
    if (!env.PAYMENTS) return false;
    return (await env.PAYMENTS.get(`fb_purchase_${paymentId}`)) !== null;
  } catch (error) {
    globalLog.error("Error checking FB event status", error, { paymentId });
    return false;
  }
}

async function markFacebookEventSent(env, paymentId) {
  try {
    if (!env.PAYMENTS) { globalLog.warn("KV not available — cannot mark FB event"); return false; }
    await env.PAYMENTS.put(`fb_purchase_${paymentId}`, new Date().toISOString(), { expirationTtl: 604800 });
    globalLog.info("✅ FB Purchase event marked as sent", { paymentId });
    return true;
  } catch (error) {
    globalLog.error("Error marking FB event", error, { paymentId });
    return false;
  }
}

// ─── FACEBOOK CAPI: InitiateCheckout ──────────────────────
async function sendFacebookConversionForInitiate(contents, num_items, hashedUserData, utmData, value, order_id, request) {
  try {
    globalLog.info("Sending Facebook InitiateCheckout event", { event_id: order_id });

    const formattedContents = contents.map(({ id, quantity, price }) => ({ id, quantity, item_price: price }));

    const user_data = {
      client_ip_address: request.headers.get("CF-Connecting-IP") || "Unknown",
      client_user_agent: request.headers.get("User-Agent") || "Unknown",
    };
    if (hashedUserData?.em) user_data.em = [hashedUserData.em];
    if (hashedUserData?.ph) user_data.ph = [hashedUserData.ph];
    if (utmData?.fbclid)    user_data.fbc = utmData.fbclid;
    if (utmData?.fbp)       user_data.fbp = utmData.fbp;

    const payload = {
      event_name:        "InitiateCheckout",
      event_time:        Math.floor(Date.now() / 1000),
      event_id:          order_id,
      action_source:     "website",
      event_source_url:  EVENT_SOURCE_URL,
      user_data,
      custom_data: {
        currency:   CURRENCY,
        value:      parseFloat(value) || PRODUCT_PRICE,
        contents:   formattedContents,
        num_items:  num_items || 1,
      },
    };

    globalLog.debug("FB InitiateCheckout payload", { payload: JSON.stringify(payload), event_id: order_id });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    let response;
    try {
      response = await fetch(FB_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: [payload], access_token: FB_ACCESS_TOKEN }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const result = await response.json().catch(e => { throw new Error(`FB JSON parse error: ${e.message}`); });
    globalLog.info("FB InitiateCheckout response", { status: response.status, result, event_id: order_id });

    if (!response.ok) throw new Error(`Facebook API error: ${JSON.stringify(result)}`);
    return result;
  } catch (error) {
    globalLog.error("Error in sendFacebookConversionForInitiate", error, { event_id: order_id });
    return { success: false, error: error.message };
  }
}

// ─── FACEBOOK CAPI: Purchase (deduplicated) ───────────────
async function sendFacebookConversionForPurchase(paymentData, request, env) {
  const eventId = paymentData.razorpay_payment_id;
  try {
    const alreadySent = await isFacebookEventSent(env, eventId);
    if (alreadySent) {
      globalLog.warn("⚠️ FB Purchase event ALREADY sent — SKIPPING", { event_id: eventId });
      return { success: true, skipped: true, reason: "already_sent" };
    }

    if (!paymentData.razorpay_order_id || !paymentData.razorpay_payment_id) {
      throw new Error("Missing required payment data fields for FB Purchase");
    }

    const formattedContents = (paymentData?.contents || []).map(({ id, quantity, price }) => ({ id, quantity, item_price: price }));

    const user_data = {
      client_ip_address: request.headers.get("CF-Connecting-IP") || "Unknown",
      client_user_agent: request.headers.get("User-Agent") || "Unknown",
    };
    if (paymentData.hashedUserData?.em) user_data.em = [paymentData.hashedUserData.em];
    if (paymentData.hashedUserData?.ph) user_data.ph = [paymentData.hashedUserData.ph];
    if (paymentData.utmData?.fbclid)    user_data.fbc = paymentData.utmData.fbclid;
    if (paymentData.utmData?.fbp)       user_data.fbp = paymentData.utmData.fbp;

    const purchaseValue = (paymentData.contents || []).reduce((acc, item) => acc + (item.price * item.quantity), 0) || PRODUCT_PRICE;

    const data = {
      event_name:       "Purchase",
      event_time:       Math.floor(Date.now() / 1000),
      event_id:         eventId,
      action_source:    "website",
      event_source_url: EVENT_SOURCE_URL,
      user_data,
      custom_data: {
        currency:   CURRENCY,
        value:      purchaseValue,
        contents:   formattedContents,
        num_items:  paymentData.num_items || 1,
        order_id:   paymentData.razorpay_order_id,
        payment_id: paymentData.razorpay_payment_id,
      },
    };

    globalLog.debug("FB Purchase payload prepared", { payload: JSON.stringify(data), event_id: eventId });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    let fbResponse;
    try {
      fbResponse = await fetch(FB_API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data: [data], access_token: FB_ACCESS_TOKEN }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const result = await fbResponse.json().catch(e => { throw new Error(`FB Purchase JSON parse: ${e.message}`); });
    globalLog.info("FB Purchase API response", { status: fbResponse.status, result, event_id: eventId });

    if (!fbResponse.ok) throw new Error(`Facebook Purchase API error: ${JSON.stringify(result)}`);

    await markFacebookEventSent(env, eventId);
    globalLog.info("✅ Facebook Purchase event sent & marked", { event_id: eventId });
    return { success: true, result };
  } catch (error) {
    globalLog.error("❌ FB Conversion Purchase API Error", error, { event_id: eventId });
    return { success: false, error: error.message };
  }
}

// ─── RAZORPAY SIGNATURE VERIFICATION ──────────────────────
async function verifyRazorpaySignature(body, signature, secret) {
  try {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const hmac = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
    const hmacHex = Array.from(new Uint8Array(hmac)).map(b => b.toString(16).padStart(2, "0")).join("");
    const isValid = hmacHex === signature;
    globalLog.info("Razorpay signature verification", { isValid });
    return isValid;
  } catch (error) {
    globalLog.error("Error in verifyRazorpaySignature", error);
    return false;
  }
}

// ─── WEBHOOK SENDER (Pabbly / any endpoint) ───────────────
async function sendToWebhook(data, eventId, logPrefix = "Webhook", ctx) {
  const maxRetries = 3;
  let lastError = null;
  const { utmData, ...restOfData } = data;

  // Append UTM params as query string (Pabbly reads them from URL)
  let webhookUrl = WEBHOOK_URL;
  if (utmData && Object.keys(utmData).length) {
    const params = new URLSearchParams();
    Object.entries(utmData).forEach(([k, v]) => { if (v) params.append(k, v); });
    webhookUrl += (webhookUrl.includes("?") ? "&" : "?") + params.toString();
    globalLog.info("UTM params appended to webhook URL", { utmData, fullUrl: truncate(webhookUrl) });
  }

  const sendPromise = async () => {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const payload = { ...restOfData, ...(utmData || {}), event_id: eventId, timestamp: new Date().toISOString(), attempt };
      globalLog.info(`${logPrefix} attempt ${attempt}`, { url: truncate(webhookUrl), payload: truncate(JSON.stringify(payload)), eventId });

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 20000);
      try {
        const res = await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const responseText = await res.text().catch(() => "Failed to read response body");
        globalLog.info(`${logPrefix} response (attempt ${attempt})`, { status: res.status, responseBody: truncate(responseText), eventId });
        if (res.ok) { globalLog.info(`${logPrefix} success`, { eventId }); return { success: true }; }
        lastError = { status: res.status, body: responseText };
        globalLog.warn(`${logPrefix} failed — retrying`, { remaining: maxRetries - attempt, eventId });
      } catch (error) {
        lastError = error;
        if (error.name === "AbortError") globalLog.warn(`${logPrefix} timeout (attempt ${attempt})`, { eventId });
        else globalLog.error(`${logPrefix} error (attempt ${attempt})`, error, { eventId });
      } finally {
        clearTimeout(timeoutId);
      }
      if (attempt < maxRetries) await new Promise(res => setTimeout(res, 2000 * attempt));
    }
    globalLog.error(`${logPrefix} exhausted all retries`, lastError, { eventId });
    return { success: false, error: lastError };
  };

  if (ctx) { ctx.waitUntil(sendPromise()); }
  else { return await sendPromise(); }
}

// ─── ROUTE: POST /create-pending-order ────────────────────
// Called on Step 1 completion to register lead intent before payment
async function createPendingOrder(request, env, ctx) {
  try {
    const rawBody = await request.text();
    let body;
    try { body = JSON.parse(rawBody); }
    catch (e) { throw new Error(`Invalid JSON: ${e.message}`); }

    body.attribute = ATTRIBUTE;
    globalLog.info("Creating pending order (lead captured)", { event_id: body.event_id, email: body.userDetails?.email });

    const pendingId = `pending_${Date.now()}`;
    await storePaymentStatus(env, pendingId, "pending", {
      event_id: body.event_id,
      processed_by: "createPendingOrder",
    });


    return new Response(JSON.stringify({ message: "Lead captured!", event_id: body.event_id }),
      { status: 200, headers: responseHeaders });
  } catch (error) {
    globalLog.error("Error in createPendingOrder", error);
    return new Response(JSON.stringify({ error: "Failed to capture lead", details: error.message }),
      { status: 500, headers: responseHeaders });
  }
}

// ─── ROUTE: POST /create-order ────────────────────────────
// Amount is ALWAYS enforced server-side. Frontend value is IGNORED.
async function createOrder(request, env, ctx) {
  try {
    const body = await request.json();
    globalLog.info("Creating Razorpay order", { body: truncate(body) });

    const { contents, num_items, hashedUserData, utmData, userDetails } = body;

    // ── SERVER ENFORCES PRICE — frontend amount/value is completely ignored ──
    const totalAmount = PRODUCT_PRICE;
    const amount      = Math.round(totalAmount * 100); // Razorpay needs paise

    globalLog.info("🔒 Price enforced by backend", { totalAmount, amount_paise: amount });

    // ── Razorpay allows max 15 notes keys — fields are merged to stay within limit ──
    const q = userDetails?.questions || {};
    const notes = {
      // 1. Customer identity
      user_name:      truncate(userDetails?.name || ""),
      user_email:     truncate(userDetails?.email || ""),
      user_phone:     truncate(userDetails?.phone || ""),
      // 2. Birth + location details packed into one string
      birth_details:  truncate(
        `DOB:${userDetails?.dob || ""} | TOB:${userDetails?.birthTimeUnknown ? "Unknown" : (userDetails?.tob || "")} | POB:${userDetails?.pob || ""}`
      ),
      // 3. Reading preferences
      language:       truncate(userDetails?.language || ""),
      focus_areas:    truncate((userDetails?.focusAreas || []).join(", ")),
      // 4. Questions packed into two keys (Q1+Q2, Q3+Q4+Q5)
      questions_1_2:  truncate(`Q1:${q.q1 || ""} | Q2:${q.q2 || ""}`),
      questions_3_4_5:truncate(`Q3:${q.q3 || ""} | Q4:${q.q4 || ""} | Q5:${q.q5 || ""}`),
      // 5. UTM tracking (most important 4 params)
      utm_source:     truncate(utmData?.utm_source || ""),
      utm_medium:     truncate(utmData?.utm_medium || ""),
      utm_campaign:   truncate(utmData?.utm_campaign || ""),
      utm_content:    truncate(utmData?.utm_content || ""),
      // 6. Meta ad tracking
      fbclid:         truncate(utmData?.fbclid || ""),
      fbp:            truncate(utmData?.fbp || ""),
      // 7. Product label + timestamp
      attribute:      ATTRIBUTE,
      timestamp:      truncate(new Date().toISOString()),
    };
    // Verify exactly 15 keys at runtime (safety guard)
    const noteCount = Object.keys(notes).length;
    if (noteCount > 15) globalLog.warn("⚠️ Notes exceed Razorpay 15-key limit", { noteCount });
    else globalLog.debug("✅ Notes key count within limit", { noteCount });

    // Create Razorpay order
    const auth = btoa(`${RZP_KEY}:${RZP_SECRET}`);
    let razorpayResponse;
    try {
      razorpayResponse = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount, currency: CURRENCY, notes }),
      });
      if (!razorpayResponse.ok) {
        const err = await razorpayResponse.json().catch(() => ({}));
        throw new Error(`Razorpay API error: ${err.error?.description || "Unknown error"}`);
      }
    } catch (rzpError) {
      throw new Error(`Failed to create Razorpay order: ${rzpError.message}`);
    }

    const data = await razorpayResponse.json();
    globalLog.info("✅ Razorpay order created", { order_id: data.id, amount: totalAmount });

    // Store pending status
    await storePaymentStatus(env, data.id, "pending", {
      totalAmount,
      event_id: data.id,
      processed_by: "createOrder",
    });

    // Fire CAPI InitiateCheckout (non-blocking)
    sendFacebookConversionForInitiate(
      contents || [{ id: PRODUCT_ID, quantity: 1, price: PRODUCT_PRICE }],
      num_items || 1,
      hashedUserData,
      utmData || {},
      totalAmount,
      data.id,
      request
    ).then(fbResult => {
      if (!fbResult?.success) globalLog.warn("FB InitiateCheckout failed (non-blocking)", { order_id: data.id, error: fbResult?.error });
    }).catch(err => globalLog.error("Unexpected error in FB InitiateCheckout", err));

    return new Response(JSON.stringify({
      ...data,
      totalAmount,
      contents: contents || [{ id: PRODUCT_ID, quantity: 1, price: PRODUCT_PRICE }],
      currency: CURRENCY,
      event_id: data.id,
      notes,
    }), { status: 200, headers: responseHeaders });

  } catch (error) {
    globalLog.error("Error in createOrder", error);
    return new Response(JSON.stringify({ error: "Failed to create order", details: error.message }),
      { status: 500, headers: responseHeaders });
  }
}

// ─── ROUTE: POST /verify-payment ──────────────────────────
async function verifyPayment(request, env, ctx) {
  globalLog.info("✅ verifyPayment entered");
  let paymentData;
  try {
    paymentData = await request.json();
    globalLog.info("📦 Incoming payment data", {
      razorpay_order_id:   paymentData.razorpay_order_id,
      razorpay_payment_id: paymentData.razorpay_payment_id,
    });
  } catch (err) {
    globalLog.error("❌ Failed to parse JSON in verifyPayment", err);
    return new Response("Invalid JSON", { status: 400, headers: responseHeaders });
  }

  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    contents,
    num_items,
    hashedUserData,
    utmData,
    userDetails,
  } = paymentData;

  // ── Use backend-enforced amount for all downstream tracking ──
  const totalValue = PRODUCT_PRICE;

  // 1. Signature Verification
  const sigBody     = `${razorpay_order_id}|${razorpay_payment_id}`;
  const sigValid    = await verifyRazorpaySignature(sigBody, razorpay_signature, RZP_SECRET);

  if (!sigValid) {
    globalLog.warn("⚠️ Signature verification FAILED", { razorpay_payment_id });
    await storePaymentStatus(env, razorpay_payment_id, "failed", {
      razorpay_order_id,
      error: "Invalid Signature",
      processed_by: "verifyPayment",
    });
    return new Response(JSON.stringify({ status: "failure", message: "Invalid payment signature" }),
      { status: 400, headers: responseHeaders });
  }

  globalLog.info("✅ Razorpay signature valid", { razorpay_payment_id, razorpay_order_id });

  // 2. Store success in KV (dual-key: order_id + payment_id)
  const statusData = {
    razorpay_order_id,
    razorpay_payment_id,
    totalValue,
    processed_by: "verifyPayment",
    processed_at: new Date().toISOString(),
  };
  await storePaymentStatus(env, razorpay_order_id,   "success", statusData);
  await storePaymentStatus(env, razorpay_payment_id, "success", statusData);

  // 3. Send FB CAPI Purchase (deduplicated)
  const fbPurchaseData = {
    razorpay_order_id,
    razorpay_payment_id,
    currency: CURRENCY,
    contents: contents || [{ id: PRODUCT_ID, quantity: 1, price: PRODUCT_PRICE }],
    num_items: num_items || 1,
    hashedUserData,
    utmData,
  };
  const fbResult = await sendFacebookConversionForPurchase(fbPurchaseData, request, env);
  globalLog.info("FB Purchase event result", { fbResult, event_id: razorpay_payment_id });

  // 4. Send full data to Pabbly webhook (non-blocking)
  const webhookPayload = {
    status:              "success",
    razorpay_order_id,
    razorpay_payment_id,
    amount:              totalValue,
    currency:            CURRENCY,
    attribute:           ATTRIBUTE,
    // Customer info
    user_name:           userDetails?.name || "",
    user_email:          userDetails?.email || "",
    user_phone:          userDetails?.phone || "",
    // Astrology details
    date_of_birth:       userDetails?.dob || "",
    time_of_birth:       userDetails?.tob || "",
    birth_time_unknown:  userDetails?.birthTimeUnknown || false,
    place_of_birth:      userDetails?.pob || "",
    language:            userDetails?.language || "",
    focus_areas:         (userDetails?.focusAreas || []).join(", "),
    // Questions
    question_1:          userDetails?.questions?.q1 || "",
    question_2:          userDetails?.questions?.q2 || "",
    question_3:          userDetails?.questions?.q3 || "",
    question_4:          userDetails?.questions?.q4 || "",
    question_5:          userDetails?.questions?.q5 || "",
    // Tracking
    contents,
    num_items:           num_items || 1,
    utmData,
    facebook_event_sent: fbResult.success ? "yes" : "no",
    timestamp:           new Date().toISOString(),
  };

  globalLog.info("🚀 Sending success webhook to Pabbly", { event_id: razorpay_payment_id, fb_sent: fbResult.success });
  ctx.waitUntil(sendToWebhook(webhookPayload, razorpay_payment_id, "Verify success", ctx));

  return new Response(JSON.stringify({
    status:         "success",
    message:        "Payment verified, events fired, webhook sent 🕉️",
    event_id:       razorpay_payment_id,
    facebook_sent:  fbResult.success,
  }), { status: 200, headers: responseHeaders });
}

// ─── ROUTE: POST /razorpay-webhook ────────────────────────
// Backup handler — Razorpay fires this server-to-server on payment.captured
// Facebook Purchase is NOT re-fired here (already done in verifyPayment)
async function handleRazorpayWebhook(request, env, ctx) {
  try {
    const rawBody = await request.text();
    let payload;
    try { payload = JSON.parse(rawBody); }
    catch (e) { throw new Error(`Failed to parse webhook payload: ${e.message}`); }

    // Only handle payment.captured
    if (payload.event !== "payment.captured") {
      globalLog.info("Webhook ignored — not payment.captured", { event: payload.event });
      return new Response("OK", { status: 200 });
    }

    const { event, payload: { payment: { entity } } } = payload;
    const paymentId = entity.id;

    globalLog.info("Razorpay webhook received", { event, paymentId });

    const stored = await getPaymentStatusFromKV(env, paymentId);
    if (stored?.status === "success") {
      globalLog.info("⚠️ Webhook ignored — already processed by verifyPayment", {
        paymentId, processed_by: stored.processed_by, processed_at: stored.processed_at,
      });
      return new Response("OK", { status: 200 });
    }

    const newStatus = entity.status === "captured" ? "success" : "failed";

    // Store status (Facebook NOT fired here — only verifyPayment fires CAPI)
    await storePaymentStatus(env, paymentId, newStatus, {
      razorpay_status:  entity.status,
      razorpay_order_id: entity.order_id,
      amount:           entity.amount / 100,
      processed_by:     "razorpay_webhook_backup",
    });

    globalLog.info("✅ Webhook backup processed (FB already sent by verifyPayment)", { paymentId, newStatus });

    if (newStatus === "success") {
      ctx.waitUntil(sendToWebhook({
        status:                    newStatus,
        paymentId,
        razorpay_order_id:         entity.order_id,
        amount:                    entity.amount / 100,
        event,
        notes:                     entity.notes,
        utmData:                   {},
        source:                    "razorpay_webhook_backup",
        facebook_event_sent_by:    "verifyPayment",
        attribute:                 ATTRIBUTE,
      }, paymentId, "Pabbly backup from webhook", ctx));
    }

    return new Response("OK", { status: 200 });
  } catch (error) {
    globalLog.error("Razorpay webhook processing error", error);
    return new Response("Internal error", { status: 500 });
  }
}

// ─── ROUTE: GET /status/:paymentId ────────────────────────
async function getPaymentStatus(request, env) {
  try {
    const paymentId = new URL(request.url).pathname.split("/").pop();
    const stored    = await getPaymentStatusFromKV(env, paymentId);

    if (!stored) {
      globalLog.warn("No KV status found — querying Razorpay API", { paymentId });
      const auth        = btoa(`${RZP_KEY}:${RZP_SECRET}`);
      const apiResponse = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`,
        { method: "GET", headers: { Authorization: `Basic ${auth}` } });
      if (!apiResponse.ok) throw new Error(`Razorpay API fetch failed: ${await apiResponse.text()}`);
      const details = await apiResponse.json();
      const status  = details.status === "captured" ? "success" : "pending";
      globalLog.info("Status from Razorpay API", { paymentId, status, amount: details.amount / 100 });
      return new Response(JSON.stringify({ status, amount: details.amount / 100, notes: details.notes, event_id: paymentId }),
        { status: 200, headers: responseHeaders });
    }

    globalLog.info("Returning stored payment status", { paymentId, status: stored.status });
    return new Response(JSON.stringify({ ...stored, event_id: stored.event_id || paymentId }),
      { status: 200, headers: responseHeaders });

  } catch (error) {
    globalLog.error("Status check error", error);
    return new Response(JSON.stringify({ status: "error", error: error.message }),
      { status: 500, headers: responseHeaders });
  }
}
