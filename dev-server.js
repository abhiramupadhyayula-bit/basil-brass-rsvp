// Local preview only (Vercel runs api/*.js itself): node dev-server.js
import http from "node:http";
import { readFile } from "node:fs/promises";
import * as run from "./api/run.js";
import * as tpl from "./api/template.js";
import * as events from "./api/events.js";
import * as tickRoute from "./api/tick.js";
import * as reply from "./api/reply.js";
http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost:3000"}`);
  const routes = { "/api/run": run, "/api/template": tpl, "/api/events": events, "/api/tick": tickRoute, "/api/reply": reply };
  const mod = routes[url.pathname];
  if (!mod) { res.setHeader("content-type", "text/html"); return res.end(await readFile(url.pathname === "/reply.html" ? "reply.html" : "index.html")); }
  const chunks = []; for await (const c of req) chunks.push(c);
  const request = new Request(url, { method: req.method, headers: req.headers, body: ["GET","HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks) });
  const handler = mod[req.method]; if (!handler) { res.statusCode = 405; return res.end(); }
  const r = await handler(request);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(3000, () => console.log("http://localhost:3000"));
