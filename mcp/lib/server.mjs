import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer, ProtocolError, ProtocolErrorCode, fromJsonSchema } from "@modelcontextprotocol/server";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

import {
  TOOL_DEFS,
  runTool,
  adaptResponse,
  buildRequest,
  scopeCall,
  startEvaluateJob,
  pollEvaluateJob,
  cancelEvaluateJob,
  settleEvaluateJob,
} from "./tool-contracts.mjs";

export { serveStdio } from "@modelcontextprotocol/server/stdio";

const HERE = dirname(fileURLToPath(import.meta.url));

export const VERSION = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8")).version;

const SKILLS = await loadSkills(join(HERE, "..", "skills"));

const TASKS = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const POLL_INTERVAL_MS = 5000;
const JOB_KEPT_MS = 900000;
const TASK_ID = /^[!-~]{1,128}$/;
const ID_PART = /^[A-Za-z0-9_-]+$/;
const BASE36 = /^[0-9a-z]{1,11}$/;
const MODERN = "2026-07-28";
const PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const TASK_PARAMS = fromJsonSchema({
  type: "object",
  properties: { taskId: { type: "string" } },
  required: ["taskId"],
});

export function encodeTaskId({ tabId, jobId, userId, createdAt, ttlMs }) {
  const id = `${tabId}:${jobId}:${createdAt.toString(36)}:${ttlMs.toString(36)}:${userId}`;
  if (!ID_PART.test(tabId) || !ID_PART.test(jobId) || !userId || !TASK_ID.test(id)) return null;
  return id;
}

export function decodeTaskId(id) {
  const [tabId, jobId, created, ttl, ...user] = typeof id === "string" && TASK_ID.test(id) ? id.split(":") : [];
  const userId = user.join(":");
  if (!ID_PART.test(tabId ?? "") || !ID_PART.test(jobId ?? "") || !BASE36.test(created ?? "") || !BASE36.test(ttl ?? "") || !userId) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown task id: ${String(id).slice(0, 128)}`);
  }
  return { tabId, jobId, userId, createdAt: parseInt(created, 36), ttlMs: parseInt(ttl, 36) };
}

function offersTasks(requestCtx) {
  const envelope = requestCtx?.mcpReq?.envelope;
  return String(envelope?.[PROTOCOL_VERSION] ?? "") >= MODERN && Boolean(envelope?.[CLIENT_CAPABILITIES]?.extensions?.[TASKS]);
}

const failure = (err) => ({
  isError: true,
  content: [{ type: "text", text: `camofox error: ${err.message}` }],
});

export function createServer({ baseUrl, config, ctx }) {
  const mcp = new McpServer(
    { name: "camofox-browser", version: VERSION },
    { capabilities: { tools: {}, extensions: { [TASKS]: {} } } }
  );

  async function startTask(args) {
    const scoped = scopeCall(args, ctx, config);
    const createdAt = Date.now();
    const ttlMs = scoped.args.timeoutMs + JOB_KEPT_MS;
    const fields = { tabId: scoped.args.tabId, userId: scoped.ctx.userId, createdAt, ttlMs };
    if (!encodeTaskId({ ...fields, jobId: "0".repeat(36) })) return null;
    const { spec, payload } = await startEvaluateJob(scoped.args, scoped.ctx, baseUrl, config);
    if (!(payload?.jobId && payload.state === "running")) {
      settleEvaluateJob(spec, payload);
      return { content: adaptResponse(spec, payload) };
    }
    const created = new Date(createdAt).toISOString();
    return {
      resultType: "task",
      taskId: encodeTaskId({ ...fields, jobId: payload.jobId }),
      status: "working",
      createdAt: created,
      lastUpdatedAt: created,
      ttlMs,
      pollIntervalMs: POLL_INTERVAL_MS,
    };
  }

  mcp.server.setRequestHandler("tools/list", async () => ({
    tools: TOOL_DEFS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  mcp.server.setRequestHandler("tools/call", async (req, requestCtx) => {
    const { name, arguments: args } = req.params;
    if (!TOOL_DEFS.some((t) => t.name === name)) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown tool: ${name}` }],
      };
    }
    try {
      if (name === "camofox_evaluate" && args?.timeoutMs > 30000 && offersTasks(requestCtx)) {
        const task = await startTask(args);
        if (task) return task;
      }
      const { spec, payload } = await runTool(name, args || {}, ctx, baseUrl, config);
      return { content: adaptResponse(spec, payload) };
    } catch (err) {
      return failure(err);
    }
  });

  function resolveTask(taskId) {
    const { tabId, jobId, userId, createdAt, ttlMs } = decodeTaskId(taskId);
    let jobCtx;
    try {
      ({ ctx: jobCtx } = scopeCall({ userId }, ctx, config));
    } catch {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown task id: ${taskId}`);
    }
    const task = (payload, fields) => ({
      resultType: "complete",
      taskId,
      createdAt: new Date(createdAt).toISOString(),
      lastUpdatedAt: new Date().toISOString(),
      ttlMs,
      pollIntervalMs: POLL_INTERVAL_MS,
      ...fields,
    });
    return { tabId, jobId, jobCtx, ttlMs, task };
  }

  mcp.server.setRequestHandler("tasks/get", { params: TASK_PARAMS }, async ({ taskId }) => {
    const { tabId, jobId, jobCtx, ttlMs, task } = resolveTask(taskId);
    let payload;
    try {
      payload = await pollEvaluateJob(tabId, jobId, jobCtx, baseUrl, config, 1000);
    } catch (err) {
      return task(null, { status: "failed", error: { code: ProtocolErrorCode.InternalError, message: `camofox error: ${err.message}` } });
    }
    if (payload?.state === "running") {
      const seconds = (ms) => Math.round(ms / 1000);
      return task(payload, {
        status: "working",
        statusMessage: `camofox_evaluate running ${seconds(payload.elapsedMs ?? 0)} s of ${seconds(ttlMs - JOB_KEPT_MS)} s on tab ${tabId}; keep the tab open until it finishes`,
      });
    }
    if (payload?.state === "cancelled") return task(payload, { status: "cancelled" });
    try {
      const spec = buildRequest("camofox_evaluate", { tabId }, jobCtx);
      settleEvaluateJob(spec, payload);
      return task(payload, { status: "completed", result: { content: adaptResponse(spec, payload) } });
    } catch (err) {
      return task(payload, { status: "completed", result: failure(err) });
    }
  });

  mcp.server.setRequestHandler("tasks/cancel", { params: TASK_PARAMS }, async ({ taskId }) => {
    const { tabId, jobId, jobCtx, task } = resolveTask(taskId);
    let payload;
    try {
      payload = await cancelEvaluateJob(tabId, jobId, jobCtx, baseUrl, config);
    } catch (err) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Cannot cancel task ${taskId}: ${err.message}`);
    }
    if (payload?.state !== "cancelled") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Task ${taskId} already finished (${payload?.state})`);
    }
    return task(payload, { status: "cancelled" });
  });

  SKILLS.attach(mcp);
  return mcp;
}
