/** Embedded command-gate API. Use a single engine writer per host KV namespace. */
import { createHash } from "node:crypto"
import { enforceBefore } from "./before"
import { enforceAfter } from "./after"
import { createEphemeralState, type EnforceContext } from "./context"
import { cleanupSession } from "./event"
import { sessionStartDigest } from "./messages"
import { SnapshotStore, Stores, TTL_DAYS, NOISE_TTL_DAYS } from "./store"
import type { NormalizedEvent } from "./types"

export const ENGINE_PROTOCOL = 1

/** Host persistence. Missing keys return null; denied or failed operations must reject. */
export interface EngineStorage {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

/** Scope identifiers are opaque; neither is used as a filesystem path. */
export type EngineRequest = {
  protocol: typeof ENGINE_PROTOCOL
  project: string
  runtime: string
  session_id: string
} & (
  | { phase: "session_start" | "session_end" }
  | { phase: "check"; command: string; call_id: string | null }
  | { phase: "result"; command: string; call_id: string | null; output: string; exit_code: number | null
      timed_out: boolean; outcome: "success" | "error" | "unknown" }
)

/** Correlates tool votes with the host call, including permissive and annotation-only replies. */
export interface EngineReply {
  protocol: typeof ENGINE_PROTOCOL
  call_id: string | null
  action: "allow" | "deny"
  reason: string | null
  annotation: string | null
  recorded: boolean
}

/** Serializes read → enforce → write, so concurrent events cannot lose a failure or a reminder. */
export class Engine {
  private tail = Promise.resolve()
  constructor(private readonly storage: EngineStorage) {}

  dispatch(request: EngineRequest): Promise<EngineReply> {
    const result = this.tail.then(() => this.handle(request))
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  private async handle(req: EngineRequest): Promise<EngineReply> {
    if (req.protocol !== ENGINE_PROTOCOL || !req.project || !req.runtime || !req.session_id) {
      throw new Error("Unsupported engine protocol or missing scope")
    }
    const scope = JSON.stringify([req.project, req.runtime])
    const key = `engine:v${ENGINE_PROTOCOL}:${createHash("sha256").update(scope).digest("hex")}`
    const raw = await this.storage.get(key)
    const records: unknown = raw === null ? [] : JSON.parse(raw)
    if (!Array.isArray(records)) throw new Error("Invalid engine snapshot")
    const store = new SnapshotStore(records)
    const ctx: EnforceContext = {
      stores: new Stores(store, null), ephemeral: createEphemeralState(), projectDir: "",
      iteratedVersionSupported: false, platform: process.platform, log: () => {}, onHookError: () => {},
    }
    const reply: EngineReply = {
      protocol: ENGINE_PROTOCOL, call_id: "call_id" in req ? req.call_id : null,
      action: "allow", reason: null, annotation: null, recorded: false,
    }
    if (req.phase === "session_start") {
      await store.runLocked(() => store.expire(TTL_DAYS, NOISE_TTL_DAYS))
      reply.annotation = await sessionStartDigest(ctx.stores)
    } else if (req.phase === "session_end") {
      await cleanupSession(req.session_id, ctx)
    } else if (req.phase === "check" || req.phase === "result") {
      const post = req.phase === "result" ? req : null
      const failed = post?.timed_out || post?.outcome === "error"
      const event: NormalizedEvent = {
        harness: "embedded", phase: post ? "post" : "pre", tool: "bash", args: { command: req.command },
        sessionId: req.session_id, callId: req.call_id, cwd: null, raw: null, channel: "exit",
        output: post?.output ?? null, errored: failed,
        exitCode: post?.exit_code ?? (post?.outcome === "success" ? 0 : null),
      }
      if (!post) Object.assign(reply, (await enforceBefore(event, ctx)).verdict)
      else if (failed || event.exitCode !== null) Object.assign(reply, await enforceAfter(event, ctx))
    } else {
      throw new Error("Unsupported engine phase")
    }
    if (store.dirty) await this.storage.set(key, JSON.stringify(await store.load()))
    return reply
  }
}
