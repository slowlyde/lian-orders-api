"use strict";

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI || "";
const ADMIN_PIN = String(process.env.ADMIN_ACCESS_PIN || "2026");
const startedAtMs = Date.now();
let healthChecksCount = 0;

const ASHKELON_BOUNDS = Object.freeze({
  minLat: 31.61,
  maxLat: 31.73,
  minLon: 34.50,
  maxLon: 34.65
});

const OTHER_CITIES_REGEX =
  /\b(תל\s*אביב|יפו|ירושלים|חיפה|באר\s*שבע|אשדוד|ראשון\s*לציון|פתח\s*תקווה|נתניה|חולון|בת\s*ים|רמת\s*גן|בני\s*ברק|רחובות|הרצליה|כפר\s*סבא|רעננה|מודיעין|אילת|קריית\s*גת|נתיבות|שדרות|אופקים|גדרה|יבנה)\b/i;

// חלון הזמנות שבועי קבוע בשעון ישראל:
// יום ראשון (0) 08:00 עד יום רביעי (3) 15:00
function isOrderWindowOpenIsrael(date = new Date()) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jerusalem",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const parts = formatter.formatToParts(date);
  const map = {};
  parts.forEach((p) => {
    map[p.type] = p.value;
  });

  const dayMap = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6
  };

  const dayIndex = dayMap[map.weekday] ?? 0;
  const hour = Number(map.hour) || 0;
  const minute = Number(map.minute) || 0;
  const minutesFromWeekStart = dayIndex * 24 * 60 + hour * 60 + minute;

  const openMinute = 0 * 24 * 60 + 8 * 60;      // ראשון 08:00
  const closeMinute = 3 * 24 * 60 + 15 * 60;    // רביעי 15:00

  return minutesFromWeekStart >= openMinute && minutesFromWeekStart < closeMinute;
}

app.use(cors({ origin: true }));
app.use(express.json({ limit: "64kb" }));

const ipHits = new Map();
function rateLimitOrders(req, res, next) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxPerMinute = 10;

  const recent = (ipHits.get(ip) || []).filter((ts) => now - ts < windowMs);
  if (recent.length >= maxPerMinute) {
    return res.status(429).json({ ok: false, error: "יותר מדי בקשות בזמן קצר. נסה שוב בעוד דקה." });
  }
  recent.push(now);
  ipHits.set(ip, recent);
  return next();
}

const OrderSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, maxlength: 80 },
    phone: { type: String, default: "", maxlength: 20 },
    isDelivery: { type: Boolean, default: false },
    address: { type: String, default: "", maxlength: 140 },
    lat: { type: Number, default: null },
    lon: { type: Number, default: null },
    deliverySummary: { type: String, required: true, maxlength: 200 },
    paymentLabel: { type: String, required: true, maxlength: 80 },
    paymentSummary: { type: String, required: true, maxlength: 140 },
    itemsSummary: { type: String, required: true, maxlength: 4000 },
    notes: { type: String, default: "", maxlength: 300 },
    totalItems: { type: Number, required: true, min: 1, max: 500 },
    subtotal: { type: Number, required: true, min: 0, max: 100000 },
    delivery: { type: Number, required: true, min: 0, max: 500 },
    total: { type: Number, required: true, min: 0, max: 100500 },
    messageText: { type: String, default: "", maxlength: 5000 },
    status: {
      type: String,
      enum: ["חדשה", "בהכנה", "מוכן / נשלח", "בוטל"],
      default: "חדשה"
    },
    createdAt: { type: Date, default: Date.now, index: true }
  },
  { versionKey: false }
);

const Order = mongoose.model("Order", OrderSchema);

function requireAdminPin(req, res, next) {
  const providedPin = String(req.headers["x-admin-pin"] || "");
  if (!providedPin || providedPin !== ADMIN_PIN) {
    return res.status(401).json({ ok: false, error: "קוד גישה לא מורשה" });
  }
  return next();
}

function cleanText(val, maxLen) {
  return String(val ?? "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, maxLen);
}

async function verifyAshkelonAddressOnServer(rawAddress) {
  const cleaned = cleanText(rawAddress, 140);
  if (cleaned.length < 4) {
    return { valid: false, error: "הכתובת לא תקינה — יש להזין רחוב ומספר בית באשקלון." };
  }

  if (OTHER_CITIES_REGEX.test(cleaned)) {
    return { valid: false, error: "הכתובת לא תקינה — המשלוחים מתבצעים בתוך אשקלון בלבד." };
  }

  const hasHouseNumber = /\d{1,4}/.test(cleaned);
  const words = cleaned.replace(/[,\-]/g, " ").split(/\s+/).filter(Boolean);
  if (!hasHouseNumber || words.length < 2) {
    return { valid: false, error: "הכתובת לא תקינה — יש לציין שם רחוב ומספר בית באשקלון." };
  }

  const query = /אשקלון|ashkelon/i.test(cleaned) ? cleaned : `${cleaned}, אשקלון`;
  const url =
    "https://nominatim.openstreetmap.org/search?" +
    `format=json&addressdetails=1&limit=5&countrycodes=il&accept-language=he&q=${encodeURIComponent(query)}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "LianShabbatMenuOrdersServer/1.0"
      }
    });
    clearTimeout(timer);

    if (!res.ok) {
      return { valid: false, error: "הכתובת לא תקינה — לא ניתן לאמת את הכתובת כעת." };
    }

    const results = await res.json();
    if (!Array.isArray(results) || results.length === 0) {
      return { valid: false, error: "הכתובת לא תקינה — הכתובת לא נמצאה באשקלון." };
    }

    const matched = results.find((item) => {
      const lat = Number(item.lat);
      const lon = Number(item.lon);
      const addr = item.address || {};
      const cityText = String(
        addr.city || addr.town || addr.village || addr.municipality || addr.county || ""
      ).toLowerCase();
      const displayName = String(item.display_name || "").toLowerCase();

      const isAshkelonCity =
        cityText.includes("אשקלון") ||
        cityText.includes("ashkelon") ||
        displayName.includes("אשקלון") ||
        displayName.includes("ashkelon");

      const withinBounds =
        Number.isFinite(lat) &&
        Number.isFinite(lon) &&
        lat >= ASHKELON_BOUNDS.minLat &&
        lat <= ASHKELON_BOUNDS.maxLat &&
        lon >= ASHKELON_BOUNDS.minLon &&
        lon <= ASHKELON_BOUNDS.maxLon;

      return isAshkelonCity && withinBounds;
    });

    if (!matched) {
      return { valid: false, error: "הכתובת לא תקינה — המשלוחים מתבצעים בתוך אשקלון בלבד." };
    }

    const formattedAddress = /אשקלון/.test(cleaned) ? cleaned : `${cleaned}, אשקלון`;
    return {
      valid: true,
      formattedAddress,
      lat: Number(matched.lat),
      lon: Number(matched.lon)
    };
  } catch {
    return { valid: false, error: "הכתובת לא תקינה — לא הצלחנו לאמת שהכתובת קיימת באשקלון." };
  }
}

app.get("/api/health", (req, res) => {
  healthChecksCount += 1;
  res.status(200).json({
    ok: true,
    service: "lian-orders-api",
    dbConnected: mongoose.connection.readyState === 1,
    orderWindowOpen: isOrderWindowOpenIsrael(new Date()),
    uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    healthChecksCount,
    checkedAt: new Date().toISOString()
  });
});

// קבלת הזמנה חדשה מכל לקוח ומכל מכשיר ושמירה ב-MongoDB
app.post("/api/orders", rateLimitOrders, async (req, res) => {
  try {
    if (!isOrderWindowOpenIsrael(new Date())) {
      return res.status(403).json({
        ok: false,
        error: "ההזמנות סגורות כעת. האתר נפתח בכל יום ראשון ב-08:00 ונסגר ביום רביעי ב-15:00 (שעון ישראל)."
      });
    }

    const body = req.body || {};
    const orderNumber = cleanText(body.orderNumber, 40);
    const name = cleanText(body.name, 80);
    const phone = cleanText(body.phone, 20);
    const isDelivery = Boolean(body.isDelivery);
    let address = cleanText(body.address, 140);
    let lat = typeof body.lat === "number" && Number.isFinite(body.lat) ? body.lat : null;
    let lon = typeof body.lon === "number" && Number.isFinite(body.lon) ? body.lon : null;
    let deliverySummary = cleanText(body.deliverySummary, 200);
    const paymentLabel = cleanText(body.paymentLabel, 80);
    const paymentSummary = cleanText(body.paymentSummary, 140);
    const itemsSummary = cleanText(body.itemsSummary, 4000);
    const notes = cleanText(body.notes, 300);
    const messageText = cleanText(body.messageText, 5000);

    const totalItems = Number(body.totalItems);
    const subtotal = Number(body.subtotal);
    const delivery = Number(body.delivery);
    const total = Number(body.total);

    if (!orderNumber || name.length < 2 || !itemsSummary) {
      return res.status(400).json({ ok: false, error: "נתוני הזמנה חסרים או לא תקינים" });
    }

    if (
      !Number.isFinite(totalItems) || totalItems < 1 ||
      !Number.isFinite(subtotal) || subtotal < 0 ||
      !Number.isFinite(delivery) || delivery < 0 ||
      !Number.isFinite(total) || total < 0
    ) {
      return res.status(400).json({ ok: false, error: "סכומים או כמויות לא תקינים" });
    }

    if (isDelivery) {
      const addrCheck = await verifyAshkelonAddressOnServer(address);
      if (!addrCheck.valid) {
        return res.status(400).json({ ok: false, error: addrCheck.error || "הכתובת לא תקינה" });
      }
      address = addrCheck.formattedAddress;
      lat = addrCheck.lat;
      lon = addrCheck.lon;
      deliverySummary = `משלוח באשקלון (${address}) — ${delivery} ₪`;
    } else {
      address = "";
      lat = null;
      lon = null;
    }

    const saved = await Order.findOneAndUpdate(
      { orderNumber },
      {
        $setOnInsert: {
          orderNumber,
          name,
          phone,
          isDelivery,
          address,
          lat,
          lon,
          deliverySummary,
          paymentLabel,
          paymentSummary,
          itemsSummary,
          notes,
          totalItems,
          subtotal,
          delivery,
          total,
          messageText,
          status: "חדשה",
          createdAt: new Date()
        }
      },
      { upsert: true, new: true }
    );

    return res.status(201).json({ ok: true, order: saved });
  } catch (err) {
    console.error("Error saving order:", err);
    return res.status(500).json({ ok: false, error: "שגיאה בשמירת ההזמנה במסד הנתונים" });
  }
});

// שליפת כל ההזמנות לדף המנהלת בלייב
app.get("/api/orders", requireAdminPin, async (req, res) => {
  try {
    const orders = await Order.find({}).sort({ createdAt: -1 }).limit(500).lean();
    return res.json({ ok: true, orders });
  } catch (err) {
    console.error("Error fetching orders:", err);
    return res.status(500).json({ ok: false, error: "שגיאה בטעינת ההזמנות" });
  }
});

// עדכון סטטוס הזמנה
app.patch("/api/orders/:orderNumber/status", requireAdminPin, async (req, res) => {
  try {
    const orderNumber = cleanText(req.params.orderNumber, 40);
    const status = cleanText(req.body?.status, 30);
    const allowed = ["חדשה", "בהכנה", "מוכן / נשלח", "בוטל"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ ok: false, error: "סטטוס לא תקין" });
    }

    const updated = await Order.findOneAndUpdate(
      { orderNumber },
      { $set: { status } },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(404).json({ ok: false, error: "ההזמנה לא נמצאה" });
    }
    return res.json({ ok: true, order: updated });
  } catch (err) {
    console.error("Error updating status:", err);
    return res.status(500).json({ ok: false, error: "שגיאה בעדכון סטטוס" });
  }
});

// מחיקת הזמנה בודדת
app.delete("/api/orders/:orderNumber", requireAdminPin, async (req, res) => {
  try {
    const orderNumber = cleanText(req.params.orderNumber, 40);
    await Order.deleteOne({ orderNumber });
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error deleting order:", err);
    return res.status(500).json({ ok: false, error: "שגיאה במחיקת הזמנה" });
  }
});

// מחיקת כל ההזמנות
app.delete("/api/orders", requireAdminPin, async (req, res) => {
  try {
    await Order.deleteMany({});
    return res.json({ ok: true });
  } catch (err) {
    console.error("Error clearing orders:", err);
    return res.status(500).json({ ok: false, error: "שגיאה בניקוי ההזמנות" });
  }
});

async function startServer() {
  if (!MONGODB_URI) {
    console.error("Missing MONGODB_URI environment variable.");
    process.exit(1);
  }
  await mongoose.connect(MONGODB_URI);
  console.log("Connected to MongoDB");
  app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Startup error:", err);
  process.exit(1);
});
