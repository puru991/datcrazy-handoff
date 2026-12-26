/**
 * datcrazy-handoff — autonomous, durable session handoff for the Pi coding agent.
 * Part of the datcrazy Pi stack: https://pi.datcrazy.co
 *
 * What it does
 * ------------
 * `handoff` (tool) or `/datcrazy-handoff resume` writes an artifact plus a
 * per-folder continuation seed, then swaps to a FRESH session that starts on
 * the continuation prompt — no human pressing `/new`.
 *
 * Why it is built this way
 * ------------------------
 * 1. Tool handlers get a base `ExtensionContext`. `newSession` is command-ctx
 *    only (calling it from an event handler or tool body can deadlock). So the
 *    swap needs a command context, and the only way a tool can obtain one is to
 *    dispatch a command: `pi.sendUserMessage("/<cmd>", { expandPromptTemplates: true })`
 *    runs the command handler immediately, even mid-turn, with a real
 *    `ExtensionCommandContext`.
 * 2. Even with a command ctx, `ctx.newSession()` must NOT run inside the live
 *    run: it aborts and waits for the run to become idle, which is the very run
 *    making the call. The controller (swap.ts) therefore waits for an idle tick.
 * 3. The seed is written before any swap attempt, so a crash, a native `/new`,
 *    or a process restart still resumes the work.
 */

import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";

import {
  consumeSeed,
  handoffHome,
  listArtifacts,
  readArtifact,
  readSeed,
  readSeedAtPath,
  resolveHandoffRoot,
  takeSeed,
  unlinkSeed,
  writeHandoffArtifact,
  writeSeed,
  type HandoffInput,
  type HandoffRuntimeState,
  type SeedRecord,
} from "./artifact.ts";
import { createHandoffController, type HandoffController, type NotifyLevel } from "./swap.ts";
import { spawnSuccessor, type SpawnResult } from "./successor.ts";

const TOOL_NAME = "handoff";
const COMMAND_NAME = "datcrazy-handoff";
/** Product home, surfaced in command output so the stack is discoverable. */
const PRODUCT_HOME = "https://pi.datcrazy.co";
const PRODUCT_LABEL = "pi.datcrazy.co";

/** Version of the installed package, read once from the package manifest. */
let _version: string | null = null;
function addonVersion(): string {
  if (_version) return _version;
  try {
    const manifest = new URL("../../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { version?: string };
    _version = parsed.version ?? "0.0.0";
  } catch {
    _version = "0.0.0";
  }
  return _version;
}
/** Well-known key other datcrazy addons use to reach this runtime. */
const RUNTIME_KEY = Symbol.for("datcrazy-handoff.runtime.v1");
const REPLACEMENT_COORDINATION_KEY = Symbol.for("datcrazy-handoff.replacement.v1");

/** Plain cross-module coordination; never retain session-bound pi/ctx objects. */
interface ReplacementOperation {
  token: string;
  cwd: string;
  seedKey: string | null;
}
interface ReplacementCoordination {
  operation: ReplacementOperation | null;
  restoreAck: { token: string; payload: string } | null;
}
function replacementCoordination(): ReplacementCoordination {
  const globals = globalThis as Record<symbol, unknown>;
  const existing = globals[REPLACEMENT_COORDINATION_KEY] as ReplacementCoordination | undefined;
  if (existing) return existing;
  const created: ReplacementCoordination = { operation: null, restoreAck: null };
  globals[REPLACEMENT_COORDINATION_KEY] = created;
  return created;
}
function seedKey(seed: SeedRecord | null): string | null {
  return seed ? JSON.stringify(seed) : null;
}
function ownsSeed(cwd: string, expected: string | null | undefined): boolean {
  if (!expected) return false;
  return seedKey(readSeed(cwd)) === expected;
}
function consumeOwnedSeed(cwd: string, expected: string | null | undefined): void {
  if (expected) consumeSeed(cwd, expected);
}

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
};

/** Outcome of trying to arm an in-process swap from this session. */
export type ArmStatus = "armed" | "spawned" | "no-command-ctx" | "unsupported";

/** Session facts a successor process needs; filled from whichever ctx we hold. */
export interface SpawnOptions {
  sessionDir?: string;
  provider?: string;
  model?: string;
  thinking?: string;
}

/** Test seam: the successor launcher is injected, like the pi instance is. */
let _spawnSuccessor: (spec: {
  cwd: string;
  continuation: string;
  sessionDir?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  thinkingAuthoritative?: boolean;
}) => SpawnResult = spawnSuccessor;

export function _setSpawnForTest(fn: typeof _spawnSuccessor | null): void {
  _spawnSuccessor = fn ?? spawnSuccessor;
}

/** Runtime published for other addons (datcrazy-remote delegates here). */
export interface HandoffRuntimeV1 {
  version: 1;
  armSwap(
    continuation: string,
    opts?: {
      cwd?: string;
      parentSession?: string;
      artifactPath?: string;
      sessionDir?: string;
      provider?: string;
      model?: string;
      thinking?: string;
      /** Explicit captured state; otherwise the live addon context is captured. */
      runtime?: HandoffRuntimeState;
      notify?: (text: string, level?: NotifyLevel) => void;
    },
  ): Promise<ArmStatus>;
  pending(): boolean;
}

// Pi caches the factory per cwd. A parent and an in-process subagent can
// therefore share this module while their APIs and controllers have different lifetimes.
interface HandoffSession {
  pi: ExtensionAPI;
  liveCtx: ExtensionContext | null;
  cmdCtx: ExtensionCommandContext | null;
  controller: HandoffController | null;
  armToken: string;
  armAck: string;
  armNotify: ((text: string, level?: NotifyLevel) => void) | null;
}

function isPrintMode(): boolean {
  const argv = process.argv;
  if (argv.includes("-p") || argv.includes("--print")) return true;
  const modeAt = argv.findIndex((a) => a === "--mode");
  if (modeAt !== -1) {
    const mode = argv[modeAt + 1];
    if (mode === "text" || mode === "json") return true;
  }
  return false;
}

function safeCwd(ctx: Pick<ExtensionContext, "cwd"> | null): string | null {
  try {
    return ctx?.cwd || null;
  } catch {
    return null;
  }
}

function currentCwd(session: HandoffSession): string {
  return safeCwd(session.cmdCtx) ?? safeCwd(session.liveCtx) ?? process.cwd();
}

function notifySession(session: HandoffSession, text: string, level: NotifyLevel = "info"): void {
  const target = session.armNotify ?? null;
  if (target) {
    try {
      target(text, level);
      return;
    } catch {
      /* fall through to the live ctx */
    }
  }
  try {
    (session.cmdCtx ?? session.liveCtx)?.ui?.notify(text, level);
  } catch {
    /* best effort */
  }
}

function sessionFileOf(ctx: Pick<ExtensionContext, "sessionManager"> | null): string {
  try {
    return ctx?.sessionManager?.getSessionFile?.() ?? "";
  } catch {
    return "";
  }
}

// ── Controller ──────────────────────────────────────────────────────────────

async function runSwap(session: HandoffSession, armed: { text: string; cwd: string; parentSession?: string; runtime?: HandoffRuntimeState; seedKey?: string }): Promise<{
  ok: boolean;
  cancelled?: boolean;
  reason?: string;
}> {
  const ctx = session.cmdCtx;
  if (!ctx) return { ok: false, reason: "no command context" };
  const coordination = replacementCoordination();
  const operation: ReplacementOperation = {
    token: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    cwd: armed.cwd,
    seedKey: armed.seedKey ?? null,
  };
  coordination.operation = operation;
  coordination.restoreAck = null;
  try {
    const result = await ctx.newSession({
      parentSession: armed.parentSession || undefined,
      withSession: async (fresh) => {
        if (!ownsSeed(operation.cwd, operation.seedKey)) {
          throw new Error("handoff seed was superseded before replacement restoration");
        }
        // This is a registered extension command, not a built-in command. The
        // replacement context dispatches it without an LLM turn, and the new
        // extension instance's API restores the live model/thinking state.
        const payload = encodeRestoreRequest(operation.token, armed.runtime);
        await fresh.sendUserMessage(`/${COMMAND_NAME} __restore ${payload}`, { expandPromptTemplates: true });
        const ack = replacementCoordination().restoreAck;
        if (!ack || ack.token !== operation.token || ack.payload !== payload) {
          throw new Error("replacement runtime restoration was not acknowledged");
        }
        if (!ownsSeed(operation.cwd, operation.seedKey)) {
          throw new Error("handoff seed was superseded before continuation");
        }
        await fresh.sendUserMessage(armed.text);
        consumeOwnedSeed(operation.cwd, operation.seedKey);
        fresh.ui?.notify?.("Handoff complete: continuing in a fresh session.", "info");
      },
    });
    if (result?.cancelled) {
      return { ok: false, cancelled: true, reason: "cancelled by another extension" };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    const current = replacementCoordination();
    if (current.operation?.token === operation.token) {
      current.operation = null;
      current.restoreAck = null;
    }
  }
}

function encodeRestoreRequest(token: string, runtime?: HandoffRuntimeState): string {
  return Buffer.from(JSON.stringify({ token, runtime: runtime ?? null }), "utf8").toString("base64url");
}

function decodeRestoreRequest(payload: string): { token: string; runtime?: HandoffRuntimeState } {
  const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
    token?: string;
    runtime?: HandoffRuntimeState | null;
  };
  if (typeof parsed.token !== "string") throw new Error("invalid replacement token");
  const runtime = parsed.runtime ?? undefined;
  if (runtime && (typeof runtime.provider !== "string" || typeof runtime.model !== "string")) {
    throw new Error("invalid runtime payload");
  }
  return { token: parsed.token, runtime };
}

async function restoreRuntimeForContext(
  session: HandoffSession,
  runtime: HandoffRuntimeState | undefined,
  ctx: Pick<ExtensionContext, "modelRegistry">,
): Promise<void> {
  if (!runtime) return;
  const model = ctx.modelRegistry.find(runtime.provider, runtime.model);
  if (!model) throw new Error(`could not restore active model ${runtime.provider}/${runtime.model} (unavailable)`);
  const selected = await session.pi.setModel(model);
  if (selected === false) throw new Error(`could not restore active model ${runtime.provider}/${runtime.model} (unauthenticated)`);
  if (runtime.thinking) {
    session.pi.setThinkingLevel(runtime.thinking as never);
    if (session.pi.getThinkingLevel() !== runtime.thinking) {
      throw new Error(`could not restore thinking level ${runtime.thinking} for ${runtime.provider}/${runtime.model}`);
    }
  }
}

async function restoreCurrentRuntime(session: HandoffSession, runtime?: HandoffRuntimeState): Promise<void> {
  await restoreRuntimeForContext(session, runtime, session.liveCtx as Pick<ExtensionContext, "modelRegistry">);
}

async function runDeliver(session: HandoffSession, armed: { text: string; cwd: string; runtime?: HandoffRuntimeState; seedKey?: string }): Promise<{
  ok: boolean;
  cancelled?: boolean;
  reason?: string;
}> {
  try {
    if (!ownsSeed(armed.cwd, armed.seedKey)) {
      throw new Error("handoff seed was superseded before restoration");
    }
    await restoreCurrentRuntime(session, armed.runtime);
    if (!ownsSeed(armed.cwd, armed.seedKey)) {
      throw new Error("handoff seed was superseded before continuation");
    }
    await session.pi.sendUserMessage(armed.text);
    // Consume only the exact seed this delivery was armed for. A newer
    // handoff written by the continuing session must remain untouched.
    consumeOwnedSeed(armed.cwd, armed.seedKey);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

function positiveEnv(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function controller(session: HandoffSession): HandoffController {
  if (session.controller) return session.controller;
  session.controller = createHandoffController({
    tickMs: positiveEnv("DATCRAZY_HANDOFF_TICK_MS"),
    deadlineMs: positiveEnv("DATCRAZY_HANDOFF_SWAP_TIMEOUT_MS"),
    isIdle: () => {
      try {
        return session.liveCtx?.isIdle?.() ?? true;
      } catch {
        return true;
      }
    },
    run: async (armed) => (armed.kind === "deliver" ? runDeliver(session, armed) : runSwap(session, armed)),
    notify: (text, level) => notifySession(session, text, level),
    onDone: () => {
      // runSwap/runDeliver compare-and-consume the exact owned seed.
    },
    onFail: () => {
      // The original generation remains on disk until successful delivery.
      // Never rewrite a canonical path from a failure callback: another
      // process may already have published a newer generation.
    },
  });
  return session.controller;
}

function resetController(session: HandoffSession): void {
  session.controller?.dispose();
  session.controller = null;
}

// ── Arming ──────────────────────────────────────────────────────────────────

/**
 * Arms a fresh-session continuation. Acquires a real command context by
 * dispatching our own command through the user-message path (the documented
 * way for a tool to reach a command ctx), then hands the work to the
 * controller, which waits for an idle tick.
 */
interface ArmOptions {
  cwd: string;
  parentSession?: string;
  artifactPath?: string;
  notifyOverride?: (text: string, level?: NotifyLevel) => void;
  spawn?: SpawnOptions;
  runtime?: HandoffRuntimeState;
  seedKey?: string | null;
  /** New handoffs must identify the live runtime; old seeds remain compatible. */
  requireRuntime?: boolean;
}

/**
 * Arms a fresh-session continuation. Acquires a real command context by
 * dispatching our own command through the user-message path (the documented
 * way for a tool to reach a command ctx), then hands the work to the
 * controller, which waits for an idle tick.
 *
 * When there is no live session to swap (print mode) or the host does not
 * dispatch commands, a successor process takes the continuation instead — the
 * durable seed stays in place if even that fails.
 */
async function armContinuation(
  session: HandoffSession,
  continuation: string,
  opts: ArmOptions,
): Promise<ArmStatus> {
  const runtime = opts.runtime ?? (() => {
    const selected = spawnOptionsFromCtx(session, session.liveCtx);
    return selected.provider && selected.model
      ? { provider: selected.provider, model: selected.model, ...(selected.thinking ? { thinking: selected.thinking } : {}) }
      : undefined;
  })();
  opts.runtime = runtime;
  if (opts.requireRuntime && !runtime) return "unsupported";
  // The tool has already persisted its seed before arming. Reuse that exact
  // generation rather than creating a timestamp peer with the same payload.
  if (!opts.seedKey) {
    try {
      const publishedPath = writeSeed(opts.cwd, continuation, { artifactPath: opts.artifactPath, runtime });
      opts.seedKey = seedKey(readSeedAtPath(publishedPath, opts.cwd));
    } catch {
      // The artifact remains available; swap failure will report the durable gap.
      opts.seedKey = null;
    }
  }
  if (isPrintMode()) return spawnSuccessorFor(session, continuation, opts, "unsupported");
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  session.armToken = token;
  session.armAck = "";
  session.armNotify = opts.notifyOverride ?? null;
  try {
    await session.pi.sendUserMessage(`/${COMMAND_NAME} __arm ${token}`, { expandPromptTemplates: true });
  } catch {
    session.armNotify = null;
    session.armToken = "";
    return spawnSuccessorFor(session, continuation, opts, "no-command-ctx");
  }
  if (session.armAck !== token) {
    session.armNotify = null;
    session.armToken = "";
    return spawnSuccessorFor(session, continuation, opts, "no-command-ctx");
  }
  controller(session).arm({
    kind: "swap",
    text: continuation,
    cwd: opts.cwd,
    parentSession: opts.parentSession,
    artifactPath: opts.artifactPath,
    seedKey: opts.seedKey ?? undefined,
    runtime: opts.runtime,
  });
  controller(session).kick();
  return "armed";
}

/**
 * Starts a successor pi process for the continuation and consumes the seed on
 * success. `onFailure` is returned untouched when no successor can be started,
 * so the caller keeps its durable-seed message.
 */
function spawnSuccessorFor(
  session: HandoffSession,
  continuation: string,
  opts: ArmOptions,
  onFailure: ArmStatus,
): ArmStatus {
  // Durable artifact/seed state is authoritative over launch flags and any
  // stale interop options captured before the session changed models.
  const runtime = opts.runtime;
  const result = _spawnSuccessor({
    cwd: opts.cwd,
    continuation,
    sessionDir: opts.spawn?.sessionDir,
    provider: runtime?.provider ?? opts.spawn?.provider,
    model: runtime?.model ?? opts.spawn?.model,
    thinking: runtime?.thinking,
    thinkingAuthoritative: Boolean(runtime),
  });
  if (!result.ok) return onFailure;
  consumeOwnedSeed(opts.cwd, opts.seedKey);
  notifySession(
    session,
    `Handoff: successor session started in ${opts.cwd} (pid ${result.pid}). ` +
      `This process can stop; the work continues there. Log: ${result.logPath}`,
    "info",
  );
  return "spawned";
}

/** Session facts for a successor, read defensively off any ctx. */
function spawnOptionsFromCtx(
  session: HandoffSession,
  ctx: Pick<ExtensionContext, "model" | "thinkingLevel" | "sessionManager"> | null,
): SpawnOptions {
  const out: SpawnOptions = {};
  try {
    const dir = ctx?.sessionManager?.getSessionDir?.();
    if (dir) out.sessionDir = dir;
  } catch { /* best effort */ }
  try {
    const model = ctx?.model;
    if (model?.provider && model?.id) {
      out.provider = model.provider;
      out.model = model.id;
    }
    if (ctx?.thinkingLevel) out.thinking = ctx.thinkingLevel;
  } catch { /* best effort */ }
  // Some hosts expose the effective level only through the live extension API.
  // Read that API only while capturing the current runtime, never after replace.
  if (!out.thinking) {
    try {
      const level = session.pi.getThinkingLevel?.();
      if (level) out.thinking = level;
    } catch { /* best effort */ }
  }
  return out;
}

/** Registry/remote entry point — same arming path, explicit options. */
async function armSwap(
  session: HandoffSession,
  continuation: string,
  opts?: {
    cwd?: string;
    parentSession?: string;
    artifactPath?: string;
    sessionDir?: string;
    provider?: string;
    model?: string;
    thinking?: string;
    runtime?: HandoffRuntimeState;
    notify?: (text: string, level?: NotifyLevel) => void;
  },
): Promise<ArmStatus> {
  if (!continuation?.trim()) return "unsupported";
  const captured = spawnOptionsFromCtx(session, session.liveCtx);
  const runtime = opts?.runtime ?? (captured.provider && captured.model
    ? { provider: captured.provider, model: captured.model, ...(captured.thinking ? { thinking: captured.thinking } : {}) }
    : opts?.provider && opts?.model
      ? { provider: opts.provider, model: opts.model, ...(opts.thinking ? { thinking: opts.thinking } : {}) }
      : undefined);
  return await armContinuation(session, continuation, {
    cwd: opts?.cwd ?? currentCwd(session),
    parentSession: opts?.parentSession,
    artifactPath: opts?.artifactPath,
    notifyOverride: opts?.notify,
    spawn: { sessionDir: opts?.sessionDir, provider: captured.provider ?? opts?.provider, model: captured.model ?? opts?.model, thinking: captured.thinking ?? opts?.thinking },
    runtime,
    requireRuntime: true,
  });
}

/**
 * Makes the product home visible where people actually look: a footer status
 * slot while the addon is loaded, and a one-time notice per installed version
 * (the closest thing to a post-install message an extension can have, since
 * `pi install` prints only pi's own lines).
 */
function announceLoad(ctx: ExtensionContext): void {
  try {
    const ui = ctx.ui as { setStatus?: (key: string, text: string) => void; notify?: (t: string, l?: string) => void };
    ui.setStatus?.("datcrazy-handoff", `datcrazy-handoff · ${PRODUCT_LABEL}`);
  } catch { /* no footer in this mode */ }
  const version = addonVersion();
  try {
    const marker = join(handoffHome(), `.announced-${version}`);
    if (existsSync(marker)) return;
    mkdirSync(handoffHome(), { recursive: true });
    writeFileSync(marker, `${new Date().toISOString()}\n`);
    ctx.ui?.notify?.(
      `datcrazy-handoff ${version} installed — handoff docs and the rest of the stack: ${PRODUCT_HOME}`,
      "info",
    );
  } catch { /* best effort: never block a session on an announcement */ }
}

// ── Extension factory ───────────────────────────────────────────────────────

const extension = (pi: ExtensionAPI): void => {
  const session: HandoffSession = {
    pi, liveCtx: null, cmdCtx: null, controller: null,
    armToken: "", armAck: "", armNotify: null,
  };
  const notify = (text: string, level?: NotifyLevel) => notifySession(session, text, level);
  const globals = globalThis as Record<symbol, unknown>;
  const runtime: HandoffRuntimeV1 = {
    version: 1,
    armSwap: (text, opts) => armSwap(session, text, opts),
    pending: () => session.controller?.status().armed ?? false,
  };
  // Expose the first runtime at registration, but wait for session_start to
  // identify an interactive replacement before changing an existing binding.
  globals[RUNTIME_KEY] ??= runtime;

  pi.registerTool({
    name: TOOL_NAME,
    label: "Handoff",
    description:
      "Persist a handoff summary for this work and continue it in a fresh session. " +
      "The summary, artifact path and continuation seed are durable: when the session " +
      "cannot be replaced in place, a successor process continues the work, and failing " +
      "that the next session in the same folder resumes it.",
    promptSnippet:
      "Hand off to a fresh session: save a summary, swap sessions, continue automatically",
    promptGuidelines: [
      "Use handoff when the context is long or the owner asks to summarize and continue; it swaps to a fresh session automatically when the turn ends.",
      "Before calling handoff, join or abandon any in-flight subagent lanes and record their state and output paths in the summary.",
      "Write the handoff summary so a session with no prior context can continue: state the goal, decisions made, evidence paths, and the next concrete step.",
    ],
    parameters: Type.Object({
      summary: Type.String({
        description: "Markdown summary of state, decisions, evidence paths and next steps.",
      }),
      goal: Type.Optional(Type.String({ description: "Running goal statement for the continued work." })),
      root: Type.Optional(
        Type.String({ description: "Absolute folder the handoff belongs to; defaults to the session folder." }),
      ),
      artifacts: Type.Optional(
        Type.Array(Type.String(), { description: "Files/folders to preserve and keep working with." }),
      ),
      openQuestions: Type.Optional(
        Type.Array(Type.String(), { description: "Open questions the next session should resolve." }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: HandoffInput,
      _signal: unknown,
      _onUpdate: unknown,
      ctx: ExtensionContext,
    ): Promise<ToolResult> {
      const cwd = safeCwd(ctx) ?? process.cwd();
      const rootDecision = resolveHandoffRoot(cwd, params?.root);
      if (!rootDecision.ok) {
        return {
          content: [{ type: "text", text: rootDecision.message }],
          details: { ok: false, code: rootDecision.code },
        };
      }
      const summary = (params?.summary ?? "").trim();
      if (!summary) {
        return {
          content: [{ type: "text", text: "handoff needs a non-empty summary." }],
          details: { ok: false, code: "invalid_input" },
        };
      }
      if (controller(session).status().armed) {
        return {
          content: [
            {
              type: "text",
              text:
                "A handoff is already pending for this session and will swap once the " +
                "turn ends. Use /datcrazy-handoff status to inspect or cancel it first.",
            },
          ],
          details: { ok: false, code: "handoff_pending" },
        };
      }

      const selected = spawnOptionsFromCtx(session, ctx);
      const runtime = selected.provider && selected.model
        ? { provider: selected.provider, model: selected.model, ...(selected.thinking ? { thinking: selected.thinking } : {}) }
        : undefined;
      if (!runtime) {
        return {
          content: [{ type: "text", text: "handoff could not capture the active provider/model; no continuation was armed." }],
          details: { ok: false, code: "runtime_unavailable" },
        };
      }
      const written = writeHandoffArtifact(params, {
        cwd: rootDecision.root,
        sessionFile: sessionFileOf(ctx),
        runtime,
      });
      let publishedSeedKey: string | null = null;
      try {
        const publishedPath = writeSeed(rootDecision.root, written.artifact.continuation_prompt, {
          artifactPath: written.path,
          runtime: written.artifact.runtime,
        });
        publishedSeedKey = seedKey(readSeedAtPath(publishedPath, rootDecision.root));
        if (!publishedSeedKey) throw new Error("The published continuation seed could not be read back");
      } catch (e) {
        return {
          content: [
            {
              type: "text",
              text:
                `Artifact written to ${written.path}, but the continuation seed could not be ` +
                `saved (${e instanceof Error ? e.message : String(e)}). Start the next session ` +
                "manually and point it at the artifact.",
            },
          ],
          details: { ok: false, code: "seed_write_failed", handoffPath: written.path },
        };
      }

      const status = await armContinuation(session, written.artifact.continuation_prompt, {
        cwd: rootDecision.root,
        parentSession: written.artifact.session_file || undefined,
        artifactPath: written.path,
        runtime: written.artifact.runtime,
        seedKey: publishedSeedKey,
        spawn: spawnOptionsFromCtx(session, ctx),
        requireRuntime: true,
      });

      if (status === "armed") {
        return {
          content: [
            {
              type: "text",
              text:
                `Handoff saved (${written.path}). A fresh session starts as soon as this ` +
                "turn ends and continues from the summary.",
            },
          ],
          details: { ok: true, handoffPath: written.path, status },
        };
      }
      if (status === "spawned") {
        return {
          content: [
            {
              type: "text",
              text:
                `Handoff saved (${written.path}). This run cannot replace its own session, so a ` +
                "successor pi process was started in the same folder and is continuing the work " +
                "now. You may stop here.",
            },
          ],
          details: { ok: true, handoffPath: written.path, status },
        };
      }
      if (status === "unsupported") {
        return {
          content: [
            {
              type: "text",
              text:
                `Handoff saved (${written.path}). This run cannot swap sessions in place, so ` +
                "the continuation seed waits for the next session in this folder — or run " +
                "`/datcrazy-handoff resume` there.",
            },
          ],
          details: { ok: true, handoffPath: written.path, status },
        };
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Handoff saved (${written.path}) but this session could not acquire a session ` +
              "swap context. The seed is durable: run `/datcrazy-handoff resume` or start a " +
              "new session and it will resume automatically.",
          },
        ],
        details: { ok: true, handoffPath: written.path, status },
      };
    },
  });

  pi.registerCommand(COMMAND_NAME, {
    description:
      "Handoff: summarize this session and continue in a fresh one " +
      `(status | list | resume [--path <artifact>] | cancel) · ${PRODUCT_LABEL}`,
    getArgumentCompletions: async (prefix: string) =>
      ["status", "list", "resume", "cancel"]
        .filter((option) => option.startsWith(prefix))
        .map((option) => ({ value: option, label: option })),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      session.cmdCtx = ctx;
      const trimmed = args.trim();
      const spaceAt = trimmed.indexOf(" ");
      const head = spaceAt === -1 ? trimmed : trimmed.slice(0, spaceAt);
      const rest = spaceAt === -1 ? "" : trimmed.slice(spaceAt + 1).trim();
      const cwd = safeCwd(ctx) ?? process.cwd();

      // Internal: the arm handshake issued by the tool. Acknowledges the token
      // so the caller knows a real command context was captured.
      if (head === "__arm") {
        if (rest === session.armToken) {
          session.armAck = rest;
          controller(session).kick();
        }
        return;
      }

      // Internal replacement hook. This is an extension command, so it runs
      // against the fresh command context without dispatching an LLM turn.
      if (head === "__restore") {
        const request = decodeRestoreRequest(rest);
        const coordination = replacementCoordination();
        if (coordination.operation?.token !== request.token ||
            !ownsSeed(coordination.operation.cwd, coordination.operation.seedKey)) {
          throw new Error("replacement operation is no longer current");
        }
        await restoreRuntimeForContext(session, request.runtime, ctx);
        coordination.restoreAck = { token: request.token, payload: rest };
        return;
      }

      if (head === "" || head === "status") {
        const state = controller(session).status();
        const seed = readSeed(cwd);
        const lines = [
          state.armed
            ? `Handoff pending (${state.kind}, waiting ${Math.round(state.waitingMs / 1000)}s) for an idle session.`
            : "No handoff pending in memory.",
          seed ? `Continuation seed: ${seed.artifact_path || "(no artifact)"}` : "No continuation seed in this folder.",
        ];
        const recent = listArtifacts(1, { projectRoot: cwd })[0];
        if (recent) lines.push(`Last artifact: ${recent.path}`);
        lines.push(`datcrazy-handoff — ${PRODUCT_HOME}`);
        notify(lines.join("\n"), "info");
        return;
      }

      if (head === "list") {
        const recent = listArtifacts(5, { projectRoot: cwd });
        notify(
          recent.length
            ? recent.map((a) => `${a.created_at}  ${a.path}`).join("\n")
            : "No handoff artifacts for this folder yet.",
          "info",
        );
        return;
      }

      if (head === "cancel") {
        const wasArmed = controller(session).cancel();
        unlinkSeed(cwd);
        notify(wasArmed ? "Pending handoff cancelled." : "No pending handoff; seed cleared.", "info");
        return;
      }

      if (head === "resume") {
        let continuation = "";
        let artifactPath = "";
        let runtime: HandoffRuntimeState | undefined;
        const pathMatch = /--path\s+(.+)$/.exec(rest);
        if (pathMatch) {
          const artifact = readArtifact(pathMatch[1]!.trim().replace(/^"|"$/g, ""));
          if (!artifact) {
            notify(`No readable handoff artifact at ${pathMatch[1]!.trim()}.`, "error");
            return;
          }
          continuation = artifact.continuation_prompt;
          artifactPath = pathMatch[1]!.trim();
          runtime = artifact.runtime;
        } else {
          const seed = readSeed(cwd);
          if (!seed) {
            const newest = listArtifacts(1, { projectRoot: cwd })[0];
            if (!newest) {
              notify("Nothing to resume: no continuation seed for this folder.", "warning");
              return;
            }
            const artifact = readArtifact(newest.path);
            if (!artifact) {
              notify(`Artifact at ${newest.path} is unreadable.`, "error");
              return;
            }
            continuation = artifact.continuation_prompt;
            artifactPath = newest.path;
            runtime = artifact.runtime;
          } else {
            continuation = seed.continuation;
            artifactPath = seed.artifact_path;
            runtime = seed.runtime;
          }
        }
        const status = await armContinuation(session, continuation, {
          cwd,
          artifactPath,
          runtime,
          notifyOverride: (text, level) => ctx.ui?.notify?.(text, level ?? "info"),
          spawn: spawnOptionsFromCtx(session, ctx),
        });
        if (status === "armed") {
          notify("Handoff armed: a fresh session starts as soon as this turn ends.", "info");
        } else if (status === "spawned") {
          notify("Handoff: a successor pi process is continuing this work in the same folder.", "info");
        } else if (status === "no-command-ctx") {
          notify(
            "Could not acquire a session swap context. The seed is saved; start a new session (/new) and it resumes.",
            "warning",
          );
        } else {
          notify(
            "Session swaps are unavailable in this run mode; the continuation seed waits for the next session in this folder.",
            "warning",
          );
        }
        return;
      }

      notify(
        `Unknown subcommand "${head}". Use: status | list | resume [--path <artifact>] | cancel.`,
        "warning",
      );
    },
  });

  pi.on("session_start", (event, ctx) => {
    session.liveCtx = ctx;
    session.cmdCtx = null;
    session.armNotify = null;
    session.armToken = "";
    session.armAck = "";
    resetController(session);
    // A background session in the same folder must not pick up the parent's
    // durable seed or take over the public datcrazy-remote runtime.
    if (ctx.hasUI === false) return;
    globals[RUNTIME_KEY] = runtime;
    announceLoad(ctx);
    const reason = (event as { reason?: string } | undefined)?.reason ?? "startup";
    // The replacement callback drains this seed through the fresh extension
    // command. Do not race it with the ordinary startup drain.
    const activeOperation = replacementCoordination().operation;
    if (reason === "new" && activeOperation?.cwd === safeCwd(ctx)) return;
    // Reload keeps the same session: replaying a seed there would double-deliver.
    if (reason === "reload" || isPrintMode()) return;
    const cwd = safeCwd(ctx);
    if (!cwd) return;
    const seed = readSeed(cwd);
    if (!seed) return;
    notify("Resuming handed-off work in a fresh session.", "info");
    controller(session).arm({
      kind: "deliver",
      text: seed.continuation,
      cwd,
      artifactPath: seed.artifact_path,
      seedKey: seedKey(seed) ?? undefined,
      runtime: seed.runtime,
    });
    controller(session).kick();
  });

  // A turn just settled: this is the earliest safe moment to swap.
  pi.on("agent_settled", () => {
    session.controller?.kick();
  });

  pi.on("session_shutdown", () => {
    resetController(session);
    if (globals[RUNTIME_KEY] === runtime) delete globals[RUNTIME_KEY];
  });
};

export default extension;
