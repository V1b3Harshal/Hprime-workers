const https = require('http');

const payload = JSON.stringify({
    query: "Batman",
    mode: "brain"
});

const options = {
    hostname: '127.0.0.1',
    port: 8787,
    path: '/',
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        'Content-Length': payload.length
    }
};

console.log("Testing Search Worker on localhost:8787...");

const req = https.request(options, (res) => {
    console.log(`STATUS: ${res.statusCode}`);
    console.log(`HEADERS: ${JSON.stringify(res.headers)}`);

    let data = '';
    res.on('data', (chunk) => {
        data += chunk;
    });

    res.on('end', () => {
        try {
            const json = JSON.parse(data);
            console.log("\n--- RESULT SNIPPET ---");
            console.log(JSON.stringify(json.results?.[0] || json, null, 2));
            console.log("----------------------");
        } catch (e) {
            console.log("Body:", data);
        }
    });
});

req.on('error', (e) => {
    console.error(`problem with request: ${e.message}`);
});

req.write(payload);
req.end();
