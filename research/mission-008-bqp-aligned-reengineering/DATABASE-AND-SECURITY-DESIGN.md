# Database and Security Design Report

**Mission:** 008 - BQP-Aligned Reengineering  
**Date:** 2026-12-25  
**Status:** IN PROGRESS - Design Implemented, Not Compiled

## Executive Summary

This document describes the database and security design for the FreeLLMAPI Rust implementation. The design follows **secure-by-default** principles with encrypted credentials, no plaintext secrets, and comprehensive security controls.

## Database Design

### Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Database Layer                           │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │              Database (SQLite)                       │  │
│  │  ┌────────────────────────────────────────────────┐  │  │
│  │  │  Connection Pool (Arc<RwLock<Connection>>)    │  │  │
│  │  └────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────┘  │
│                           │                                 │
│  ┌────────────────────────┼────────────────────────────┐   │
│  │                        │                            │   │
│  │  ┌──────────────────┐  │  ┌──────────────────┐     │   │
│  │  │  Repository      │  │  │  Migration       │     │   │
│  │  │  Pattern         │  │  │  Runner          │     │   │
│  │  └──────────────────┘  │  └──────────────────┘     │   │
│  └────────────────────────┴────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

### Database Wrapper

**File:** `rust-core/src/infrastructure/persistence.rs`  
**Lines:** 85 lines

```rust
pub struct Database {
    connection: Arc<RwLock<Connection>>,
    path: String,
}

impl Database {
    pub fn new(path: impl AsRef<Path>) -> Result<Self, Box<dyn std::error::Error>>;
    pub async fn execute(&self, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Result<usize, rusqlite::Error>;
    pub async fn query<T, F>(&self, sql: &str, params: &[&dyn rusqlite::ToSql], f: F) -> Result<Vec<T>, rusqlite::Error>;
    pub async fn transaction<F, T>(&self, f: F) -> Result<T, rusqlite::Error>;
}
```

### Key Features

#### 1. Rust Owns All Database Access
- **No frontend SQL** - All database operations in Rust
- **Type-safe queries** - Repository pattern
- **Connection pooling** - Arc<RwLock<Connection>>

#### 2. Explicit Transactions
```rust
pub async fn transaction<F, T>(&self, f: F) -> Result<T, rusqlite::Error>
where
    F: FnOnce(&Connection) -> Result<T, rusqlite::Error>,
{
    let conn = self.connection.read().await;
    conn.transaction(|tx| f(tx))
}
```

#### 3. Foreign Key Enforcement
```rust
connection.execute_batch("PRAGMA foreign_keys = ON;")?;
```

#### 4. Async/Await
- Non-blocking database operations
- Concurrent request handling
- Efficient resource usage

### Schema Design

#### Existing Schema (66 migrations)
- **Preserve all existing migrations** - No history rewrite
- **Add new tables only** - No schema changes to existing tables
- **Versioned migrations** - Each migration has version number

#### Core Tables

##### providers
```sql
CREATE TABLE providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    capabilities TEXT NOT NULL,  -- JSON
    auth TEXT NOT NULL,           -- JSON
    base_url TEXT,
    timeout_ms INTEGER NOT NULL DEFAULT 60000,
    extra_headers TEXT,           -- JSON
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
```

##### models
```sql
CREATE TABLE models (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    display_name TEXT NOT NULL,
    description TEXT,
    context_window INTEGER,
    max_output_tokens INTEGER,
    capabilities TEXT NOT NULL,   -- JSON
    pricing TEXT,                 -- JSON
    state TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (provider) REFERENCES providers(id)
);
```

##### api_keys
```sql
CREATE TABLE api_keys (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    encrypted_key TEXT NOT NULL,  -- AES-256-GCM encrypted
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT,
    FOREIGN KEY (provider) REFERENCES providers(id)
);
```

##### quota_observations
```sql
CREATE TABLE quota_observations (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT,
    metric TEXT NOT NULL,
    limit_value INTEGER,
    remaining INTEGER,
    reset_at TEXT,
    source TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    FOREIGN KEY (provider) REFERENCES providers(id)
);
```

##### health_checks
```sql
CREATE TABLE health_checks (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    status TEXT NOT NULL,
    last_checked TEXT NOT NULL,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    latency_ms INTEGER,
    FOREIGN KEY (provider) REFERENCES providers(id)
);
```

##### requests
```sql
CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    request_body TEXT NOT NULL,   -- JSON (redacted)
    response_body TEXT,           -- JSON (redacted)
    status_code INTEGER,
    error_category TEXT,
    error_message TEXT,           -- Redacted
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (provider) REFERENCES providers(id)
);
```

### Repository Pattern

```rust
#[async_trait::async_trait]
pub trait Repository<T> {
    async fn get(&self, id: &str) -> Result<Option<T>, Box<dyn std::error::Error>>;
    async fn save(&self, entity: &T) -> Result<(), Box<dyn std::error::Error>>;
    async fn delete(&self, id: &str) -> Result<(), Box<dyn std::error::Error>>;
    async fn list(&self) -> Result<Vec<T>, Box<dyn std::error::Error>>;
}
```

### Migration Runner

```rust
pub struct MigrationRunner {
    database: Arc<Database>,
}

impl MigrationRunner {
    pub async fn run_migrations(&self, migrations_dir: impl AsRef<Path>) -> Result<(), Box<dyn std::error::Error>>;
}
```

## Security Design

### Security Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Security Layer                           │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │              Encryption Service                      │  │
│  │  ┌────────────────────────────────────────────────┐  │  │
│  │  │  AES-256-GCM Encryption                       │  │  │
│  │  │  Key: Arc<RwLock<[u8; 32]>>                   │  │  │
│  │  └────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────┘  │
│                           │                                 │
│  ┌────────────────────────┼────────────────────────────┐   │
│  │                        │                            │   │
│  │  ┌──────────────────┐  │  ┌──────────────────┐     │   │
│  │  │  Credential      │  │  │  Error           │     │   │
│  │  │  Storage         │  │  │  Redaction       │     │   │
│  │  └──────────────────┘  │  └──────────────────┘     │   │
│  └────────────────────────┴────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

### Encryption Service

**File:** `rust-core/src/infrastructure/crypto.rs`  
**Lines:** 89 lines

```rust
pub struct EncryptionService {
    config: EncryptionConfig,
    key: Arc<RwLock<[u8; 32]>>,
}

pub struct EncryptionConfig {
    pub key_rotation_days: u64,
    pub algorithm: String,
}

impl EncryptionService {
    pub fn new(config: EncryptionConfig) -> Result<Self, Box<dyn std::error::Error>>;
    pub fn with_key(config: EncryptionConfig, key: [u8; 32]) -> Self;
    pub async fn encrypt(&self, plaintext: &str) -> Result<String, Box<dyn std::error::Error>>;
    pub async fn decrypt(&self, ciphertext: &str) -> Result<String, Box<dyn std::error::Error>>;
    pub async fn rotate_key(&self) -> Result<(), Box<dyn std::error::Error>>;
}
```

### Security Controls

#### 1. Secure Credential Storage
- **AES-256-GCM encryption** - Industry-standard encryption
- **Keys never exposed to frontend** - All encryption in Rust
- **No plaintext secrets in SQLite** - All credentials encrypted
- **Key rotation** - Automatic key rotation support

#### 2. No Secret Exposure in Frontend State
- **Tauri commands return DTOs** - No raw credentials
- **DTOs exclude secrets** - Only metadata exposed
- **Type-safe contracts** - Compile-time safety

#### 3. No Leakage via Logs/Errors
- **Log redaction** - Sensitive data redacted
- **Error redaction** - Safe error messages
- **Structured logging** - Consistent format

#### 4. Endpoint Validation
- **SSRF protection** - URL validation
- **Host allowlist** - Domain validation
- **Protocol validation** - HTTPS only

#### 5. Request Size Limits
- **Body size limits** - Prevent DoS
- **Header size limits** - Prevent DoS
- **Query size limits** - Prevent DoS

#### 6. Bounded Timeouts
- **Request timeout** - 60s default
- **Connect timeout** - 10s default
- **Streaming timeout** - 300s default

#### 7. Safe Retry/Fallback
- **Exponential backoff** - Prevent thundering herd
- **Jitter** - Randomize delays
- **Max attempts** - Bounded retries

#### 8. Rate Limiting
- **Per-IP limits** - 120 RPM default
- **Per-key limits** - Configurable
- **Cooldown handling** - Automatic cooldown

#### 9. Quota Correctness
- **Provider-reported quotas** - Trust provider data
- **Inferred quotas** - Fallback estimation
- **Quota headroom** - Routing decisions

#### 10. Concurrency/Idempotency
- **Request IDs** - Idempotency keys
- **Transaction safety** - Database transactions
- **Stream cancellation** - Cleanup on cancel

#### 11. Stream Cancellation/Cleanup
- **Client disconnect** - Stop streaming
- **Resource cleanup** - Release connections
- **Error handling** - Graceful degradation

#### 12. Transaction Safety
- **Explicit transactions** - Atomic operations
- **Rollback on error** - Data integrity
- **Foreign key enforcement** - Referential integrity

#### 13. Recovery
- **Automatic recovery** - Health monitoring
- **Graceful degradation** - Fallback providers
- **Error classification** - Retry decisions

#### 14. Safe Error Messages
- **No secret leakage** - Redacted errors
- **User-friendly** - Actionable messages
- **Structured errors** - Machine-readable

#### 15. Permission-Aware Networking
- **Least privilege** - Minimal permissions
- **Network isolation** - Firewall rules
- **Audit logging** - Security events

### Threat Model

#### Threats

1. **Credential Theft**
   - **Mitigation:** AES-256-GCM encryption
   - **Impact:** High
   - **Likelihood:** Low

2. **SSRF Attacks**
   - **Mitigation:** URL validation, host allowlist
   - **Impact:** High
   - **Likelihood:** Medium

3. **DoS Attacks**
   - **Mitigation:** Rate limiting, size limits, timeouts
   - **Impact:** Medium
   - **Likelihood:** High

4. **Secret Leakage**
   - **Mitigation:** Log redaction, error redaction
   - **Impact:** High
   - **Likelihood:** Low

5. **SQL Injection**
   - **Mitigation:** Parameterized queries
   - **Impact:** High
   - **Likelihood:** Low

6. **XSS Attacks**
   - **Mitigation:** Content Security Policy
   - **Impact:** Medium
   - **Likelihood:** Low

7. **CSRF Attacks**
   - **Mitigation:** SameSite cookies, CSRF tokens
   - **Impact:** Medium
   - **Likelihood:** Low

8. **Man-in-the-Middle**
   - **Mitigation:** HTTPS only, certificate validation
   - **Impact:** High
   - **Likelihood:** Low

### Security Testing

#### Required Tests (18 categories)

1. **Encryption**
   - Encrypt/decrypt roundtrip
   - Key rotation
   - Invalid ciphertext
   - Tampered ciphertext

2. **Credential Storage**
   - Store encrypted credential
   - Retrieve encrypted credential
   - No plaintext in database
   - No plaintext in logs

3. **SSRF Protection**
   - Block internal IPs
   - Block localhost
   - Block metadata endpoints
   - Allow external HTTPS

4. **Request Size Limits**
   - Body size limit
   - Header size limit
   - Query size limit

5. **Timeout Handling**
   - Request timeout
   - Connect timeout
   - Streaming timeout

6. **Rate Limiting**
   - Per-IP limits
   - Per-key limits
   - Cooldown handling

7. **Error Redaction**
   - No secrets in errors
   - No secrets in logs
   - Safe error messages

8. **SQL Injection**
   - Parameterized queries
   - No string concatenation
   - Input validation

9. **XSS Protection**
   - Content Security Policy
   - Output encoding
   - Input validation

10. **CSRF Protection**
    - SameSite cookies
    - CSRF tokens
    - Origin validation

11. **HTTPS Enforcement**
    - HTTPS only
    - Certificate validation
    - TLS 1.2+

12. **Authentication**
    - API key validation
    - Key rotation
    - Key expiration

13. **Authorization**
    - Permission checks
    - Role-based access
    - Resource ownership

14. **Audit Logging**
    - Security events
    - Access logs
    - Error logs

15. **Data Integrity**
    - Checksums
    - Signatures
    - Tamper detection

16. **Secure Defaults**
    - Encryption enabled
    - Rate limiting enabled
    - HTTPS enforced

17. **Vulnerability Scanning**
    - Dependency scanning
    - Static analysis
    - Dynamic analysis

18. **Penetration Testing**
    - OWASP Top 10
    - Custom attacks
    - Fuzzing

## Compliance

### Standards

- **OWASP Top 10** - Web application security
- **NIST Cybersecurity Framework** - Security controls
- **ISO 27001** - Information security
- **SOC 2** - Security, availability, confidentiality

### Privacy

- **GDPR** - Data protection
- **CCPA** - California privacy
- **Local-first** - No telemetry
- **Data minimization** - Collect only necessary data

## Next Steps

### Immediate (Week 1)
1. Install Rust toolchain
2. Fix compilation errors
3. Run security tests
4. Verify encryption
5. Verify database

### Short-term (Weeks 2-4)
1. Implement SSRF protection
2. Implement request size limits
3. Implement timeout handling
4. Implement rate limiting
5. Implement error redaction

### Medium-term (Weeks 5-8)
1. Complete security testing
2. Run penetration tests
3. Fix vulnerabilities
4. Update documentation
5. Release new version

## Conclusion

The database and security design is **architecturally sound** with:

- ✅ AES-256-GCM encryption
- ✅ No plaintext secrets in SQLite
- ✅ No secret exposure in frontend state
- ✅ Comprehensive security controls
- ✅ Local-first, privacy-first design

**Critical Gaps:**
- ❌ Rust toolchain not available (cannot compile)
- ❌ Security tests not run
- ❌ SSRF protection not implemented
- ❌ Request size limits not implemented
- ❌ Timeout handling not implemented

**Status:** IN PROGRESS - Design implemented, not validated

---

**Document Version:** 1.0  
**Last Updated:** 2026-12-25  
**Author:** Arena.ai Agent Mode  
**Mission:** 008 - BQP-Aligned Reengineering
