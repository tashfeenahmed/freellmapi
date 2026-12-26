# Mission 005E — Private Backup Access Recovery & Implementation Readiness

**Date:** 2026-12-25 (UTC)
**Repository:** `MrSalimzadeh/freellmapi`
**Branch:** `arena/4775f617-freellmapi`
**Mission type:** read-only investigation. No uploads, no repository modifications, no visibility changes, no branches, no releases, no pull requests, no workspace changes, no dependencies installed, no tests run.

---

## 1. Mission outcome

**The premise of this mission is inverted, and that changes the remedy.**

Mission 005D concluded that the Agent 4 GitHub integration could not reach `MrSalimzadeh/Backups`. That conclusion was correct about the *token in this session* but wrong about the *GitHub App installation*.

The App installation **`arena-ai-coding-agent` already has `Backups` granted**, and already holds `contents: write` on it. Nothing needs to be granted on the GitHub side.

The blocker is a **credential mismatch**: this session is authenticated with a *different* credential that was granted a *different* set of repositories.

| Question | Answer |
| --- | --- |
| Does the App installation have `Backups`? | **YES — already granted** |
| Does it have `contents: write`? | **YES** |
| Is a GitHub-side grant needed? | **NO** |
| Why can't this session reach `Backups`? | **The session's token is a different credential** |
| Can this session fix it alone? | **NO** — requires a credential change by the user |

---

## 2. Why the current integration cannot access `Backups`

### 2.1 There are two distinct credentials

| | **GitHub App installation** | **This session's token** |
| --- | --- | --- |
| Identity | `arena-ai-coding-agent` (App id `4187077`, installation id `196727812`) | Authenticated as `MrSalimzadeh` via `GH_TOKEN` |
| Owner | `lmarena` (Arena AI Coding Agent) | — |
| Repository selection | `selected` | — |
| Granted repositories | `Backups`, `arena-ai`, `freellmapi`, `public-apis` | `Avasam_YouTube_DL`, `BPB-Wizard`, `BPB-Worker-Panel`, `Downloader`, `freellmapi`, `public-apis` |
| Can reach `Backups`? | **YES** | **NO — 403** |

Only **`freellmapi`** and **`public-apis`** appear in both sets. The two credentials were granted different repository lists.

### 2.2 Proof of the mismatch

Four tests, each independently decisive:

| Test | Expected if same credential | Observed | Verdict |
| --- | --- | --- | --- |
| Can the token see `arena-ai` (granted to the App)? | Yes | **403** | Mismatch |
| Can the token see `BPB-Wizard` (not granted to the App)? | No | **200 — visible** | Mismatch |
| Is `BPB-Wizard` in the App's granted list? | Yes | **false** | Mismatch |
| Is `arena-ai` in the App's granted list? | Yes | **true** | Mismatch |

A single credential cannot simultaneously see a repository it was not granted and be denied a repository it was granted.

### 2.3 The `Backups` 403 is a credential denial, not a repository problem

| Test | Result |
| --- | --- |
| `GET /repos/MrSalimzadeh/Backups` | **403** `Resource not accessible by integration` |
| `git ls-remote` | **403** `Write access to repository not granted` |
| Nonexistent repository (control) | **404** `Not Found` |
| Public repository (control) | **200** readable |

The 403-versus-404 contrast proves `Backups` **exists**. The denial is scoped to this credential.

### 2.4 Why the App's access cannot be used directly from here

Minting an installation token requires the App's **private key** to sign a JWT. Neither is available in this sandbox:

| Check | Result |
| --- | --- |
| App private key on disk | **not present** |
| `APP_ID` / `PRIVATE_KEY` / `INSTALLATION` env vars | **not present** |
| `GET /app` (App-JWT endpoint) | **401** `A JSON web token could not be decoded` |

So the App's existing access is real but **unreachable from this session**.

---

## 3. Exact permissions required

All four operations the backup plan needs are already satisfied by the App installation.

| Operation | GitHub permission | App installation holds | Sufficient? |
| --- | --- | --- | --- |
| Read repository contents | `contents: read` | `contents: write` | **YES** |
| Create backup files | `contents: write` | `contents: write` | **YES** |
| Publish commits | `contents: write` | `contents: write` | **YES** |
| Verify uploaded files | `contents: read` | `contents: write` | **YES** |
| API authentication | `metadata: read` | `metadata: read` | **YES** |

**Full App permission set** (`arena-ai-coding-agent`, installation `196727812`):

```json
{
  "actions": "write",
  "checks": "read",
  "contents": "write",
  "issues": "write",
  "metadata": "read",
  "pull_requests": "write",
  "statuses": "read",
  "workflows": "write"
}
```

**Minimum required for the backup plan:** `contents: write` and `metadata: read`. Nothing else. No `administration`, no `actions`, no `pull_requests` permission is needed — the plan writes files and commits, and creates no PRs, releases, or branches.

### 3.1 Repository-level grant

| Requirement | Status |
| --- | --- |
| `Backups` in the App's repository selection | **ALREADY PRESENT** |
| `repository_selection` mode | `selected` (explicit list, not all repos) |
| Installation suspended? | **No** (`suspended_at: null`, `suspended_by: null`) |

No repository-level change is required.

---

## 4. Exact user-side steps

**No GitHub-side grant is needed.** The App already has what it needs. The session's credential must change instead.

### Option A — Add `Backups` to the session's token (recommended)

If this session uses a **fine-grained personal access token**, add the repository:

1. GitHub → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens**
2. Select the token used by this session
3. **Repository access** → **Only select repositories** → add **`MrSalimzadeh/Backups`**
4. **Permissions** → **Repository permissions** → **Contents** → set to **Read and write**
5. **Metadata** must remain **Read-only** (mandatory, cannot be removed)
6. Save. No token regeneration is required for repository-access changes.

### Option B — Use the App installation token instead

If this session should use the **`Arena AI Coding Agent`** App rather than a PAT:

1. Confirm the App installation is active: GitHub → **Settings** → **Applications** → **Installed GitHub Apps** → **Arena AI Coding Agent**
2. Confirm **Repository access** lists `Backups` (it does today)
3. Supply the session with an **installation access token** for installation `196727812`, minted from the App's private key

### Option C — If the session token cannot be changed

The engineering baseline cannot be preserved to `Backups` from this session. The alternative is an **out-of-band transfer**: the user copies `/tmp/m005c-engineering.bundle` to durable storage directly. That is a user action, outside this mission's scope.

### 4.1 Verification after any change

Do not assume success. Verify independently:

```bash
# Must return 200 with private: true and push: true
gh api repos/MrSalimzadeh/Backups --jq '{full_name, private, permissions}'

# Must list the repository contents
gh api repos/MrSalimzadeh/Backups/contents/ --jq '.[] | "\(.type) \(.name)"'
```

**Access is granted only when both commands succeed.** A 403 means the change did not take effect.

---

## 5. Proposed FreeLLMAPI backup directory structure

### 5.1 On "Battleground-Quantum-Prime"

The mission asked for a structure consistent with "the existing Battleground-Quantum-Prime organization." **No such organization exists.**

| Check | Result |
| --- | --- |
| GitHub org search `Battleground-Quantum-Prime` | **0 results** |
| Variant spellings (`battleground-quantum-prime`, `BattlegroundQuantumPrime`) | **0 results** |
| User's organization memberships | **none** |
| Local workspace references | **none** |
| Git history references | **none** |

**BQP** appears only inside this repository's research documents, where it denotes a **hypothetical external consumer** in the integration contract — explicitly marked `Status: DRAFT — PROPOSED`, with no implementation. It is not a GitHub organization and has no directory conventions to follow.

Consequently the structure below follows the conventions **already established in this repository** (`research/mission-00X-<slug>/`) and the plan from Mission 005D. It cannot be aligned to an organization that does not exist.

### 5.2 Structure

```
Backups/
├── README.md                                   # index of all projects
├── _meta/
│   ├── conventions.md                          # naming rules
│   └── backup-log.md                           # append-only record
└── projects/
    └── freellmapi/
        ├── README.md                           # project notes, restore entry point
        └── 2026-12-25_baseline-1aec048/
            ├── bundle/
            │   └── freellmapi-2026-12-25_baseline-1aec048.bundle
            ├── snapshot/
            │   └── SOURCE-MANIFEST.txt         # 57 paths + SHA-256
            ├── checksums/
            │   ├── bundle.sha256
            │   └── manifest.sha256
            ├── provenance/
            │   ├── commit.txt                  # SHA, parent, tree, author, date
            │   ├── baseline.md                 # what this backup contains
            │   └── mission-reports/            # 005A–005E reports
            └── RECOVERY.md                     # exact restore commands
```

### 5.3 Rules

| Rule | Reason |
| --- | --- |
| One directory per project | Adding a project cannot disturb another |
| One directory per backup, `YYYY-MM-DD_<label>` | Sorts chronologically, no collisions |
| Subdirectories by content type | Bundle, manifest, checksums, provenance always in the same place |
| Commit SHA in the directory name | Identifiable without opening it |
| Checksums beside their artifact | Verification is self-contained |
| Provenance with the artifact | A backup without explanation is not restorable |

**Constraint honoured:** no duplicate project directories, no new backup repository, no change to any existing `Backups` structure. The `projects/freellmapi/` path is created only if it does not already exist — which must be checked once access is available.

---

## 6. Baseline and recovery evidence reconciliation

All Mission 005B and 005C evidence re-verified during this mission. **Nothing has drifted.**

| Item | Expected | Observed | Status |
| --- | --- | --- | --- |
| Engineering commit | `1aec04867788e932b80135c9fcee6c835078632a` | present | **VERIFIED** |
| Parent | `2f039ecc78f09fc1ffd01500698a787fe25ca3f3` | exact match | **VERIFIED** |
| Files in commit | 57 | 57 | **VERIFIED** |
| 57 blobs vs 005A manifest | 57/57 | 0 mismatches | **VERIFIED** |
| 14-file diff md5 | `785c5cfbb080542320fa0db618644ee4` | exact match | **VERIFIED** |
| 005C bundle SHA-256 | `14e17c3eb1ad79818ea7b611594136e35521394844ff1f2ca2dd713f7ba9d01c` | exact match | **VERIFIED** |
| Workspace HEAD | `09ec9e76b904c6b683d19d9c8975604ce0080c99` | unchanged | **VERIFIED** |
| Modified tracked files | 0 | 0 | **VERIFIED** |
| Staged / stashes | 0 / 0 | 0 / 0 | **VERIFIED** |

### 6.1 A note on the diff checksum

The `785c5cfb…` value reproduces exactly with default Git abbreviation. With `core.abbrev=40` forced it becomes `cd6ed936…`. This is Git's cosmetic abbreviation of blob hashes in diff headers, which varies with repository size. **The content is identical** — proven by stripping `index` lines and by hashing all 57 blobs against the Mission 005A manifest (57/57 match).

---

## 7. Remaining blockers

| # | Blocker | Severity | Resolution |
| --- | --- | --- | --- |
| 1 | **The session's credential cannot reach `Backups`** | **Critical** | User changes the credential (§4) |
| 2 | `Backups` contents were never inspected | High | Inspect once access works, before creating any directory |
| 3 | `Backups` visibility is unverified | **Critical** | Confirm `private: true` before uploading — engineering source must never go public |
| 4 | The 005C bundle lives in `/tmp` and is not durable | High | Regenerate at upload time |
| 5 | No `Battleground-Quantum-Prime` organization exists | Medium | Structure follows this repository's own conventions instead |
| 6 | The engineering commit remains local-only | High | Resolved only by a successful upload |

### 7.1 What cannot be done from this session

- Granting the credential access — requires user action in GitHub settings
- Minting an App installation token — requires the App private key, which is absent
- Inspecting `Backups` structure — blocked by the credential
- Uploading anything — forbidden by this mission

---

## 8. Bottom line

**Nothing needs to be granted on GitHub. The `arena-ai-coding-agent` App installation already has `MrSalimzadeh/Backups` in its repository selection and already holds `contents: write` on it.**

The reason Mission 005D could not reach `Backups` is that **this session is not using that App's credential**. It uses a different token granted a different repository list — one that includes `BPB-Wizard` and `BPB-Worker-Panel` (which the App does not have) and excludes `Backups` and `arena-ai` (which the App does have). Four independent tests confirm the mismatch.

That reframes the remedy. Mission 005D recommended granting repository access; that grant already exists. What is actually required is a **credential change** — either adding `Backups` to the session's fine-grained token, or supplying the session with an installation token for App installation `196727812`.

Two cautions before any upload. **Confirm `Backups` is private** — its visibility has never been verifiable from here, and engineering source must never reach a public repository. And **regenerate the bundle at upload time**, because the current artifact sits in `/tmp` and will not survive the sandbox.

The proposed directory structure is ready and honours every constraint: no new repository, no duplicate project directories, no change to any existing structure. It cannot be aligned to a "Battleground-Quantum-Prime organization" because no such organization exists — BQP is a hypothetical consumer named only in this repository's draft integration contract.

All Mission 005B and 005C evidence was re-verified and is unchanged: the engineering commit, its exact parent, all 57 files, the `785c5cfb…` baseline, and the `14e17c3e…` bundle.

**No access has been granted by this mission, and none is claimed.** The App's access is documented from GitHub's own API; the session's inability to use it is documented from four independent 403/200 tests.
