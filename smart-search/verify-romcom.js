const { spawn } = require('child_process');

async function testSearch() {
    console.log("--> Testing 'Feel-good 90s RomComs'...");

    const start = Date.now();

    // Use the deployed worker URL
    const response = await fetch('https://smart-search.anne2356.workers.dev/search/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: "Feel-good 90s RomComs" })
    });

    const data = await response.json();
    const time = Date.now() - start;

    console.log(`Response Time: ${time}ms`);
    console.log(`Status: ${response.status}`);
    console.log(`Type: ${data.type}`);
    console.log("\n--- AI MESSAGE ---");
    console.log(data.message);

    console.log("\n--- METADATA ---");
    console.log(JSON.stringify(data.metadata, null, 2));

    console.log("\n--- SUMMARY ---");
    console.log(`Debug Queries: ${data.metadata?.debug_titles || []}`);
    console.log(`Items Found: ${data.items ? data.items.length : 0}`);

    if (data.items && data.items.length > 0) {
        console.log("Titles:");
        data.items.slice(0, 5).forEach(m => console.log(` * ${m.title} (${m.year}) [${m.posterPath ? 'IMG' : 'NO-IMG'}]`));
    } else {
        console.log("❌ FAILURE: No items returned.");
    }
}

testSearch();
