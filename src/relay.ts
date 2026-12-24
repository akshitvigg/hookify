import express from "express"
import { createServer, IncomingMessage } from "http"
import { WebSocketServer, WebSocket } from "ws"
import "dotenv/config"
import { timingSafeEqual } from "crypto"


// config (fail fast) 
const TUNNEL_TOKEN = process.env.MYTUNNEL_TOKEN?.trim()

if (!TUNNEL_TOKEN) {
  console.error("FATAL: MYTUNNEL_TOKEN is not set. Refusing to start.")
  process.exit(1)
}

function tokenMatches(received: string | undefined): boolean {
  if (!received) return false
  const a = Buffer.from(received)
  const b = Buffer.from(`Bearer ${TUNNEL_TOKEN}`)
  return a.length === b.length && timingSafeEqual(a, b)
}

// state 
const app = express()
const server = createServer(app)
const wss = new WebSocketServer({ noServer: true })

const agents = new Map<string, WebSocket>();
const RESERVED_NAMES = new Set(["t", "hook", "dashboard", "api", "auth", "_tunnel", "_health"])
const NAME_REGEX = /^[a-z0-9-]{3,32}$/;
const pendingRequest = new Map<string, any>()

// health check (must come before the catch-all) 
app.get("/_health", (_req, res) => {
  res.json({ ok: true, agents: [...agents.keys()] })
})

// visitor requests 
app.all("/{*splat}", (req, res) => {
  console.log(`Incoming HTTP request: ${req.method} ${req.url}`)

  const agent = [...agents.values()][0];
  if (!agent) {
    return res.status(502).send("Tunnel offline: No agent connected")
  }

  const requestId = crypto.randomUUID()

  const timer = setTimeout(() => {
    const visitor = pendingRequest.get(requestId)
    if (visitor) {
      visitor.res.status(504).send("Gateway Timeout")
    }
    pendingRequest.delete(requestId)
  }, 30000)

  pendingRequest.set(requestId, { res, timer, ws: agent, name })

  const bodyChunks: Buffer[] = []

  req.on("data", (chunk) => {
    bodyChunks.push(chunk)
  })

  req.on("end", () => {
    const base64Body = Buffer.concat(bodyChunks).toString("base64")

    const cleanHeaders = { ...req.headers }
    delete cleanHeaders["host"]
    delete cleanHeaders["connection"]
    delete cleanHeaders["upgrade"]
    delete cleanHeaders["keep-alive"]
    delete cleanHeaders["proxy-authenticate"]
    delete cleanHeaders["proxy-authorization"]
    delete cleanHeaders["te"]
    delete cleanHeaders["trailers"]
    delete cleanHeaders["transfer-encoding"]

    const payload = {
      id: requestId,
      method: req.method,
      url: req.url,
      headers: cleanHeaders,
      base64Body,
    }

    if (agent?.readyState !== WebSocket.OPEN) {
      clearTimeout(timer)
      pendingRequest.delete(requestId)
      return res.status(502).send("Tunnel offline")
    }

    agent.send(JSON.stringify(payload))
  })
})

// agent connections 
server.on("upgrade", (req, socket, head) => {
  const { pathname } = new URL(req.url!, "http://localhost")

  if (pathname !== "/_tunnel") {
    socket.destroy()
    return
  }

  if (!tokenMatches(req.headers.authorization)) {
    socket.write(
      "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    )
    socket.destroy()
    return
  }

  const rawName = req.headers["x-tunnel-name"];
  const name = typeof rawName === "string" ? rawName.trim() : "";

  if (!name || !NAME_REGEX.test(name)) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    socket.destroy();
    return;
  }

  if (RESERVED_NAMES.has(name)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req, name)
  })
})

wss.on("connection", (ws: WebSocket, _req: IncomingMessage, name: string) => {
  console.log("Agent connected to the tunnel")
  const existing = agents.get(name);

  if (existing) {
    console.log(`Replacing existing agent for tunnel: ${name}`);
    existing.close(4000, "replaced by new agent");
  }
  agents.set(name, ws);


  ws.on("message", (data: Buffer) => {
    try {
      const msg = JSON.parse(data.toString())
      const { id, body, status, headers, type, message } = msg

      if (type === "ping") {
        console.log("received ping")
        ws.send(JSON.stringify({ type: "pong" }))
        return
      }

      const visitor = pendingRequest.get(id)
      if (!visitor) return

      clearTimeout(visitor.timer)

      if (type === "error") {
        visitor.res.status(502).send("Local app error: " + message)
      } else {
        const cleanResHeaders = { ...headers }
        delete cleanResHeaders["content-encoding"]
        delete cleanResHeaders["content-length"]
        delete cleanResHeaders["transfer-encoding"]
        delete cleanResHeaders["connection"]
        delete cleanResHeaders["keep-alive"]

        visitor.res
          .status(status)
          .set(cleanResHeaders)
          .send(Buffer.from(body, "base64"))
      }

      pendingRequest.delete(id)
    } catch (err) {
      console.log("Failed to process agent message:", err)
    }
  })

  ws.on("close", () => {

    if (agents.get(name) === ws) {
      agents.delete(name);
    }

    // fail only the requests that belonged to this socket
    for (const [id, reqObj] of pendingRequest.entries()) {
      if (reqObj.ws === ws) {
        clearTimeout(reqObj.timer)
        reqObj.res.status(502).send("Agent disconnected")
        pendingRequest.delete(id)
      }
    }
  })
})

// スタート 
const PORT = Number(process.env.PORT) || 4000
server.listen(PORT, () => {
  console.log("Relay server running on", PORT)
})
