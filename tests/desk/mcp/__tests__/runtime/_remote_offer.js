import { createHash, randomUUID } from "node:crypto"

const digest = text => createHash("sha256").update(text).digest("hex")

// A synthetic Shepherd contract-1 record: the wake id binds the exact offer, destination and callback.
export function offerRecord(manifest, done, { legacy = false, generation = 1, session = "11111111-2222-4333-8444-555555555555", offerId = randomUUID(), ...fields } = {}) {
  const { occurrence, message } = manifest
  const runner = "test", host = "far", delivery = "immediate"
  const payload = digest(message)
  const wire = legacy ? occurrence : `offer:${digest(JSON.stringify([occurrence, runner, offerId, generation, manifest, session, host, delivery, done]))}`
  const bytes = createHash("sha1").update(Buffer.from("6d1f3a5258c14a8e9a4e3f0b9c7d2e11", "hex")).update(JSON.stringify([wire, session, payload])).digest()
  bytes[6] = 0x50 | (bytes[6] & 15)
  bytes[8] = 0x80 | (bytes[8] & 63)
  const wakeId = bytes.toString("hex", 0, 16).replace(/^(........)(....)(....)(....)(.*)$/u, "$1-$2-$3-$4-$5")
  return { occurrence, runner, name: manifest.name, session, host, message, delivery, digest: payload, wakeId, phase: "pending", firstAt: "2026-12-01T11:59:00Z", attempts: 1,
    ...(!legacy ? { generation, offerId, manifest } : {}), done, ...fields }
}
