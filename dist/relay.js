import express from "express";
import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import "dotenv/config";
import { timingSafeEqual } from "crypto";
const TUNNEL_TOKEN = process.env.MYTUNNEL_TOKEN;
if (!TUNNEL_TOKEN) {
    console.error("Token is not set");
    process.exit(1);
}
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/_tunnel" });
function tokenMatches(received) {
    if (!received || !TUNNEL_TOKEN)
        return false;
    const a = Buffer.from(received);
    const b = Buffer.from(`Bearer ${TUNNEL_TOKEN}`);
    return a.length === b.length && timingSafeEqual(a, b);
}
let activeAgent = null;
const pendingRequest = new Map();
app.all("/{*splat}", (req, res) => {
    console.log(`Incoming HTTP request: ${req.method} ${req.url}`);
    if (!activeAgent) {
        return res.status(502).send("Tunnel offline: No agent connected");
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
        let visitorRes = pendingRequest.get(requestId);
        if (visitorRes) {
            visitorRes.res.status(504).send("Gateway Timeout");
        }
        pendingRequest.delete(requestId);
    }, 30000);
    pendingRequest.set(requestId, { res, timer, ws: activeAgent });
    let bodyChunks = [];
    req.on('data', (chunks) => {
        bodyChunks.push(chunks);
    });
    req.on('end', () => {
        const rawBodyBuffer = Buffer.concat(bodyChunks);
        const base64Body = rawBodyBuffer.toString('base64');
        const cleanHeaders = { ...req.headers };
        delete cleanHeaders['host'];
        delete cleanHeaders['connection'];
        delete cleanHeaders['upgrade'];
        delete cleanHeaders['keep-alive'];
        delete cleanHeaders['proxy-authenticate'];
        delete cleanHeaders['proxy-authorization'];
        delete cleanHeaders['te'];
        delete cleanHeaders['trailers'];
        delete cleanHeaders['transfer-encoding'];
        const payload = {
            id: requestId,
            method: req.method,
            url: req.url,
            headers: cleanHeaders,
            base64Body: base64Body
        };
        if (activeAgent?.readyState !== WebSocket.OPEN) {
            clearTimeout(timer);
            pendingRequest.delete(requestId);
            return res.status(502).send("Tunnel offline");
        }
        activeAgent.send(JSON.stringify(payload));
    });
});
wss.on('connection', (ws, req) => {
    if (!tokenMatches(req.headers.authorization)) {
        ws.close(4001, "unauthorized");
        return;
    }
    console.log("Agent connected to the tunnel");
    if (activeAgent) {
        console.log("Replacing existing active agent...");
        activeAgent.close(4000, "replaced by new agent");
    }
    activeAgent = ws;
    ws.on('message', (data) => {
        try {
            const responseData = JSON.parse(data.toString());
            const { id, body, status, headers, type, message } = responseData;
            const cleanResHeaders = { ...headers };
            delete cleanResHeaders['content-encoding'];
            delete cleanResHeaders['content-length'];
            delete cleanResHeaders['transfer-encoding'];
            delete cleanResHeaders['connection'];
            delete cleanResHeaders['keep-alive'];
            if (type === "ping") {
                console.log("received ping");
                ws.send(JSON.stringify({ type: "pong" }));
                return;
            }
            const vistorRes = pendingRequest.get(id);
            if (vistorRes) {
                clearTimeout(vistorRes.timer);
                if (type === "error") {
                    vistorRes.res.status(502).send("Local app error: " + message);
                }
                else {
                    vistorRes.res.status(status).set(cleanResHeaders).send(Buffer.from(body, 'base64'));
                }
                pendingRequest.delete(id);
            }
        }
        catch (err) {
            console.log("Failed to process agent message:", err);
        }
    });
    ws.on('close', () => {
        if (activeAgent === ws) {
            activeAgent = null;
        }
        for (const [id, reqObj] of pendingRequest.entries()) {
            if (reqObj.ws === ws) {
                clearTimeout(reqObj.timer);
                reqObj.res.status(502).send("Agent disconnected");
                pendingRequest.delete(id);
            }
        }
    });
});
const PORT = Number(process.env.PORT) || 4000;
server.listen(PORT, () => {
    console.log("Relay server running on ", PORT);
});
//# sourceMappingURL=relay.js.map