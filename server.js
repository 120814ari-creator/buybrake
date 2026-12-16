const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SERPAPI_KEY = process.env.SERPAPI_KEY || '';

app.use(express.json());
app.use((req, res, next) => {
res.setHeader('Access-Control-Allow-Origin', '*');
res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
if (req.method === 'OPTIONS') return res.sendStatus(204);
next();
});

// הגשת קובץ האפליקציה הראשי עם אותו עיצוב בדיוק
app.get('/', (req, res) => {
res.sendFile(path.join(__dirname, 'buybrake_consumer_app.html'));
});

function parseNumericPrice(raw) {
if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
const cleaned = String(raw || '').replace(/[^\d.]/g, '');
const num = Math.round(Number(cleaned));
return Number.isFinite(num) && num >= 5 && num <= 10000000 ? num : 0;
}

// שליפת תוצאות אמיתיות מ-Google Shopping ישראל (דרך SerpApi)
async function searchLiveGoogleShoppingIL(query) {
if (!SERPAPI_KEY) return null;

const params = new URLSearchParams({
engine: 'google_shopping',
q: query,
gl: 'il',
hl: 'iw',
currency: 'ILS',
api_key: SERPAPI_KEY
});

const response = await fetch(`https://serpapi.com/search.json?${params.toString()}`);
if (!response.ok) return null;

const data = await response.json();
const results = Array.isArray(data.shopping_results) ? data.shopping_results : [];

return results
.map(item => {
const price = parseNumericPrice(item.extracted_price || item.price);
const productUrl = item.product_link || item.link || '';
const storeName = (item.source || '').trim();
if (!price || !productUrl || !storeName) return null;
return {
storeName,
title: (item.title || query).trim(),
price,
productUrl,
stockBadge: item.delivery || 'מחיר אמיתי בחנות'
};
})
.filter(Boolean);
}

// שליפת תוצאות מחיפוש זאפ ישראל כגיבוי כשלא הוגדר מפתח API
async function searchZapFallback(query) {
try {
const zapSearchUrl = `https://www.zap.co.il/search.aspx?keyword=${encodeURIComponent(query)}`;
const response = await fetch(zapSearchUrl, {
headers: {
'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
}
});
if (!response.ok) return [];
const html = await response.text();

const offers = [];
const itemRegex = /<a[^>]+href="(\/model\.aspx\?modelid=\d+[^"]*)"[^>]*>([^<]{4,120})<\/a>[\s\S]{0,1200}?(\d{1,3}(?:,\d{3})*)\s*₪/gi;
let match;
while ((match = itemRegex.exec(html)) !== null && offers.length < 6) {
const relUrl = match[1];
const title = match[2].replace(/\s+/g, ' ').trim();
const price = parseNumericPrice(match[3]);
if (price > 0 && title) {
offers.push({
storeName: 'זאפ השוואת מחירים',
title,
price,
productUrl: `https://www.zap.co.il${relUrl}`,
stockBadge: 'עמוד דגם בזאפ'
});
}
}
return offers;
} catch (err) {
return [];
}
}

app.post('/api/compare', async (req, res) => {
try {
const query = String(req.body?.query || '').trim();
const maxPrice = Number(req.body?.maxPrice || 10000000);
if (!query) {
return res.status(400).json({ error: 'חסר שם מוצר לחיפוש', offers: [] });
}

let offers = await searchLiveGoogleShoppingIL(query);
if (!offers || offers.length === 0) {
offers = await searchZapFallback(query);
}

const seen = new Set();
const uniqueOffers = offers
.filter(o => {
const key = `${o.storeName.toLowerCase()}|${o.price}`;
if (seen.has(key)) return false;
seen.add(key);
return o.price > 0 && o.price <= maxPrice;
})
.sort((a, b) => a.price - b.price)
.slice(0, 6);

return res.json({
query,
live: true,
offers: uniqueOffers
});
} catch (err) {
return res.status(500).json({ error: 'שגיאת שרת בהשוואת מחירים', offers: [] });
}
});

app.listen(PORT, () => {
console.log(`BUYBRAKE server running on http://localhost:${PORT}`);
});
