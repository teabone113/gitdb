// TEST-ONLY report rewriter of the GitHub-shaped transport shim (github-shim.ts).
//
// `shape <file> <push args...>`: prints the porcelain report in <file> with
// every `[remote rejected] (atomic transaction failed)` line (stock
// receive-pack's report for the refs it did not refuse itself) rewritten the
// way GitHub reported those refs in every refused atomic push of the live
// probe: as if each had been applied (`*` created, ` ` updated, `-` deleted).
//
// `lie <file> <push args...>`: prints a fabricated all-success report for
// every refspec without anything having been sent.
import { readFileSync } from "node:fs"

const [mode, file, errFile, ...args] = process.argv.slice(2)
const leases = new Map()
for (const arg of args) {
  const match = /^--force-with-lease=([^:]+):(.*)$/.exec(arg)
  if (match) leases.set(match[1], match[2])
}
const short = (oid) => (oid ?? "").slice(0, 7)
const applied = (src, dst) => {
  if (src === "") return `-\t:${dst}\t[deleted]`
  const lease = leases.get(dst)
  if (lease === undefined || lease === "") return `*\t${src}:${dst}\t[new reference]`
  return ` \t${src}:${dst}\t${short(lease)}..${short(src)}`
}

if (mode === "lie") {
  const dash = args.indexOf("--")
  const refspecs = dash < 0 ? [] : args.slice(dash + 2)
  const lines = ["To github.com"]
  for (const refspec of refspecs) {
    const colon = refspec.lastIndexOf(":")
    lines.push(applied(refspec.slice(0, colon), refspec.slice(colon + 1)))
  }
  lines.push("Done")
  process.stdout.write(`${lines.join("\n")}\n`)
} else {
  const text = readFileSync(file, "utf8")
  // The ref receive-pack's transaction failed on, named as GitHub names it.
  const culprit = /cannot lock ref '([^']+)': ([^\n]*)/.exec(readFileSync(errFile, "utf8"))
  const out = text.split("\n").map((line) => {
    const [flag, refs, summary] = line.split("\t")
    if (
      flag !== "!" ||
      refs === undefined ||
      summary !== "[remote rejected] (atomic transaction failed)"
    ) {
      return line
    }
    const colon = refs.lastIndexOf(":")
    const dst = refs.slice(colon + 1)
    if (culprit !== null && culprit[1] === dst) {
      return `!\t${refs}\t[remote rejected] (cannot lock ref '${dst}': ${culprit[2]})`
    }
    return applied(refs.slice(0, colon), dst)
  })
  process.stdout.write(out.join("\n"))
}
