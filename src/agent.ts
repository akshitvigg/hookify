#!/usr/bin/env node
import { Command } from "commander"
import WebSocket from "ws"
import "dotenv/config"

// helpers 
function normalizeServerUrl(rawUrl: string): string {
  let url = rawUrl.trim()

  if (url.startsWith("https://")) {
    url = "wss://" + url.slice(8)
  } else if (url.startsWith("http://")) {
    url = "ws://" + url.slice(7)
  }

  while (url.endsWith("/")) {
    url = url.slice(0, -1)
  }

  return url
}

// CLI 
const program = new Command()

program
  .name("mytunnel")
  .description("CLI to tunnel your app")
  .version("1.0.0")
  .option("-p, --port <number>", "port of your local app")
  .option("-s, --server <url>", "server url", "ws://localhost:4000")
  .option("-t, --token <value>", "auth token (or set MYTUNNEL_TOKEN)")
  .option('-n, --name <name>', 'tunnel name (lowercase letters, numbers, hyphens, 3-32 chars)')

program.parse(process.argv)

const options = program.opts()
const port = Number(options.port)
const token: string | undefined = options.token || process.env.MYTUNNEL_TOKEN

if (!token) {
  console.error("error: token not provided. Use --token <value> or set MYTUNNEL_TOKEN")
  process.exit(1)
}


const tunnelName = options.name?.trim() ?? "";

if (!tunnelName || !/^[a-z0-9-]{3,32}$/.test(tunnelName)) {
  console.error("error: --name must be 3-32 chars using lowercase letters, numbers, or hyphens");
  process.exit(1);
}


if (!options.port || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("error: port must be a number between 1 and 65535")
  process.exit(1)
}

const serverUrl = normalizeServerUrl(options.server)

// state 
let backOffDelay = 1000
let activeWs: WebSocket | null = null
let shuttingDown = false

process.on("SIGINT", () => {
  shuttingDown = true

  if (activeWs && activeWs.readyState === WebSocket.OPEN) {
    activeWs.terminate()
  } else {
    process.exit(0)
  }

  setTimeout(() => process.exit(0), 2000)
})

// connection 
function connect() {
  if (shuttingDown) return

  let pingInterval: NodeJS.Timeout | null = null
  let pingTimeout: NodeJS.Timeout | null = null

  const ws = new WebSocket(`${serverUrl}/_tunnel`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-tunnel-name': tunnelName
    },
  })

  activeWs = ws

  // The server answered the handshake with a normal HTTP response
  // instead of upgrading (401 bad token, 502/503 while Render wakes up, etc.)
  ws.on("unexpected-response", (_req, res) => {
    res.resume()

    if (res.statusCode === 401) {
      console.error("Invalid token")
      process.exit(1)
    }

    if (res.statusCode === 400 || res.statusCode === 403) {
      console.error(
        res.statusCode === 403
          ? "That tunnel name is reserved. Pick another with --name."
          : "The server rejected the tunnel name."
      )
      process.exit(1)
    }

    console.error(`Server refused the connection (HTTP ${res.statusCode})`)
    ws.terminate() // fires 'close', which schedules the reconnect
  })

  ws.on("open", () => {
    const publicBase = serverUrl.replace(/^wss:/, "https:").replace(/^ws:/, "http:")
    console.log(`Tunnel live: ${publicBase}/t/${tunnelName}/`)

    console.log(`Connected to tunnel server at ${serverUrl}`)
    backOffDelay = 1000

    pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }))
      }

      if (pingTimeout) clearTimeout(pingTimeout)

      pingTimeout = setTimeout(() => {
        console.log("No pong received, connection looks dead")
        ws.terminate()
      }, 10000)
    }, 30000)
  })

  ws.on("message", async (data: Buffer) => {
    let userId: string | undefined

    try {
      const requestData = JSON.parse(data.toString())
      const { id, method, url, headers, base64Body, type } = requestData
      userId = id

      if (type === "pong") {
        if (pingTimeout) clearTimeout(pingTimeout)
        console.log("received pong from relay")
        return
      }

      const fetchOptions: any = {
        method,
        headers,
        redirect: "manual",
      }

      if (base64Body && base64Body.length > 0 && method !== "GET" && method !== "HEAD") {
        fetchOptions.body = Buffer.from(base64Body, "base64")
      }

      const response = await fetch("http://127.0.0.1:" + port + url, fetchOptions)
      const arrayBuffer = await response.arrayBuffer()
      const base64String = Buffer.from(arrayBuffer).toString("base64")
      const plainHeaders = Object.fromEntries(response.headers.entries())

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: "response",
            id,
            body: base64String,
            status: response.status,
            headers: plainHeaders,
          })
        )
      }
    } catch (error) {
      console.log(`Error handling incoming WebSocket message: ${error}`)
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "error", id: userId, message: String(error) }))
      }
    }
  })

  ws.on("error", (err) => {
    console.error("WebSocket error:", err.message)
  })

  ws.on("close", (code) => {
    if (pingInterval) clearInterval(pingInterval)
    if (pingTimeout) clearTimeout(pingTimeout)

    if (code === 4000) {
      console.log("Another agent is using this tunnel name. Exiting.")
      process.exit(1)
    }

    if (code === 4001) {
      console.log("Invalid token")
      process.exit(1)
    }

    if (shuttingDown) {
      process.exit(0)
    }

    console.log(`Connection lost. Reconnecting in ${backOffDelay / 1000} seconds...`)
    setTimeout(connect, backOffDelay)
    backOffDelay = Math.min(backOffDelay * 2, 30000)
  })
}

connect()
