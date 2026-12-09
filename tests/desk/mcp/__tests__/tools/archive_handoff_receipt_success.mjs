// Explicit preload for one owned IPC control; never a native Windows observation.
import { registerHooks } from "node:module"

const target = new URL("../../../../../plugins/desk/mcp/src/tools/archive-move.js", import.meta.url).href
registerHooks({
  load(url, context, nextLoad) {
    if (url !== target) return nextLoad(url, context)
    return { format: "module", shortCircuit: true, source: `
      import { promises as fs } from "node:fs"
      export async function openArchiveMoveSession({ source, destination }) {
        const state = { released: false, closed: false, forced: false, movement: "not_released", retirement: "unconfirmed" }
        const receipt = {
          scope: "synthetic_capture_success", capturedValidated: true, admissionValidated: false,
          cleanupConfirmed: false, cleanupFailure: false, destinationParentValidation: "validated",
          events: [{ type: "capture_requested", sequence: 1 }, { type: "native_captured", sequence: 2 }],
          archiveMove: state,
        }
        const event = (type) => receipt.events.push({ type, sequence: receipt.events.length + 1 })
        return {
          get receipt() { return structuredClone(receipt) },
          async admit() {
            event("admission_requested")
            receipt.admissionValidated = true
            event("native_ready")
            return structuredClone(state)
          },
          async move(beforeMove) {
            event("callback_started")
            await beforeMove()
            event("callback_completed")
            state.released = true
            event("GO_attempted")
            await fs.rename(source, destination)
            state.movement = "confirmed"
            state.closed = true
            state.retirement = "confirmed"
            receipt.cleanupConfirmed = true
            event("session_settled")
            return structuredClone(state)
          },
          async close() {
            if (!state.closed) {
              state.closed = true
              state.retirement = "confirmed"
              receipt.cleanupConfirmed = true
              event("session_settled")
            }
            return structuredClone(state)
          },
        }
      }
    ` }
  },
})
