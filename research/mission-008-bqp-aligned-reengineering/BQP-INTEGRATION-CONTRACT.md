# BQP Integration Contract Report

**Mission:** 008 - BQP-Aligned Reengineering  
**Date:** 2026-12-25  
**Status:** BLOCKED - BQP Repository Inaccessible

## Executive Summary

This document describes the integration contract between FreeLLMAPI and BQP (Battleground Quantum Prime). **CRITICAL BLOCKER:** The BQP repository (`MrSalimzadeh/arena-ai`) is inaccessible (HTTP 403), preventing verification of the integration contract.

## BQP Repository Access Status

| Repository | Status | Details |
|------------|--------|---------|
| MrSalimzadeh/arena-ai | **BLOCKED** | HTTP 403 - Resource not accessible by integration |
| MrSalimzadeh/freellmapi | ✅ Accessible | Full read/write access |

## Integration Contract

### Module Placement Rules

#### BQP Core Foundation
- **NEVER** place AI functionality in BQP Core Foundation
- Core Foundation is for base infrastructure only
- AI functionality must live in product modules

#### FreeLLMAPI Module
- FreeLLMAPI is a **product module**
- Must remain **independently functional**
- Must **not require BQP to compile or run**
- Can be integrated into BQP as a product module

### Versioned Contracts

All contracts between FreeLLMAPI and BQP are **versioned** to ensure backward compatibility.

#### Provider Metadata Contract
```rust
pub struct ProviderMetadataDto {
    pub id: String,
    pub name: String,
    pub capabilities: ProviderCapabilitiesDto,
    pub auth: AuthRequirementsDto,
    pub timeout_ms: u64,
}

pub struct ProviderCapabilitiesDto {
    pub chat: bool,
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub media: bool,
    pub keyless: bool,
}

pub struct AuthRequirementsDto {
    pub auth_type: String,
    pub required: bool,
    pub header_name: Option<String>,
}
```

#### Model Metadata Contract
```rust
pub struct ModelMetadataDto {
    pub id: String,
    pub display_name: String,
    pub context_window: Option<u32>,
    pub max_output_tokens: Option<u32>,
    pub capabilities: ModelCapabilitiesDto,
    pub state: String,
}

pub struct ModelCapabilitiesDto {
    pub chat: bool,
    pub streaming: bool,
    pub tools: bool,
    pub vision: bool,
    pub embeddings: bool,
    pub media: bool,
    pub reasoning: bool,
}
```

#### Request Contract
```rust
pub struct RequestDto {
    pub model: String,
    pub messages: Vec<MessageDto>,
    pub temperature: Option<f32>,
    pub max_tokens: Option<u32>,
    pub stream: Option<bool>,
}

pub struct MessageDto {
    pub role: String,
    pub content: Option<serde_json::Value>,
}
```

#### Response Contract
```rust
pub struct ResponseDto {
    pub id: String,
    pub model: String,
    pub choices: Vec<ChoiceDto>,
    pub usage: Option<UsageDto>,
}

pub struct ChoiceDto {
    pub index: u32,
    pub message: MessageDto,
    pub finish_reason: Option<String>,
}

pub struct UsageDto {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub total_tokens: u32,
}
```

#### Streaming Event Contract
```rust
pub struct StreamingEventDto {
    pub id: String,
    pub model: String,
    pub choices: Vec<StreamingChoiceDto>,
    pub created: u64,
}

pub struct StreamingChoiceDto {
    pub index: u32,
    pub delta: DeltaDto,
    pub finish_reason: Option<String>,
}

pub struct DeltaDto {
    pub role: Option<String>,
    pub content: Option<String>,
    pub tool_calls: Option<Vec<ToolCallDto>>,
}
```

#### Error Contract
```rust
pub struct ErrorDto {
    pub category: String,
    pub message: String,
    pub retryable: bool,
    pub cooldown_ms: Option<u64>,
}
```

#### Quota Contract
```rust
pub struct QuotaDto {
    pub metric: String,
    pub limit: Option<u64>,
    pub remaining: Option<u64>,
    pub reset_at: Option<String>,
}
```

#### Health Contract
```rust
pub struct HealthDto {
    pub provider: String,
    pub status: String,
    pub last_checked: String,
    pub consecutive_failures: u32,
    pub error_message: Option<String>,
}
```

#### Credential Contract
```rust
pub struct CredentialDto {
    pub provider: String,
    pub encrypted_key: String,  // AES-256-GCM encrypted
    pub created_at: String,
    pub last_used_at: Option<String>,
}
```

#### Configuration Contract
```rust
pub struct ConfigurationDto {
    pub providers: Vec<ProviderMetadataDto>,
    pub models: Vec<ModelMetadataDto>,
    pub rate_limits: RateLimitDto,
    pub timeouts: TimeoutDto,
}

pub struct RateLimitDto {
    pub requests_per_minute: u32,
    pub requests_per_day: u32,
    pub tokens_per_minute: u32,
    pub tokens_per_day: u32,
}

pub struct TimeoutDto {
    pub request_timeout_ms: u64,
    pub connect_timeout_ms: u64,
    pub streaming_timeout_ms: u64,
}
```

### Versioned DTO Wrapper

All DTOs are wrapped in a versioned container:

```rust
pub struct VersionedDto<T> {
    pub version: ApiVersion,
    pub data: T,
}

pub enum ApiVersion {
    V1,
}
```

### API Versioning Strategy

1. **Semantic Versioning** - Major.Minor.Patch
2. **Backward Compatibility** - New versions don't break old clients
3. **Deprecation Policy** - Old versions supported for 2 major versions
4. **Migration Guide** - Documentation for version upgrades

## Dependency Map

### FreeLLMAPI Dependencies

#### External Crates
```toml
[dependencies]
tokio = { version = "1.35", features = ["full"] }
async-trait = "0.1"
serde = { version = "1.0", features = ["derive"] }
serde_json = "1.0"
thiserror = "1.0"
anyhow = "1.0"
reqwest = { version = "0.11", features = ["json", "stream"] }
rusqlite = { version = "0.31", features = ["bundled"] }
chrono = { version = "0.4", features = ["serde"] }
uuid = { version = "1.6", features = ["v4", "serde"] }
aes-gcm = "0.10"
base64 = "0.21"
rand = "0.8"
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
futures = "0.3"
bytes = "1.5"
pin-project-lite = "0.2"
axum = "0.7"
tower = "0.4"
tower-http = { version = "0.5", features = ["cors", "trace"] }
```

#### Internal Dependencies
```
Domain Layer (no dependencies)
    ↓
Provider Layer (depends on Domain)
    ↓
Service Layer (depends on Domain, Provider)
    ↓
Infrastructure Layer (depends on external crates)
    ↓
Interface Layer (depends on all other layers)
```

### BQP Dependencies

**Status:** UNKNOWN - BQP repository inaccessible

**Expected Dependencies:**
- Rust workspace
- Tauri 2
- React 19
- TypeScript
- Vite 7
- SQLite (rusqlite)
- GitHub Actions CI

## Risk Register

### High Risk

1. **Unknown BQP Architecture**
   - **Risk:** Cannot verify compatibility without source access
   - **Impact:** May require significant refactoring after access granted
   - **Mitigation:** Follow mission specification exactly
   - **Status:** BLOCKED

2. **DTO Contract Mismatches**
   - **Risk:** Versioned contracts may not match BQP expectations
   - **Impact:** Integration failures
   - **Mitigation:** Follow mission specification for DTO structure
   - **Status:** BLOCKED

3. **Module Placement Conflicts**
   - **Risk:** AI functionality may conflict with BQP Core Foundation
   - **Impact:** Compilation failures
   - **Mitigation:** Ensure AI functionality is in product module
   - **Status:** BLOCKED

### Medium Risk

4. **Dependency Conflicts**
   - **Risk:** Crate version conflicts between FreeLLMAPI and BQP
   - **Impact:** Compilation failures
   - **Mitigation:** Use compatible crate versions
   - **Status:** BLOCKED

5. **Database Ownership Conflicts**
   - **Risk:** Both FreeLLMAPI and BQP may try to own SQLite
   - **Impact:** Runtime failures
   - **Mitigation:** Rust owns all database access
   - **Status:** BLOCKED

6. **Credential Storage Conflicts**
   - **Risk:** Credential storage may conflict with BQP
   - **Impact:** Security vulnerabilities
   - **Mitigation:** Use BQP credential storage if available
   - **Status:** BLOCKED

7. **Networking Conflicts**
   - **Risk:** Network permissions may conflict with BQP
   - **Impact:** Runtime failures
   - **Mitigation:** Use BQP networking if available
   - **Status:** BLOCKED

8. **Streaming Conflicts**
   - **Risk:** Streaming contracts may not match BQP
   - **Impact:** Frontend compatibility issues
   - **Mitigation:** Follow mission specification for streaming contracts
   - **Status:** BLOCKED

### Low Risk

9. **Frontend Integration**
   - **Risk:** React 19 integration may have issues
   - **Impact:** UI failures
   - **Mitigation:** Follow React 19 best practices
   - **Status:** BLOCKED

10. **Windows Compatibility**
    - **Risk:** Windows-specific features may have issues
    - **Impact:** Windows users cannot use FreeLLMAPI
    - **Mitigation:** Add Windows-specific tests
    - **Status:** BLOCKED

11. **Build Conflicts**
    - **Risk:** Build system may conflict with BQP
    - **Impact:** Compilation failures
    - **Mitigation:** Use standard Rust build system
    - **Status:** BLOCKED

12. **Provider Compatibility**
    - **Risk:** Provider behaviors may not match BQP expectations
    - **Impact:** Runtime failures
    - **Mitigation:** Shared conformance test suite
    - **Status:** BLOCKED

13. **Concurrency Issues**
    - **Risk:** Concurrent requests may have race conditions
    - **Impact:** Data corruption
    - **Mitigation:** Proper synchronization
    - **Status:** BLOCKED

14. **Migration Issues**
    - **Risk:** Database migrations may conflict with BQP
    - **Impact:** Data loss
    - **Mitigation:** Preserve existing migrations
    - **Status:** BLOCKED

## Isolated Rust Harness

### Purpose

Prove that a BQP-style app can consume the FreeLLMAPI engine **without modifying BQP**.

### Design

```
┌─────────────────────────────────────────────────────────────┐
│                    BQP-Style App                            │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐  │
│  │              EngineApi (FreeLLMAPI)                  │  │
│  │  ┌────────────────────────────────────────────────┐  │  │
│  │  │  - chat_completion()                           │  │  │
│  │  │  - stream_chat_completion()                    │  │  │
│  │  │  - providers()                                 │  │  │
│  │  │  - get_quota()                                 │  │  │
│  │  │  - get_health()                                │  │  │
│  │  └────────────────────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### Implementation

```rust
// BQP-style app consuming FreeLLMAPI engine
pub struct BqpApp {
    engine: Arc<EngineApi>,
}

impl BqpApp {
    pub async fn new() -> Result<Self, Box<dyn std::error::Error>> {
        // Create FreeLLMAPI engine
        let engine = create_engine().await?;
        
        Ok(Self {
            engine: Arc::new(engine),
        })
    }

    pub async fn chat_completion(
        &self,
        request: ChatCompletionRequest,
    ) -> Result<ChatCompletionResponse, ErrorClassification> {
        // Delegate to FreeLLMAPI engine
        self.engine.chat_completion(request).await
    }

    pub async fn stream_chat_completion(
        &self,
        request: ChatCompletionRequest,
    ) -> Result<ProviderStream, ErrorClassification> {
        // Delegate to FreeLLMAPI engine
        self.engine.stream_chat_completion(request).await
    }

    pub fn providers(&self) -> Vec<Provider> {
        // Delegate to FreeLLMAPI engine
        self.engine.providers()
    }

    pub async fn get_quota(&self, provider: &str, model: Option<&str>) -> QuotaState {
        // Delegate to FreeLLMAPI engine
        self.engine.get_quota(provider, model).await
    }

    pub async fn get_health(&self, provider_id: &str) -> Option<ProviderHealth> {
        // Delegate to FreeLLMAPI engine
        self.engine.get_health(provider_id).await
    }
}
```

### Test Scenarios

1. **Basic Chat Completion**
   - Create BQP-style app
   - Call chat_completion()
   - Verify response

2. **Streaming Chat Completion**
   - Create BQP-style app
   - Call stream_chat_completion()
   - Verify streaming events

3. **Provider Listing**
   - Create BQP-style app
   - Call providers()
   - Verify provider list

4. **Quota Fetching**
   - Create BQP-style app
   - Call get_quota()
   - Verify quota state

5. **Health Checking**
   - Create BQP-style app
   - Call get_health()
   - Verify health status

## Next Steps

### Immediate (Week 1)
1. Request BQP repository access
2. Review BQP architecture
3. Verify integration contract
4. Update DTOs if needed
5. Test integration

### Short-term (Weeks 2-4)
1. Implement BQP-style harness
2. Test harness scenarios
3. Fix any integration issues
4. Document integration
5. Release integration guide

### Medium-term (Weeks 5-8)
1. Complete BQP integration
2. Test with BQP
3. Fix any issues
4. Update documentation
5. Release new version

## Conclusion

**Current Status:** BLOCKED - BQP repository inaccessible

**Critical Gaps:**
- ❌ BQP repository access (HTTP 403)
- ❌ Integration contract not verified
- ❌ BQP-style harness not implemented
- ❌ Integration tests not run

**No BQP integration has been verified** - All integration work is blocked by the inaccessible BQP repository.

**Status:** BLOCKED - Cannot proceed without BQP repository access

---

**Document Version:** 1.0  
**Last Updated:** 2026-12-25  
**Author:** Arena.ai Agent Mode  
**Mission:** 008 - BQP-Aligned Reengineering
