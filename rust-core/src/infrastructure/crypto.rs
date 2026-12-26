//! Cryptography infrastructure
//!
//! Credentials are encrypted with AES-256-GCM before they ever touch SQLite.
//! The key lives only in process memory behind a `RwLock`; it is never written
//! to the database and never returned across an interface boundary.

use aes_gcm::{aead::{Aead, KeyInit}, Aes256Gcm, Key, Nonce};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use rand::RngCore;
use rand::rngs::OsRng;
use std::sync::Arc;
use tokio::sync::RwLock;

/// AES-GCM nonce length in bytes (96 bits).
const NONCE_LEN: usize = 12;

/// AES-256 key length in bytes.
const KEY_LEN: usize = 32;

/// Encryption configuration
#[derive(Debug, Clone)]
pub struct EncryptionConfig {
    pub key_rotation_days: u64,
    pub algorithm: String,
}

impl Default for EncryptionConfig {
    fn default() -> Self {
        Self {
            key_rotation_days: 90,
            algorithm: "AES-256-GCM".to_string(),
        }
    }
}

/// Encryption service
pub struct EncryptionService {
    config: EncryptionConfig,
    key: Arc<RwLock<[u8; KEY_LEN]>>,
}

impl EncryptionService {
    /// The configuration this service was built with.
    pub fn config(&self) -> &EncryptionConfig {
        &self.config
    }

    /// Create a service with a freshly generated random key.
    pub fn new(config: EncryptionConfig) -> Result<Self, Box<dyn std::error::Error>> {
        let mut key = [0u8; KEY_LEN];
        OsRng.fill_bytes(&mut key);

        Ok(Self {
            config,
            key: Arc::new(RwLock::new(key)),
        })
    }

    /// Create a service with a caller-supplied key (e.g. one unsealed from the
    /// OS keychain at startup).
    pub fn with_key(config: EncryptionConfig, key: [u8; KEY_LEN]) -> Self {
        Self {
            config,
            key: Arc::new(RwLock::new(key)),
        }
    }

    fn cipher(&self, key: &[u8; KEY_LEN]) -> Aes256Gcm {
        Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key))
    }

    /// Encrypt `plaintext`, returning base64(nonce || ciphertext || tag).
    pub async fn encrypt(&self, plaintext: &str) -> Result<String, Box<dyn std::error::Error>> {
        let key = self.key.read().await;
        let cipher = self.cipher(&*key);

        let mut nonce_bytes = [0u8; NONCE_LEN];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);

        // aes_gcm::Error implements Display but not std::error::Error, so `?`
        // cannot box it directly; convert explicitly.
        let ciphertext = cipher
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|e| format!("encryption failed: {}", e))?;

        let mut combined = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        combined.extend_from_slice(&nonce_bytes);
        combined.extend_from_slice(&ciphertext);

        Ok(BASE64.encode(combined))
    }

    /// Decrypt a value produced by [`Self::encrypt`].
    ///
    /// Fails on a wrong key, a truncated payload, or any tampering, because the
    /// GCM tag is verified before the plaintext is returned.
    pub async fn decrypt(&self, ciphertext: &str) -> Result<String, Box<dyn std::error::Error>> {
        let key = self.key.read().await;
        let cipher = self.cipher(&*key);

        let combined = BASE64.decode(ciphertext)?;
        if combined.len() <= NONCE_LEN {
            return Err("ciphertext too short to contain a nonce and tag".into());
        }

        let (nonce_bytes, body) = combined.split_at(NONCE_LEN);
        let nonce = Nonce::from_slice(nonce_bytes);

        let plaintext = cipher
            .decrypt(nonce, body)
            .map_err(|e| format!("decryption failed: {}", e))?;
        String::from_utf8(plaintext).map_err(Into::into)
    }

    /// Replace the in-memory key. Existing ciphertext becomes undecryptable, so
    /// callers must re-encrypt stored credentials in the same operation.
    pub async fn rotate_key(&self) -> Result<(), Box<dyn std::error::Error>> {
        let mut key = self.key.write().await;
        OsRng.fill_bytes(&mut *key);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn service() -> EncryptionService {
        EncryptionService::with_key(EncryptionConfig::default(), [7u8; KEY_LEN])
    }

    #[tokio::test]
    async fn round_trips_plaintext() {
        let svc = service();
        let secret = "sk-live-abc123";

        let sealed = svc.encrypt(secret).await.expect("encrypts");
        assert_ne!(sealed, secret, "ciphertext must not equal plaintext");
        assert!(!sealed.contains(secret), "plaintext must not appear in output");

        let opened = svc.decrypt(&sealed).await.expect("decrypts");
        assert_eq!(opened, secret);
    }

    #[tokio::test]
    async fn produces_a_different_nonce_each_time() {
        let svc = service();
        let a = svc.encrypt("same").await.expect("encrypts");
        let b = svc.encrypt("same").await.expect("encrypts");
        assert_ne!(a, b, "nonce reuse would be a security defect");
    }

    #[tokio::test]
    async fn rejects_a_wrong_key() {
        let a = service();
        let b = EncryptionService::with_key(EncryptionConfig::default(), [9u8; KEY_LEN]);

        let sealed = a.encrypt("secret").await.expect("encrypts");
        assert!(b.decrypt(&sealed).await.is_err());
    }

    #[tokio::test]
    async fn rejects_tampered_ciphertext() {
        let svc = service();
        let sealed = svc.encrypt("secret").await.expect("encrypts");

        let mut bytes = BASE64.decode(&sealed).expect("decodes");
        let last = bytes.len() - 1;
        bytes[last] ^= 0xFF;

        let tampered = BASE64.encode(bytes);
        assert!(svc.decrypt(&tampered).await.is_err());
    }

    #[tokio::test]
    async fn rejects_short_input() {
        let svc = service();
        assert!(svc.decrypt("AAAA").await.is_err());
    }

    #[tokio::test]
    async fn rotation_invalidates_old_ciphertext() {
        let svc = service();
        let sealed = svc.encrypt("secret").await.expect("encrypts");

        svc.rotate_key().await.expect("rotates");
        assert!(svc.decrypt(&sealed).await.is_err());
    }
}
