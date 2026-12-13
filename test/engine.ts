import assert from "node:assert/strict"
import { setTimeout as wait } from "node:timers/promises"
import { Engine, ENGINE_PROTOCOL, type EngineRequest } from "../src/engine"

const kv = new Map<string, string>()
const storage = {
  async get(key: string): Promise<string | null> { return kv.get(key) ?? null },
  async set(key: string, value: string): Promise<void> { kv.set(key, value) },
}
const engine = new Engine(storage)
const base = { protocol: ENGINE_PROTOCOL, session_id: "s3", runtime: "shell", project: "repo" } as const
const check = { ...base, phase: "check", command: "python manage.py migrate 123", call_id: "call" } as const
const failure = { ...check, phase: "result", outcome: "unknown", output: "Error: boom", timed_out: false, exit_code: 2 } as const

async function promote(command: string): Promise<void> {
  const events = ["s1", "s1", "s2"].map((session_id, i): EngineRequest => ({
    ...failure, command, session_id, call_id: String(i),
  }))
  for (const reply of await Promise.all(events.map((event) => engine.dispatch(event)))) assert(reply.recorded)
}

await promote(check.command)
assert.equal(kv.size, 1)
assert.equal((await engine.dispatch({ ...check, project: "other" })).action, "allow")
assert.equal((await engine.dispatch({ ...check, runtime: "remote" })).action, "allow")
assert.match((await engine.dispatch({ ...base, phase: "session_start" })).annotation ?? "", /migrate/)
const pair = await Promise.all([engine.dispatch(check), engine.dispatch({ ...check, call_id: "parallel" })])
assert.equal(pair[1]?.call_id, "parallel")
for (const vote of pair) assert.match(vote.reason ?? "", /REMINDER/)
await wait(650)
assert.equal((await engine.dispatch(check)).action, "allow")
assert((await engine.dispatch({ ...failure, exit_code: 0, timed_out: true })).recorded)
const restarted = new Engine(storage)
assert.match((await restarted.dispatch(check)).reason ?? "", /BLOCKED/)
await restarted.dispatch({ ...failure, exit_code: null })
assert.match((await restarted.dispatch(check)).reason ?? "", /BLOCKED/)
await restarted.dispatch({ ...base, phase: "session_end" })
assert.match((await restarted.dispatch(check)).reason ?? "", /REMINDER/)
for (let i = 0; i < 3; i++) {
  await restarted.dispatch({ ...failure, call_id: `ok-${i}`, exit_code: 0, outcome: "success" })
}
assert.equal((await restarted.dispatch({ ...base, phase: "session_start" })).annotation, null)

const diagnostic = "grep needle src/haystack.ts"
await promote(diagnostic)
assert.equal((await engine.dispatch({ ...check, command: diagnostic })).action, "allow")
assert.match((await engine.dispatch({ ...failure, command: diagnostic })).annotation ?? "", /NOTE/)
assert.equal((await engine.dispatch({ ...failure, command: diagnostic, exit_code: 1 })).recorded, false)
console.log("Embedded engine contract passed")
