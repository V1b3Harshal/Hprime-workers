// verify-google.js
// Tests the "Unified Response" logic (Chat + Grid) with Smart Hydration.

async function testScout() {
    console.log("--> Testing 'Groq RAG Agent'...");
    const url = "https://smart-search.anne2356.workers.dev/search/agent";

    // Explicitly ask for specific content to test List Capacity
    const body = {
        query: "Leonardo",
    };

    try {
        const start = Date.now();
        const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        const duration = Date.now() - start;

        const data = await res.json();
        console.log(`\nResponse Time: ${duration}ms`);
        console.log("Status:", res.status);
        console.log("Type:", data.type); // Should be 'chat'

        if (res.status !== 200) {
            console.log("Error:", JSON.stringify(data));
            return;
        }

        console.log("\n--- AI MESSAGE ---");
        console.log(data.message);

        console.log("\n--- METADATA ---");
        console.log(JSON.stringify(data.metadata, null, 2));

        console.log("\n--- SUMMARY ---");
        console.log(`Debug Queries: ${JSON.stringify(data.metadata?.debug_queries || [])}`);
        console.log(`Items Found: ${data.items ? data.items.length : 0}`);

        if (data.metadata?.hydration_errors) {
            console.log("Hydration Errors:", data.metadata.hydration_errors);
        }

        if (data.items && data.items.length > 0) {
            if (data.items) {
                console.log(`Titles:${data.items.slice(0, 12).map(m => `\n * ${m.title} (${m.year}) [${m.posterPath ? 'IMG' : 'NO-IMG'}]`).join('')}`);
            } console.log("\n✅ SUCCESS: Hydration Active.");
        } else {
            console.log("\n❌ FAILURE: No items hydrated.");
        }

    } catch (e) {
        console.error("Test Failed", e);
    }
}

testScout();
