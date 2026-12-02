import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { readWebAsset } from "../runtime/sea.ts";
import { token } from "../utils.ts";
import { Application, ProtocolError } from "../application/runtime.ts";
import {
  defaults,
  publicSettings,
  readSettings,
  validateSettings,
} from "../config.ts";
import { listModels } from "../ai/models.ts";

const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const equal = (a: unknown, b: string) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const safeFilename = (name: string) =>
  basename(name).replace(/[^a-zA-Z0-9._-]/g, "_") || "download.txt";
export class WebServer {
  readonly app: Application;
  readonly server;
  readonly sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 4096,
    perMessageDeflate: false,
  });
  origin = "";
  private bootstrap = token();
  private cookie = token();
  private csrf = token();
  private client = token();
  readonly reopenKey = token();
  private writer?: WebSocket;
  private generation = "";
  private timer?: NodeJS.Timeout;
  private delivered = new WeakMap<
    WebSocket,
    { base: string; controller: boolean; generation: string | null }
  >();
  reopen?: () => Promise<void>;
  constructor(app: Application) {
    this.app = app;
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((e) => {
        this.safeLog(e);
        if (!res.headersSent) this.json(res, 500, { error: "服务请求失败" });
        else res.end();
      });
    });
    this.server.requestTimeout = 15000;
    this.server.headersTimeout = 10000;
    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      try {
        this.boundary(req);
        const path = this.pathname(req);
        if (path !== "/api/events" || req.headers.origin !== this.origin)
          throw new ProtocolError("连接不可用", 403);
        const excess = this.sockets.clients.size - 7;
        if (excess > 0) {
          const observers = [...this.sockets.clients].filter(
            (ws) => ws !== this.writer,
          );
          if (observers.length < excess)
            throw new ProtocolError("连接不可用", 403);
          for (const ws of observers.slice(0, excess)) ws.terminate();
        }
        this.sockets.handleUpgrade(req, socket, head, (ws) => this.events(ws));
      } catch {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      }
    });
  }
  private safeLog(e: unknown) {
    try {
      this.app.logger.log(e, "error");
    } catch (logError) {
      console.error(logError);
    }
  }
  private pathname(req: IncomingMessage) {
    try {
      return new URL(req.url || "/", this.origin || "http://127.0.0.1")
        .pathname;
    } catch {
      throw new ProtocolError("请求路径无效", 400);
    }
  }
  async start(port = 9999) {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) =>
        reject(
          err.code === "EADDRINUSE"
            ? new Error(`端口 ${port} 已被占用，请关闭占用该端口的程序后重试`, {
                cause: err,
              })
            : err,
        );
      this.server.once("error", onError);
      this.server.listen(port, "127.0.0.1", () => {
        this.server.off("error", onError);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string")
      throw new Error("服务监听失败");
    this.origin = `http://127.0.0.1:${address.port}`;
    this.timer = setInterval(() => {
      try {
        let cached:
          | { snapshot: ReturnType<Application["snapshot"]>; base: string }
          | undefined;
        for (const ws of this.sockets.clients) {
          if (ws.readyState !== WebSocket.OPEN) continue;
          if (ws.bufferedAmount > 256 * 1024) {
            ws.terminate();
            continue;
          }
          if (!(ws as WebSocket & { ready?: () => boolean }).ready?.())
            continue;
          if (!cached) {
            const snapshot = this.app.snapshot();
            cached = { snapshot, base: JSON.stringify(snapshot) };
          }
          this.send(ws, cached);
        }
      } catch (e) {
        this.safeLog(e);
      }
    }, 500);
    this.timer.unref();
    return `${this.origin}/#bootstrap=${this.bootstrap}`;
  }
  reissueBootstrap() {
    this.bootstrap = token();
    return `${this.origin}/#bootstrap=${this.bootstrap}`;
  }
  private boundary(req: IncomingMessage) {
    if (req.headers.host !== this.origin.slice(7))
      throw new ProtocolError("Host rejected", 403);
    if (req.headers.origin !== undefined && req.headers.origin !== this.origin)
      throw new ProtocolError("Origin rejected", 403);
    const path = this.pathname(req);
    if (
      req.method === "POST" &&
      (!/^application\/json(?:\s*;|$)/i.test(
        req.headers["content-type"] || "",
      ) ||
        (path !== "/api/reopen" && req.headers.origin !== this.origin))
    )
      throw new ProtocolError("请求来源或格式不正确", 403);
    if (
      path.startsWith("/api/") &&
      !["/api/session", "/api/reopen"].includes(path)
    ) {
      const validCookie = (req.headers.cookie || "")
        .split(";")
        .map((v) => v.trim())
        .some(
          (v) => v.startsWith("course_web=") && equal(v.slice(11), this.cookie),
        );
      if (!validCookie) throw new ProtocolError("请从启动入口打开工作台", 401);
      if (
        req.method === "POST" &&
        !equal(req.headers["x-csrf-token"], this.csrf)
      )
        throw new ProtocolError("请求令牌无效", 403);
    }
  }
  private writerCheck(req: IncomingMessage) {
    if (
      !this.writer ||
      this.writer.readyState !== WebSocket.OPEN ||
      !this.app.connected ||
      !equal(req.headers["x-control-client"], this.client) ||
      !equal(req.headers["x-connection-id"], this.generation)
    )
      throw new ProtocolError("当前窗口只读或连接已失效");
  }
  private async payload(req: IncomingMessage, limit = 65536) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) throw new ProtocolError("请求内容过长", 413);
      chunks.push(buf);
    }
    let value;
    try {
      value = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      throw new ProtocolError("请求格式不正确", 400);
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new ProtocolError("请求必须为对象", 400);
    return value;
  }
  private headers(res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
  }
  private json(res: ServerResponse, status: number, body: unknown) {
    this.headers(res);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify(body));
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    try {
      this.boundary(req);
      const path = this.pathname(req);
      if (
        req.method === "GET" &&
        [
          "/",
          "/app.js",
          "/style.css",
          "/logo.svg",
          "/favicon.svg",
          "/favicon-dark.svg",
        ].includes(path)
      ) {
        const name = path === "/" ? "index.html" : path.slice(1);
        const body = await readWebAsset(this.app.config.root, name);
        this.headers(res);
        res.writeHead(200, {
          "Content-Type": name.endsWith(".html")
            ? "text/html; charset=utf-8"
            : name.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : name.endsWith(".css")
                ? "text/css; charset=utf-8"
                : "image/svg+xml",
        });
        res.end(body);
        return;
      }
      if (req.method === "GET" && path === "/api/state") {
        this.json(res, 200, { ...this.app.snapshot(), csrf: this.csrf });
        return;
      }
      if (req.method === "GET" && path === "/api/settings") {
        this.json(res, 200, publicSettings(this.app.config.settingsPath));
        return;
      }
      if (req.method === "GET" && path === "/api/queues") {
        this.json(res, 200, this.app.localQueues());
        return;
      }
      if (req.method === "GET" && path === "/api/diagnostics/export") {
        const report = this.app.diagnosticLog();
        this.headers(res);
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeFilename(report.filename)}"`,
        });
        res.end(report.content);
        return;
      }
      const exportId = path.match(/^\/api\/exports\/([\w-]+)$/)?.[1];
      if (req.method === "GET" && exportId) {
        const file = this.app.exports.get(exportId);
        if (!file) throw new ProtocolError("导出链接已失效，请重新导出", 404);
        let body: Buffer;
        try {
          body = await readFile(file.path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT")
            throw new ProtocolError("导出文件已不存在，请重新导出", 404);
          throw err;
        }
        this.headers(res);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${safeFilename(file.filename)}"`,
        });
        res.end(body);
        return;
      }
      if (req.method !== "POST") throw new ProtocolError("路径不存在", 404);
      if (path === "/api/session") {
        const p = await this.payload(req);
        if (!this.bootstrap || !equal(p.bootstrap, this.bootstrap))
          throw new ProtocolError("启动凭据无效或已使用", 401);
        this.bootstrap = "";
        res.setHeader(
          "Set-Cookie",
          `course_web=${this.cookie}; HttpOnly; SameSite=Strict; Path=/`,
        );
        this.json(res, 200, { csrf: this.csrf, client: this.client });
        return;
      }
      if (path === "/api/reopen") {
        const p = await this.payload(req);
        if (!equal(p.key, this.reopenKey))
          throw new ProtocolError("重开令牌无效", 403);
        await this.reopen?.();
        this.json(res, 200, { ok: true });
        return;
      }
      this.writerCheck(req);
      const p = await this.payload(
        req,
        path === "/api/import" ? MAX_IMPORT_BYTES : 65536,
      );
      this.writerCheck(req);
      if (path === "/api/models") {
        let saved;
        try {
          saved = readSettings(this.app.config.settingsPath);
        } catch {
          saved = defaults();
        }
        let settings;
        try {
          settings = validateSettings({
            ...saved,
            openai: { ...saved.openai, baseURL: p.baseURL, apiKey: p.apiKey },
          }).openai;
        } catch (error) {
          throw new ProtocolError((error as Error).message, 400);
        }
        if (
          !settings.apiKey &&
          !p.clearKey &&
          settings.baseURL === saved.openai.baseURL
        )
          settings.apiKey = saved.openai.apiKey;
        if (p.clearKey)
          throw new ProtocolError(
            "请先取消勾选“清除已保存的 API Key”，再获取模型。",
            400,
          );
        if (!settings.apiKey)
          throw new ProtocolError("请先填写该接口的 API Key。", 400);
        const abort = new AbortController();
        const cancel = () => abort.abort();
        res.once("close", cancel);
        try {
          const models = await listModels(settings, abort.signal);
          this.json(res, 200, { models });
        } catch (error) {
          if (!abort.signal.aborted)
            throw new ProtocolError((error as Error).message, 502);
        } finally {
          res.off("close", cancel);
        }
        return;
      }
      let action = "";
      if (path === "/api/operations") action = "operation";
      else if (path === "/api/import") {
        action = "operation";
        p.kind = "import_queues";
      } else if (
        /^\/api\/control\/(cancel|stop-after-current|exit)$/.test(path)
      )
        action = path.split("/").at(-1)!;
      else {
        const match = path.match(/^\/api\/prompts\/([\w-]+)\/answer$/);
        if (match) {
          action = "answer";
          p.prompt_id = match[1];
        }
      }
      if (!action) throw new ProtocolError("路径不存在", 404);
      const id = p.request_id;
      delete p.request_id;
      const result = this.app.command(id, action, p);
      this.json(res, 200, { result, snapshot: this.app.snapshot() });
    } catch (e) {
      if (!res.headersSent)
        this.json(res, e instanceof ProtocolError ? e.status : 500, {
          error:
            e instanceof ProtocolError ? e.message : "请求执行失败，请查看日志",
        });
      else res.end();
      if (!(e instanceof ProtocolError)) this.safeLog(e);
    }
  }
  private events(ws: WebSocket) {
    let ready = false;
    const timeout = setTimeout(() => {
      if (!ready) ws.terminate();
    }, 10000);
    timeout.unref();
    ws.once("message", (raw) => {
      try {
        const value = JSON.parse(raw.toString());
        if (!value || typeof value !== "object") throw new Error();
        ready = true;
        clearTimeout(timeout);
        if (equal(value.client, this.client)) {
          const old = this.writer;
          this.writer = ws;
          this.generation = token();
          this.app.connection(true);
          old?.close(4001, "replaced");
        }
        this.send(ws);
      } catch {
        ws.close(1008, "invalid");
      }
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      clearTimeout(timeout);
      this.delivered.delete(ws);
      if (this.writer === ws) {
        this.writer = undefined;
        this.generation = "";
        this.app.connection(false);
      }
    });
    (ws as WebSocket & { ready?: () => boolean }).ready = () => ready;
  }
  private send(
    ws: WebSocket,
    cached?: { snapshot: ReturnType<Application["snapshot"]>; base: string },
  ) {
    if (!(ws as WebSocket & { ready?: () => boolean }).ready?.()) return;
    if (ws.readyState !== WebSocket.OPEN) return;
    const controller = ws === this.writer;
    const generation = controller ? this.generation : null;
    const snapshot = cached?.snapshot ?? this.app.snapshot();
    const base = cached?.base ?? JSON.stringify(snapshot);
    const prev = this.delivered.get(ws);
    if (
      prev &&
      prev.base === base &&
      prev.controller === controller &&
      prev.generation === generation
    )
      return;
    try {
      ws.send(
        JSON.stringify({
          ...snapshot,
          controller,
          generation,
        }),
      );
      this.delivered.set(ws, { base, controller, generation });
    } catch {
      ws.terminate();
    }
  }
  async close() {
    if (this.timer) clearInterval(this.timer);
    for (const ws of this.sockets.clients) ws.terminate();
    this.sockets.close();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((e) => (e ? reject(e) : resolve()));
      // Closing the service also cancels in-flight model discovery via res.close.
      this.server.closeAllConnections();
    });
  }
}
