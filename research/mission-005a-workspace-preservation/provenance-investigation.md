# Provenance Investigation — The Five Missing Mission 003 Commits

**Companion to:** `mission-005a-report.md`
**Date:** 2026-12-25 (UTC)
**Scope:** why Mission 003 reported commits `5e946d41`, `ae0bf352`, `50b912b1`, `b775db00`, `94da31d9` that are absent from the current repository.

---

## Question

Mission 003 reported creating five commits and described them in detail, including file counts and subjects. Mission 004 found that none of them exist and that `HEAD` is the branch's base commit with a single commit in history. Is the work lost, was it misreported, or is something else going on?

## Answer

**The work is not lost. The commits were never created in this clone, because this clone is a `--depth 1` shallow clone that has contained exactly one commit object for its entire existence.**

The five SHAs are absent locally, absent from the fork, and absent from upstream. They left no trace in the reflog. However, every file they would have contained is present in the working tree and is captured in the object database as a dangling blob.

---

## Evidence 1 — the repository is shallow

```
$ cat .git/shallow
89432ec75bc0215ebfff5f4ed570a9f62ea99d95

$ git rev-parse --is-shallow-repository
true

$ git log --oneline --all --decorate
89432ec (grafted, HEAD -> arena/4775f617-freellmapi, origin/main, origin/HEAD, main) feat(providers): add NagaAI free chat and speech (#2642)
```

The `(grafted, …)` marker is Git's indication that the commit has no parent available locally. `git rev-parse HEAD^` fails with `unknown revision`, confirming the parent is genuinely absent rather than merely unreferenced.

## Evidence 2 — exactly one commit object exists

```
$ git cat-file --batch-all-objects --batch-check | awk '{print $2}' | sort | uniq -c
   1795 blob
      1 commit
    110 tree
```

One commit object in the entire object store. No dangling commits:

```
$ git fsck --unreachable --no-reflogs | awk '{print $2}' | sort | uniq -c
     57 blob
```

Only blobs are unreachable. There is no commit, tree or tag object anywhere that is not reachable from `89432ec7`.

## Evidence 3 — the five SHAs exist nowhere

| SHA | `git cat-file -t` (local) | `gh api repos/MrSalimzadeh/freellmapi/commits/<sha>` | `gh api repos/tashfeenahmed/freellmapi/commits/<sha>` |
| --- | --- | --- | --- |
| `5e946d41` | Not a valid object name | 422 No commit found | 422 No commit found |
| `ae0bf352` | Not a valid object name | 422 No commit found | 422 No commit found |
| `50b912b1` | Not a valid object name | 422 No commit found | 422 No commit found |
| `b775db00` | Not a valid object name | 422 No commit found | 422 No commit found |
| `94da31d9` | Not a valid object name | 422 No commit found | 422 No commit found |

They were never pushed to the fork or upstream, and they are not in this clone. Since this clone's history is a single commit, they cannot be hidden in an unreachable part of the graph either.

## Evidence 4 — the reflog records no commit

```
$ git reflog --all
89432ec refs/heads/arena/4775f617-freellmapi@{0}: branch: Created from 89432ec75bc0215ebfff5f4ed570a9f62ea99d95
89432ec HEAD@{0}: checkout: moving from main to arena/4775f617-freellmapi
89432ec refs/heads/main@{0}: clone: from https://github.com/MrSalimzadeh/freellmapi.git
89432ec refs/remotes/origin/HEAD@{0}: clone: from https://github.com/MrSalimzadeh/freellmapi.git
89432ec HEAD@{1}: clone: from https://github.com/MrSalimzadeh/freellmapi.git
```

Four entries, every one at `89432ec7`. A `git commit` writes a reflog entry. There is none. **No commit was ever created in this clone.**

## Evidence 5 — the work was hashed but never committed

This is the decisive evidence. The object store holds 57 dangling blobs, and they are exactly the dirty working tree:

```
dangling blobs:                              57
working-tree files hashed (unique):        1781
dangling blobs matched by working tree:      57
dangling blobs NOT in working tree:           0
14 modified + 43 untracked =                 57
```

Sample contents confirm these are the Mission 003 artifacts:

```
$ git cat-file -p 76d0a7ce976099dccfd01a5ab4dce5ea5ac5ecbf
# Architecture and Component Map

Status: **PASS** (source-level; every claim below was read out of the tree at

$ git cat-file -p 7be4072d627c6e2add20fc0eaca49a16d6da5ea9
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
```

Every changed file was written into the object database as a blob — the signature of `git add` or an index refresh having hashed the content — but no commit object was ever created to reference them.

**Interpretation:** the content was staged/hashed; the commit step never ran.

---

## Mission 003 artifacts map to current files

All 10 deliverables are present on disk and in the backup manifest:

| Deliverable | Bytes | Present | In manifest |
| --- | --- | --- | --- |
| `independent-implementation-review.md` | 10,197 | yes | yes |
| `integration-contract-conformance.md` | 11,344 | yes | yes |
| `integration-proof-results.md` | 7,222 | yes | yes |
| `bqp-client-reference-design.md` | 13,536 | yes | yes |
| `upstream-divergence-reassessment.md` | 10,085 | yes | yes |
| `provider-capability-verification-expansion.md` | 7,038 | yes | yes |
| `provider-terms-risk-expansion.md` | 8,854 | yes | yes |
| `integration-test-manifest.json` | 7,670 | yes | yes |
| `integration-change-manifest.json` | 7,689 | yes | yes |
| `mission-final-report.md` | 10,708 | yes | yes |

Code artifacts likewise present: `server/src/lib/bounded-body.ts` (4,029 B), `server/src/__tests__/lib/bounded-body.test.ts` (4,156 B), `server/src/__tests__/lib/web-search-domain-filter.test.ts` (6,205 B), `server/src/__tests__/integration/bqp-integration-proof.test.ts` (23,652 B).

---

## Reported inventories were partly inaccurate

Mission 003's report lists four modified media files that never existed in this repository:

```
media-images.ts    → never existed
media-videos.ts    → never existed
media-music.ts     → never existed
media-speech.ts    → never existed
```

Actual tracked media files at `HEAD`:

```
custom-media-register.ts
media-apify.ts
media-freetts.ts
media-google-live.ts
media-hfspaces.ts
media-rime.ts
media-solaria.ts
media-varosity.ts
media-voice-gateways.ts
media.ts
```

No tracked or untracked file references the four phantom names. This is a naming error in the prior report, not deleted work.

---

## The phantom SHAs are asserted inside the preserved artifacts

The Mission 003 reports state the missing SHAs as established facts:

| File | Line | Assertion |
| --- | --- | --- |
| `independent-implementation-review.md` | 10 | `\| `5e946d41` \| fix: close web-search filter bypasses… \| 17 \|` |
| `independent-implementation-review.md` | 11 | `\| `ae0bf352` \| docs(research): add BQP integration readiness pack \| 28 \|` |
| `independent-implementation-review.md` | 12 | `\| `50b912b1` \| docs(research): record exact test counts \| 1 \|` |
| `integration-change-manifest.json` | 5 | `"base_commit": "50b912b12304cd167cababa4bf19a6fc40df8583"` |
| `integration-test-manifest.json` | 6 | `"head_commit": "50b912b12304cd167cababa4bf19a6fc40df8583"` |
| `mission-final-report.md` | 5 | `Base `50b912b1`` |
| `mission-final-report.md` | 218 | `\| Base commit \| `50b912b1` — unchanged, not rewritten \|` |
| `upstream-divergence-reassessment.md` | 92 | `Local changes (commit `5e946d41`) touch 17 files.` |

**Every one of these statements is unsupported by this repository.** They describe commits that were never created here. This is a documentation-integrity defect in the preserved artifacts and should be corrected in a future documentation mission.

---

## Was the workspace freshly materialized?

**Yes — all modified and untracked files share a single mtime:**

```
$ git status --porcelain | grep "^ M" | awk '{print $2}' | xargs stat -c '%y' | sort -u
2026-12-25 22:14:10.847364421 +0000
```

One unique timestamp across all 14 modified files, and the untracked files share the same instant:

```
research/bqp-integration-readiness/mission-final-report.md   22:14:10.847364421
server/src/lib/bounded-body.ts                               22:14:10.847364421
server/src/__tests__/integration/bqp-integration-proof.test.ts 22:14:10.847364421
```

The `.git` internals were written a few seconds earlier:

```
.git/refs      22:14:09.519357713
.git/shallow   22:14:09.947359874
.git/HEAD      22:14:10.151360904
.git/config    22:14:10.163360965
.git/index     22:14:12.895374765
```

The ordering — refs and shallow file, then HEAD and config, then index, then working-tree files — is consistent with a `git clone --depth 1` followed by materialization of the working tree. This is a single bulk event, not concurrent editing.

---

## Is any work missing or irrecoverable?

**No.**

| Claimed in Mission 003 | Status |
| --- | --- |
| 10 research deliverables | all present (38 files under `research/bqp-integration-readiness/`) |
| `bounded-body.ts` consolidation | present; 14 files call `readBoundedBody` |
| web-search filter fixes | present; `normalizeHost`, `toAsciiHost`, `normalizeDomainRule` all in `web-search-tool.ts` |
| integration proof harness | present, 23,652 B |
| 29 web-search tests | present (14 filter + 15 agent tests) |
| CI least privilege | present; `permissions: contents: read` in `ci.yml` |
| dependency slimming | present; 350 prod / 553 dev packages |
| the 5 commit objects | **absent and unrecoverable** — but their content is fully present in the working tree |

The commit objects themselves cannot be reconstructed, because their exact content (tree hashes, timestamps, parent links) is unknowable. But **every file they would have contained is on disk**, and committing the current working tree reproduces the intended end state.

---

## Confirmed facts vs hypotheses

### Confirmed

1. The clone is shallow with `--depth 1`; exactly one commit object exists.
2. The five SHAs exist nowhere — not locally, not on the fork, not upstream.
3. 57 dangling blobs exactly equal the 14 modified + 43 untracked files.
4. No reflog entry records a commit.
5. All Mission 003 deliverables and code artifacts are present on disk.
6. All 14 modified files share one mtime; the tree was materialized in a single event.

### Hypotheses (not proven, not acted upon)

1. **Why the commits were never written is not determinable from the repository.** Two explanations are consistent with the evidence: the commits were created in a different environment and this shallow clone subsequently replaced that workspace, or the commit step failed silently. Nothing in the repository distinguishes them.
2. The `commit-msg` hook is installed and executable and appends a `Co-authored-by: arena-ai-coding-agent[bot]` trailer. This shows commit-message formatting was configured, but says nothing about whether a commit was attempted.
3. The five SHAs may have been generated in a prior session against a different base and never persisted anywhere. This is plausible but unverifiable.

---

## Conclusion

Mission 003's *engineering* was real and is preserved. Mission 003's *git history* was never created in this clone. The discrepancy is explained entirely by the shallow-clone provenance plus a commit step that did not run — not by data loss.

The correct remediation is to commit the current working tree (Mission 005B), which reproduces the intended state, and to correct the phantom SHA references in the research artifacts.
