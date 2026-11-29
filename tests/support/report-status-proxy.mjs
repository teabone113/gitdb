// A fake `git-receive-pack` for the push report-status tests (#13 review).
//
// It runs the real `git receive-pack` and passes the protocol through
// unchanged, except for the per-ref lines of the report-status, which travel
// inside side-band 1 as nested pkt-lines. `RP_MODE` selects the rewrite:
//
// - `drop`: remove every `ok <ref>` / `ng <ref> <reason>` line and keep
//   `unpack ok`: the remote applied (or refused) the update but its per-ref
//   report never reached the client, as on a connection lost mid-report.
// - `ngfailed`: rewrite every `ng <ref> <reason>` to `ng <ref> failed`, the
//   reason GitHub reports for some refused concurrent updates.
// - anything else: pass everything through.
//
// `REAL_GIT` names the real Git binary.
import { spawn } from "node:child_process"

const [gitDir] = process.argv.slice(2)
const mode = process.env.RP_MODE ?? ""
const child = spawn(process.env.REAL_GIT ?? "git", ["receive-pack", gitDir], {
  stdio: ["pipe", "pipe", "inherit"],
})
process.stdin.pipe(child.stdin)

const pkt = (payload) => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0")), body])
}
/** Splits pkt-lines; `null` is a flush packet. */
const parse = (buffer) => {
  const packets = []
  let offset = 0
  while (offset + 4 <= buffer.length) {
    const length = Number.parseInt(buffer.subarray(offset, offset + 4).toString(), 16)
    if (length === 0) {
      packets.push(null)
      offset += 4
      continue
    }
    if (offset + length > buffer.length) break
    packets.push(buffer.subarray(offset + 4, offset + length))
    offset += length
  }
  return { packets, consumed: offset }
}

let buffer = Buffer.alloc(0)
let advertised = false
child.stdout.on("data", (data) => {
  buffer = Buffer.concat([buffer, data])
  if (advertised) return
  // The ref advertisement (up to its flush) goes through as it arrives.
  const { packets } = parse(buffer)
  const flush = packets.indexOf(null)
  if (flush < 0) return
  let length = 0
  for (const packet of packets.slice(0, flush + 1))
    length += packet === null ? 4 : packet.length + 4
  process.stdout.write(buffer.subarray(0, length))
  buffer = buffer.subarray(length)
  advertised = true
})
child.stdout.on("end", () => {
  const out = []
  for (const packet of parse(buffer).packets) {
    if (packet === null) {
      out.push(Buffer.from("0000"))
      continue
    }
    if (packet[0] !== 1) {
      out.push(pkt(packet))
      continue
    }
    const kept = []
    for (const inner of parse(packet.subarray(1)).packets) {
      if (inner === null) {
        kept.push(Buffer.from("0000"))
        continue
      }
      const line = inner.toString()
      if (mode === "drop" && /^(ok|ng) /.test(line)) continue
      if (mode === "ngfailed" && /^ng /.test(line)) {
        kept.push(pkt(line.replace(/^ng (\S+) .*\n?$/, "ng $1 failed\n")))
        continue
      }
      kept.push(pkt(inner))
    }
    out.push(pkt(Buffer.concat([Buffer.from([1]), ...kept])))
  }
  process.stdout.write(Buffer.concat(out))
})
child.on("close", (code) => {
  process.exitCode = code ?? 1
})
