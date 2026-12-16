import { Plugin } from "@opencode/plugin"
import { channelFrom, channelObserver } from "./channel"
import { Channels, Preferences } from "./rpc"
import { settingsMetadata, storedSettings, type SessionSettings } from "./settings"
import { matchTokenLogs, tokenLogReader, type LogRequest } from "./provider-log"
import { installGuard } from "./guard"

export default Plugin.define({
  id: "request-metrics",
  async setup(ctx) {
    // All location activations join the same provider/model coordinator.
    const guard = await installGuard(ctx)
    const writes = new Map<string, Promise<unknown>>()
    await ctx.rpc.register(Preferences, {
      update: async (input) => {
        const { sessionID, initialize, ...patch } = input as Partial<SessionSettings> & { sessionID: string; initialize?: boolean }
        const task = (writes.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(async () => {
          const session = await ctx.session.get({ sessionID })
          const saved = storedSettings(session.metadata)
          const update = initialize ? Object.fromEntries(Object.entries(patch).filter(([key]) => saved[key as keyof SessionSettings] === undefined)) : patch
          const settings = { hundredths: 10, toolsExpanded: true, cacheHitCurve: false, ...saved, ...update }
          const metadata = settingsMetadata(session.metadata, settings)
          await ctx.session.update({ sessionID, metadata: metadata as NonNullable<typeof session.metadata> })
          return { hundredths: settings.hundredths, toolsExpanded: settings.toolsExpanded, cacheHitCurve: settings.cacheHitCurve }
        })
        writes.set(sessionID, task)
        void task.then(() => { if (writes.get(sessionID) === task) writes.delete(sessionID) }, () => { if (writes.get(sessionID) === task) writes.delete(sessionID) })
        return task
      },
    })
    const key = (session: string, response: string) => `channel/${encodeURIComponent(session)}/${encodeURIComponent(response)}`
    const readLogs = tokenLogReader()
    const rpc = await ctx.rpc.register(Channels, {
      get: async (input) => {
        const { sessionID, responseIDs, requests = [] } = input as { sessionID: string; responseIDs: string[]; requests?: LogRequest[] }
        const result: Record<string, string> = {}
        await Promise.all(responseIDs.map(async (id) => {
          const stored = await ctx.storage.get(key(sessionID, id))
          if (typeof stored === "string") result[id] = stored
        }))
        const wanted = new Set(responseIDs)
        const submitted = [...new Map(requests.filter((entry) => wanted.has(entry.responseID)).map((entry) => [entry.responseID, entry])).values()]
        for (const providerID of new Set(submitted.filter((entry) => !result[entry.responseID]).map((entry) => entry.provider))) {
          try {
            const provider = await ctx.provider.get({ providerID })
            const logs = await readLogs(provider.data.settings)
            const matched = matchTokenLogs(submitted.filter((entry) => entry.provider === providerID), logs)
            for (const [responseID, channel] of Object.entries(matched)) {
              if (result[responseID]) continue
              await ctx.storage.set(key(sessionID, responseID), channel)
              result[responseID] = channel
              await rpc.events.emit("updated", { sessionID, responseID, channel })
            }
          } catch { /* Log access is optional; never print provider credentials or raw logs. */ }
        }
        return result
      },
    })
    const report = (sessionID: string) => (responseID: string, channel: string) => {
      void ctx.storage.set(key(sessionID, responseID), channel)
        .then(() => rpc.events.emit("updated", { sessionID, responseID, channel }))
        .catch(() => console.warn("[request-metrics] Could not save response channel"))
    }
    await ctx.session.hook("http.response", (event) => {
      if (event.kind !== "primary" || !event.response.ok || !event.response.body) return
      const response = event.response
      const type = response.headers.get("content-type") ?? ""
      if (!type.includes("text/event-stream") && !type.includes("application/json")) return
      const observer = channelObserver(report(event.sessionID), channelFrom(Object.fromEntries(response.headers)), type.includes("application/json"))
      const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { observer.push(chunk); controller.enqueue(chunk) },
        flush() { observer.finish() },
      }))
      event.response = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
    })
    await ctx.session.hook("experimental.ws.receive", (event) => {
      if (event.kind !== "primary") return
      const observer = channelObserver(report(event.sessionID), undefined, true)
      observer.push(new TextEncoder().encode(event.frame))
      observer.finish()
    })
    return () => guard.dispose()
  },
})
