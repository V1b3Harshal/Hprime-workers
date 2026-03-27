
const axios = require('axios');

async function testTrending() {
    console.log("--> Testing '/search/trending'...");

    // Try Local Worker first (since npm run dev is running)
    // Usually local worker is on 8787
    try {
        console.log("Attempting Localhost (8787)...");
        const res = await axios.get('http://127.0.0.1:8787/search/trending');
        console.log("Local Status:", res.status);
        console.log("Local Data:", JSON.stringify(res.data, null, 2));
    } catch (e) {
        console.log("Local fetch failed:", e.message);
    }

    // Try Production Worker
    try {
        const prodUrl = 'https://smart-search.anne2356.workers.dev/search/trending';
        console.log(`Attempting Prod (${prodUrl})...`);
        const res = await axios.get(prodUrl);
        console.log("Prod Status:", res.status);
        console.log("Prod Data:", JSON.stringify(res.data, null, 2));
    } catch (e) {
        console.log("Prod fetch failed:", e.message);
    }
}

testTrending();
