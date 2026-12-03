import type { GitDbStructuredRevisionView } from "../../storage/store.js"

/**
 * Expected UTF-8 bytes one batched read of a staged candidate's files may
 * cover (#41). A file expected to be larger is read on its own.
 */
export const CANDIDATE_READ_GROUP_BYTES = 1024 * 1024

/** One file of a staged candidate and its expected content (`null`: removed). */
export type CandidateFileCheck = {
  readonly path: string
  readonly expected: string | null
}

/**
 * Reads the stored content of each checked file of a candidate view, yielding
 * `[check, actual]` in the order given, so a caller that stops at the first
 * difference reads nothing after it beyond the current group (#41).
 *
 * Consecutive files whose expected UTF-8 bytes fit `groupBytes` together are
 * read with one `readFiles` call that asks the store to refuse more stored
 * bytes than expected (`maxBytes`); bytes beyond the expected total cannot
 * match anyway. A group whose batched read fails, is refused, or returns
 * anything but one string or `null` per path is read again file by file with
 * `readFile`, as are a file expected to exceed `groupBytes` and a group of
 * one, so a missing or unreadable file fails exactly as an unbatched read
 * does, at its position. What is compared never depends on the expected
 * content: only the grouping does.
 */
export async function* readCandidateFiles(
  view: Pick<GitDbStructuredRevisionView, "readFile" | "readFiles">,
  checks: readonly CandidateFileCheck[],
  groupBytes: number = CANDIDATE_READ_GROUP_BYTES,
): AsyncGenerator<readonly [CandidateFileCheck, string | null]> {
  const sizes = checks.map((check) => (check.expected === null ? 0 : utf8Length(check.expected)))
  let start = 0
  while (start < checks.length) {
    let end = start
    let bytes = 0
    while (end < checks.length && bytes + (sizes[end] as number) <= groupBytes) {
      bytes += sizes[end] as number
      end += 1
    }
    // A file expected to exceed the group budget is a group of its own.
    if (end === start) end = start + 1
    const group = checks.slice(start, end)
    start = end
    let batched: readonly (string | null)[] | undefined
    if (group.length > 1 && view.readFiles !== undefined) {
      try {
        const result: unknown = await view.readFiles.call(
          view,
          group.map((check) => check.path),
          { maxBytes: bytes },
        )
        if (isReadResult(result, group.length)) batched = result
      } catch {
        batched = undefined
      }
    }
    for (const [index, check] of group.entries()) {
      yield [
        check,
        batched === undefined ? await view.readFile(check.path) : (batched[index] as string | null),
      ]
    }
  }
}

function isReadResult(result: unknown, length: number): result is readonly (string | null)[] {
  if (!Array.isArray(result) || result.length !== length) return false
  for (let index = 0; index < length; index += 1) {
    const entry: unknown = result[index]
    if (entry !== null && typeof entry !== "string") return false
  }
  return true
}

/** UTF-8 length of `text` as `TextEncoder` encodes it (a lone surrogate takes 3 bytes). */
export function utf8Length(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    if (unit < 0x80) bytes += 1
    else if (unit < 0x800) bytes += 2
    else if (
      unit >= 0xd800 &&
      unit <= 0xdbff &&
      index + 1 < text.length &&
      (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4
      index += 1
    } else bytes += 3
  }
  return bytes
}
