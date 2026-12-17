const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const SERPAPI_KEY = process.env.SERPAPI_KEY || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';

app.use(express.json());
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'buybrake_consumer_app.html'));
});

function parseNumericPrice(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.round(raw);
    const str = String(raw || '');
    const match = str.match(/(?:₪|nis|ils|שח|ש״ח|שקל|שקלים)?\s*(\d{1,3}(?:,\d{3})+|\d{2,7})(?:\.\d+)?\s*(?:₪|nis|ils|שח|ש״ח|שקל|שקלים)?/i);
    const num = Math.round(Number((match ? match[1] : str).replace(/[^\d.]/g, '')));
    return Number.isFinite(num) && num >= 5 && num <= 10000000 ? num : 0;
}

function guessStoreFromUrlOrTitle(url, title) {
    const u = String(url || '').toLowerCase();
    const t = String(title || '').toLowerCase();
    if (u.includes('ksp.co.il') || t.includes('ksp')) return 'KSP';
    if (u.includes('ivory.co.il') || t.includes('אייבורי')) return 'אייבורי';
    if (u.includes('bug.co.il') || t.includes('באג')) return 'באג';
    if (u.includes('zap.co.il') || t.includes('זאפ')) return 'זאפ השוואת מחירים';
    if (u.includes('megasport.co.il') || t.includes('מגה ספורט')) return 'מגה ספורט';
    if (u.includes('rosen-meents.co.il') || t.includes('רוזן')) return 'רוזן ומינץ';
    if (u.includes('ikea.com') || t.includes('איקאה')) return 'איקאה';
    if (u.includes('amazon.')) return 'Amazon';
    if (u.includes('aliexpress.')) return 'AliExpress';
    try {
        return new URL(url).hostname.replace(/^www\./i, '');
    } catch (err) {
        return 'חנות אונליין';
    }
}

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

async function searchWithGeminiGoogleSearch(query) {
    if (!GEMINI_API_KEY) return [];
    try {
        const prompt = `חפש בגוגל מחירים אמיתיים וזמינים בישראל (בשקלים ₪) עבור המוצר: "${query}".
החזר אך ורק מערך JSON תקין (ללא טקסט מסביב וללא markdown) בפורמט:
[{"storeName":"שם החנות","title":"שם המוצר/דגם","price":1234,"productUrl":"https://...","stockBadge":"זמין בישראל"}]
כלול רק תוצאות אמיתיות שמצאת עם קישור ומחיר בשקלים.`;

        const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    tools: [{ google_search: {} }]
                })
            }
        );
        if (!res.ok) return [];
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
        const jsonMatch = text.match(/\[[\s\S]*\]/);
        if (!jsonMatch) return [];
        const parsed = JSON.parse(jsonMatch[0]);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map(item => ({
                storeName: String(item.storeName || 'חנות').trim(),
                title: String(item.title || query).trim(),
                price: parseNumericPrice(item.price),
                productUrl: String(item.productUrl || '').trim(),
                stockBadge: String(item.stockBadge || 'Google Search חי').trim()
            }))
            .filter(o => o.price > 0 && /^https?:\/\//i.test(o.productUrl));
    } catch (err) {
        return [];
    }
}

async function searchDuckDuckGoFallback(query) {
    try {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${query} ₪ מחיר`)}`;
        const response = await fetch(ddgUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            }
        });
        if (!response.ok) return [];
        const html = await response.text();

        const offers = [];
        const blockRegex = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,900}?<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
        let match;
        while ((match = blockRegex.exec(html)) !== null && offers.length < 8) {
            let rawHref = match[1] || '';
            const uddgMatch = rawHref.match(/[?&]uddg=([^&]+)/i);
            if (uddgMatch) {
                try {
                    rawHref = decodeURIComponent(uddgMatch[1]);
                } catch (err) {}
            }
            const cleanTitle = (match[2] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            const cleanSnippet = (match[3] || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            const price = parseNumericPrice(`${cleanTitle} ${cleanSnippet}`);

            if (price > 0 && /^https?:\/\//i.test(rawHref)) {
                offers.push({
                    storeName: guessStoreFromUrlOrTitle(rawHref, cleanTitle),
                    title: cleanTitle || query,
                    price,
                    productUrl: rawHref,
                    stockBadge: 'נמצא בחיפוש פתוח'
                });
            }
        }
        return offers;
    } catch (err) {
        return [];
    }
}

async function searchZapFallback(query) {
    try {
        const zapSearchUrl = `https://www.zap.co.il/search.aspx?keyword=${encodeURIComponent(query)}`;
        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept-Language': 'he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7'
        };
        const response = await fetch(zapSearchUrl, { headers });
        if (!response.ok) return [];
        const html = await response.text();

        const models = [];
        const seenModels = new Set();
        const modelRegex = /href="(\/model\.aspx\?modelid=\d+[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
        let match;
        while ((match = modelRegex.exec(html)) !== null && models.length < 4) {
            const relUrl = match[1].replace(/&amp;/g, '&');
            const fullModelUrl = `https://www.zap.co.il${relUrl}`;
            if (seenModels.has(fullModelUrl)) continue;

            const around = html.slice(Math.max(0, match.index - 200), Math.min(html.length, match.index + 1200));
            const title = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            const priceMatch = around.match(/(\d{1,3}(?:,\d{3})*)\s*(?:₪|שח|ש״ח)/);
            const minPrice = priceMatch ? parseNumericPrice(priceMatch[1]) : 0;

            if (title.length >= 3 && minPrice > 0) {
                seenModels.add(fullModelUrl);
                models.push({ title, minPrice, modelUrl: fullModelUrl });
            }
        }

        const offers = [];
        for (const m of models) {
            offers.push({
                storeName: 'זאפ — דגם',
                title: m.title,
                price: m.minPrice,
                productUrl: m.modelUrl,
                stockBadge: `דגם בזאפ • החל מ-${m.minPrice.toLocaleString()} ₪`
            });

            try {
                const modelRes = await fetch(m.modelUrl, { headers });
                if (modelRes.ok) {
                    const modelHtml = await modelRes.text();
                    const storeOfferRegex = /<a[^>]+href="([^"]*(?:go\.aspx|url=|store|shop|product|item)[^"]*)"[^>]*>([\s\S]{1,180}?)<\/a>[\s\S]{0,600}?(\d{1,3}(?:,\d{3})*)\s*(?:₪|שח|ש״ח)/gi;
                    let sMatch;
                    let perModelCount = 0;
                    while ((sMatch = storeOfferRegex.exec(modelHtml)) !== null && perModelCount < 3 && offers.length < 10) {
                        const rawLink = sMatch[1].replace(/&amp;/g, '&');
                        const linkText = sMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
                        const offerPrice = parseNumericPrice(sMatch[3]);
                        const resolvedLink = /^https?:\/\//i.test(rawLink)
                            ? rawLink
                            : `https://www.zap.co.il${rawLink.startsWith('/') ? '' : '/'}${rawLink}`;

                        if (offerPrice > 0 && /^https?:\/\//i.test(resolvedLink)) {
                            offers.push({
                                storeName: linkText && linkText.length <= 36 ? linkText : 'חנות בזאפ',
                                title: m.title,
                                price: offerPrice,
                                productUrl: resolvedLink,
                                stockBadge: `דגם: ${m.title.slice(0, 28)}`
                            });
                            perModelCount += 1;
                        }
                    }
                }
            } catch (err) {}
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

        let offers = await searchWithGeminiGoogleSearch(query);
        if (!offers || offers.length === 0) {
            offers = await searchLiveGoogleShoppingIL(query);
        }
        if (!offers || offers.length === 0) {
            offers = await searchZapFallback(query);
        }
        if (!offers || offers.length === 0) {
            offers = await searchDuckDuckGoFallback(query);
        }

        const seen = new Set();
        const deduped = (offers || [])
            .filter(o => {
                const key = `${o.storeName.toLowerCase()}|${o.price}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return o.price > 0;
            })
            .sort((a, b) => a.price - b.price);

        const cheaperOrEqual = deduped.filter(o => o.price <= maxPrice);
        const uniqueOffers = (cheaperOrEqual.length > 0 ? cheaperOrEqual : deduped).slice(0, 6);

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
