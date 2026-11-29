# GitHub `--atomic` capability for custom-ref and lifecycle groups (Phase 4 follow-up)

Research evidence only. No production code, configuration or admission rule
is changed here: GitHub stays refused by #31/#39 (`requirement: "provider"`).
This page records what a live probe observed. It is input for a coordinator
decision on whether, and for which namespace and conditions, GitHub could be
certified.

Base: `6f33cf230b40b7f56841c4382bd8097adcf1a4bf`. Apple Git 2.54.0, Node
22.12.0, HTTPS transport.

## Reproduce

```sh
# live (only the private teabone113/gitdb_store; fresh namespace per run id)
GITDB_BASELINE_OWNER=teabone113 GITDB_BASELINE_REPO=gitdb_store \
  node scripts/multi-ref/probe-github-atomic.mjs --run-id <UTC stamp>-atomic --reps 3 --out evidence/multi-ref
# hermetic supplement (stock git-receive-pack, temporary bare repository)
node scripts/multi-ref/probe-github-atomic.mjs --target local --ref-format reftable --run-id <id> --reps 3
node scripts/multi-ref/probe-github-atomic.mjs --target local --ref-format files    --run-id <id> --reps 3
# optional: --only <scenario,...>
```

The live evidence was written before the `--compact` serialization was
added and was then rewritten with
`node scripts/multi-ref/probe-github-atomic.mjs --compact <file>`. That
step uses no network, writes refs relative to `<ns>/`, and reduces setup
pushes to their outcome. The probe logic is unchanged apart from lint-only
edits. The hermetic files were written by the final script. No build is
needed (the script imports only `scripts/baseline/remote.mjs`,
`stats.mjs` and `scripts/compare/native-env.mjs`).

| Run | Target | Evidence |
| --- | --- | --- |
| `20261129T2026Z-atomic` | GitHub `teabone113/gitdb_store` (private), 20:26–20:37Z | [`20261129T2026Z-atomic-github.json`](../../evidence/multi-ref/20261129T2026Z-atomic-github.json) |
| `20261129T2045Z-atomic` | **hermetic** stock receive-pack, reftable | [`20261129T2045Z-atomic-local-reftable.json`](../../evidence/multi-ref/20261129T2045Z-atomic-local-reftable.json) |
| `20261129T2045Z-atomic` | **hermetic** stock receive-pack, files backend | [`20261129T2045Z-atomic-local-files.json`](../../evidence/multi-ref/20261129T2045Z-atomic-local-files.json) |

## Method and guards

The probe builds on [`scripts/full-ref/probe-github-refs.mjs`](../../scripts/full-ref/probe-github-refs.mjs).

- **Target identity.** The probe uses only `teabone113/gitdb_store`. REST
  shows `full_name` exact and `private: true` before and after the run
  (both true). The credential comes from `gh auth token` through a
  credential helper that reads it from the Git process environment. It
  never appears in an argument, URL, report or evidence file. Remote
  stderr passes through a redactor, and the evidence goes through
  `assertNoSecrets` before it is written.
- **Fresh namespace.** All refs are under `refs/gitdb-atomic-probe/<run>/`.
  Before the first push, `ls-remote <ns>/*` showed 0 refs and REST
  `matching-refs` showed 0. Each scenario repetition uses its own
  subnamespace `<ns>/<scenario>-r<n>/`.
- **Exact leases and an ownership guard.** Creates use create-only leases
  (`--force-with-lease=<ref>:`). Updates and deletes use the exact SHA. A
  guard refuses any ref outside the namespace, and any update or delete of
  a ref this run did not create. `main`, preexisting refs, `refs/pull/*`,
  other hidden refs, protection, rules, permissions and visibility are
  never written.
- **Fence and gate.** A `pre-push` hook in the scratch repository's
  `core.hooksPath` records the exact `<new> <ref> <old>` commands Git is
  about to send. It refuses unless they equal the expected set, the same
  check as GitDB's lifecycle push fence. The hook's state determines who
  decided the outcome:

  | Hook state | Decided by |
  | --- | --- |
  | Hook did not run, nonzero exit | client preflight, nothing sent |
  | Fence refused | client, nothing sent |
  | Hook passed | the server, a true server outcome |

  To inject races deterministically, the hook also *holds* a push after the
  client lease check. While it is held, an external non-atomic writer, or a
  second held atomic group, acts. Then both pushes are released. All 42
  holds were reached on GitHub.
- **Classification.** The exact `ls-remote` read-back after each push is
  compared with every complete outcome: "nothing applied" (the state after
  setup and after any external write) and "group *k* applied whole".
  Anything else is **PARTIAL**. Out-of-group refs (D/F anchors) must be
  unchanged. A group that "applied" while one of its leases did not hold is
  a **lease violation**. Per-ref porcelain flags are compared with whether
  the group really applied (an **ACK mismatch**). REST `git/ref` was read
  for every ref after every scenario and agreed with `ls-remote` in all
  cases (0 mismatches).
- **Cleanup.** The probe deletes refs this run created, using exact-lease
  deletes (non-atomic, fenced). It deletes a ref only if it is still at a
  commit the run made.

## Results on GitHub (run `20261129T2026Z-atomic`, 3 reps each)

The probe ran 76 scenarios. Three were stopped by the fence. Among the 73
scenarios that reached the server, nine sent two competing pushes. GitHub
accepted 24 of the 76 fenced pushes and refused 52. It accepted all six
unfenced controls that demonstrated a skipped lease.

| Scenario (class) | Outcome ×reps | Server message on the refused ref | Per-ref ACK of the other refs |
| --- | --- | --- | --- |
| create pair; update pair (baseline) | applied whole ×3 / ×3 | n/a | correct |
| delete a + advance b; move (delete src, create dst at same commit); write+move (delete src, create dst at child, advance index) (lifecycle) | applied whole ×3 each | n/a | correct (`-`, `*`, ` `) |
| held group, external writer **advances** b / **deletes** b (`a` advance + private create `p` in the group) | **nothing applied** ×3 / ×3 | `cannot lock ref …: is at X but expected Y` / `unable to resolve reference` | **misleading**: `a`, `p` reported ` ` / `*`, exit 1 |
| held move, external **creates dst** at another commit / at **exactly the moved commit** | nothing applied ×3 / ×3 | `reference already exists` | misleading (`-` src, ` ` index) |
| held move, external **deletes src** / **advances src** | nothing applied ×3 / ×3 | `unable to resolve reference` / `is at … but expected …` | misleading (`*` dst, ` ` index) |
| held write+move, external advances index | nothing applied ×3 | `is at … but expected …` | misleading |
| two held atomic groups `{a, b, private p1\|p2}` released together | exactly one group whole ×3 (loser's private ref never created) | `cannot lock ref a: is at <winner>` | misleading for the loser (`b`, `p` reported) |
| two held moves of one src to different dsts (delete race) | exactly one whole ×3 (1/2/1 winner split) | `unable to resolve reference` | misleading (`*` loser dst) |
| two held moves of different srcs into one dst (create race) | exactly one whole ×3 | `reference already exists` | misleading (`-` loser src) |
| D/F: create `X/y` while out-of-group `X` exists; create `P` while `P/q` exists | nothing applied ×3 / ×3 | `directory file conflict` or `cannot lock ref …: '…' exists; cannot create '…'` | misleading (` ` a) |
| D/F inside one group: create `Z` and `Z/w` (+ advance a) | nothing applied ×3 | **`Internal Server Error`** on every ref (HTTP-level failure, request ID in evidence) | all refs `!` |
| D/F race: external creates `Q` while held group creates `Q/r` | nothing applied ×3 | `'…/Q' exists; cannot create '…/Q/r'` | misleading |
| move into `D` while out-of-group `D/child` exists (+ index) | nothing applied ×3 | `… exists; cannot create …` | misleading |
| one group deletes `X` and creates `X/y` (move to child path) | nothing applied ×3 (refused, even though the final state is consistent) | `… exists; cannot create …` | misleading |
| create a ref with a 300-byte component (valid per `check-ref-format`) | nothing applied ×3 | `GH005: refs longer than 255 bytes are not allowed` → `pre-receive hook declined` on **every** ref | all `!` |
| advance a to a commit with a 101 MiB file + advance b | nothing applied ×1 | `GH001: Large files detected` → `pre-receive hook declined` on every ref | all `!` |
| **unfenced** move while dst already exists at the moved commit (client preflight) | src deleted, dst untouched: **lease violation** ×3 (dst's create-only lease never checked) | n/a, client marks dst `=` `[up to date]` and drops it | exit 0 |
| **unfenced** `{delete src, other with a STALE lease}` while other is already at the new value | src deleted, **stale lease ignored** ×3 | n/a, client drops `=` other | exit 0 |
| the same move with the fence | nothing sent ×3 (fence, client side) | n/a | n/a |

**Cleanup.** 137 refs were deleted in 3 pushes. Every push exited 0, and
every ref was reported `-` `[deleted]`. Afterwards:

- `ls-remote <ns>/*` returned 0 refs.
- REST `matching-refs` returned `[]`.
- Sample REST `git/ref` lookups returned 404.
- Sample fresh fetches failed with `couldn't find remote ref`.
- No ref was skipped.

### Protection and ruleset APIs (read-only GET)

| Endpoint | Status | Result |
| --- | --- | --- |
| `GET /repos/{o}/{r}` | 200 | `private`, `visibility: private`, admin/push permission |
| `GET /branches/main` | 200 | `protected: false` |
| `GET /branches?protected=true` | 200 | `[]` |
| `GET /branches/main/protection` | **403** | "Upgrade to GitHub Pro or make this repository public to enable this feature." |
| `GET /rules/branches/main` | **403** | same |
| `GET /rulesets` | **403** | same (matches the earlier refusal) |

On this private Free repository, branch protection and rulesets cannot
exist, be read or be created. Their effect on an atomic push therefore
cannot be observed here. A public repository, or a Pro/Team plan, would be
required. Neither was created or changed.

## Hermetic supplement (stock `git-receive-pack`, NOT GitHub)

The same scenarios ran against a temporary local bare repository. This
supplement says nothing about GitHub's implementation. It only shows the
contrast and controls that GitHub lacks on this plan.

- **Reftable** (the backend #31 certifies): all scenarios behaved as all or
  nothing. Every refused group reports `atomic transaction failed` on every
  ref, so there was no ACK mismatch. The **ruleset/protection analog**, an
  `update` hook refusing one ref of `{advance a, create denied}`, refused
  the whole push (`hook declined` / `atomic push failure`). The two
  unfenced client skips reproduce exactly as on GitHub, and the fence stops
  them.
- **Files backend**: a **partial publication** happened in 3 of 3 runs
  (D/F inside one group). `a` advanced while every ref was reported
  `atomic transaction failed`. In an earlier uncommitted dry run, a move
  into `D` beside an existing `D/child` was also accepted once, which left
  both refs and broke later locking of `D/child`. The committed run did not
  repeat that. This is consistent with #31 refusing the files backend
  (`refStorage`), and it is a further reason to keep that refusal. Stock
  Git also has no 255-byte limit: the long ref was created on reftable and
  refused on files.

Neither stock result is evidence about GitHub. In particular, the hermetic
`update` hook result does **not** show how GitHub's protected-branch or
ruleset refusals behave inside an atomic push.

## Conclusions

1. **No supported writable custom-ref configuration partially published.**
   This covers fenced, exact-lease groups of custom refs under a dedicated
   non-branch prefix (`refs/gitdb-atomic-probe/…`), including delete, move
   and write+move. Across 67 fenced scenarios that reached the server,
   including nine cases with two competing pushes, every outcome was
   "nothing applied" or "one group applied whole". This held under:

   - injected external advance, delete and create of a participant;
   - competing atomic groups, including delete and create destination races;
   - D/F collisions (existing, in-group, racing);
   - GitHub policy refusals (GH005, GH001).

   A loser's uncontended private ref never landed. This is an observation
   with 3 repetitions per scenario. It is not a proof.
2. **These namespaces and conditions must be excluded or refused before
   sending:**

   | Excluded | Reason |
   | --- | --- |
   | Hidden/provider refs (`refs/pull/*` observed) | #27 probe 11, 3 runs, not repeated here: refused ref dropped while the rest of the atomic push applied. **The only observed GitHub partial publication.** GitHub's full hidden-ref set is not enumerable, so certification needs an *allowlisted* custom prefix (a dedicated `refs/<gitdb-prefix>/…`), not a denylist |
   | `refs/heads/*` and `refs/tags/*` | Branch protection and rulesets target these. Their in-atomic behavior is **untestable on this plan** (403), so any certification must exclude them |
   | Refs longer than 255 bytes | GitHub-specific limit (GH005). Whole-push refusal here, but it should be a client-side `ConfigError` |
   | D/F conflicts within a group or against advertised refs | The server refused every case whole, but in-group D/F returns `Internal Server Error`, an uncertain outcome class. Refuse client-side from the same advertisement |
   | Any push where Git would drop a participant (`=` up to date, already absent) | Client preflight reproduced on GitHub: a lease is silently skipped. **The push fence is mandatory**; without it a stale lease is ignored |

3. **Per-ref ACKs from GitHub are wrong in every failed atomic push.** In
   all 45 server-refused scenario runs where only one ref was the cause,
   GitHub reported the *other* refs as updated, created or deleted, and
   exited 1. None of them had landed. Stock Git instead reports `atomic
   transaction failed` for each. This extends #27 probe 12 from 1 to every
   refusal class.

   **What verifies a clean result:**

   - **Success.** All of the following must hold:
     - exit 0;
     - the fence matched the sent set exactly;
     - every participant flag is one of `*`, ` ` or `-` (never `=`, `!` or
       missing);
     - an exact read-back of **every** participant (authenticated
       `ls-remote` of the exact names) equals the expected new values
       (absent for deletes).
   - **Deletion.** `-` `[deleted]` with exit 0, then an exact
     `ls-remote` shows the ref absent (REST 404 and a failing fresh fetch
     agreed here).
   - **Failure.** A proven client-side refusal before sending can report a
     conflict. A server-side failure with misleading, mixed, or incomplete
     flags needs #32 recovery. Reading the original tips shows their current
     state and cannot rule out an earlier write or an in-flight push by itself.

## Known unresolved gates

- **Branch protection and rulesets inside an atomic push.** Not observable
  on a private Free repository (403). Testing needs a disposable public or
  Pro repository with a rule on a synthetic branch. The probe did not create
  one, as instructed. Until then, branches and tags stay excluded.
- **Push rulesets** (file path, size and extension rules; Team/Enterprise)
  apply repository-wide, including custom refs. GH001 and GH005 suggest
  pre-receive refusals are whole-push, but push rulesets themselves were
  not tested.
- **Hidden-ref set.** Only `refs/pull/*` is known. Other GitHub-managed
  prefixes were deliberately not written. An allowlisted prefix is the
  feasible mitigation, but its safety relies on that prefix never becoming
  hidden.
- **Lost acknowledgement or transport failure after the server commits**
  (not injected live), and GitHub-side failures such as the observed
  `Internal Server Error`: nothing landed here, but this class must stay
  "uncertain" and be resolved by read-back.
- **Sample size and scope.** 3 repetitions per race, 2 and 3 participants,
  a single repository, one time window, HTTPS only (SSH not run), no
  multi-hundred-ref groups.
- **REST consistency.** REST agreed with `ls-remote` in every case, but
  GitDB must still read back through the Git transport. REST is a
  cross-check only.
