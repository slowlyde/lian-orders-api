"use strict";

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI || "";
const ADMIN_PIN = String(process.env.ADMIN_ACCESS_PIN || "2026");

app.use(cors({ origin: true }));
app.use(express.json({ limit: "64kb" }));

// הגנה בסיסית על Rate Limit בזיכרון לשליחת הזמנות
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

app.get("/api/health", (req, res) => {
  res.json({ ok: true, dbConnected: mongoose.connection.readyState === 1 });
});

// קבלת הזמנה חדשה מכל לקוח ומכל מכשיר ושמירה ב-MongoDB
app.post("/api/orders", rateLimitOrders, async (req, res) => {
  try {
    const body = req.body || {};
    const orderNumber = cleanText(body.orderNumber, 40);
    const name = cleanText(body.name, 80);
    const phone = cleanText(body.phone, 20);
    const isDelivery = Boolean(body.isDelivery);
    const address = cleanText(body.address, 140);
    const deliverySummary = cleanText(body.deliverySummary, 200);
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

    const saved = await Order.findOneAndUpdate(
      { orderNumber },
      {
        $setOnInsert: {
          orderNumber,
          name,
          phone,
          isDelivery,
          address,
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
