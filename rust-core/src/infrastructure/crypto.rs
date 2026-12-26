//! Cryptography infrastructure
//!
//! Credentials are encrypted with AES-256-GCM before they ever touch SQLite.
//! The key lives only in process memory behind a `RwLock`; it is never written
//! to the database and never returned across an interface boundary.

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Key, Nonce,
};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rand::rngs::OsRng;
use rand::RngCore;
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
        Self { key_rotation_days: 90, algorithm: "AES-256-GCM".to_string() }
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

        Ok(Self { config, key: Arc::new(RwLock::new(key)) })
    }

    /// Create a service with a caller-supplied key (e.g. one unsealed from the
    /// OS keychain at startup).
    pub fn with_key(config: EncryptionConfig, key: [u8; KEY_LEN]) -> Self {
        Self { config, key: Arc::new(RwLock::new(key)) }
    }

    /// Encrypt `plaintext`, returning base64(nonce || ciphertext || tag).
    pub async fn encrypt(&self, plaintext: &str) -> Result<String, Box<dyn std::error::Error>> {
        let key = self.key.read().await;
        encrypt_with(&key, plaintext)
    }

    /// Decrypt a value produced by [`Self::encrypt`].
    ///
    /// Fails on a wrong key, a truncated payload, or any tampering, because the
    /// GCM tag is verified before the plaintext is returned.
    pub async fn decrypt(&self, ciphertext: &str) -> Result<String, Box<dyn std::error::Error>> {
        let key = self.key.read().await;
        decrypt_with(&key, ciphertext)
    }

    /// Rotate the key and re-seal every supplied credential in one operation.
    ///
    /// `values` are the strings currently sealed under the old key, in storage
    /// order. Each is decrypted with the old key and re-encrypted with the new
    /// one while the write lock is held, and the replacement values are returned
    /// in the same order for the caller to write back.
    ///
    /// Swapping the key alone would make every previously sealed credential
    /// permanently unreadable, so rotation is not offered without a way to carry
    /// existing data across. If any value fails to decrypt the key is left
    /// untouched, because a partial rotation would strand the remainder.
    pub async fn rotate_key(
        &self,
        values: &[String],
    ) -> Result<Vec<String>, Box<dyn std::error::Error>> {
        let mut guard = self.key.write().await;

        // Decrypt everything first, while the old key is still installed.
        let mut plaintexts = Vec::with_capacity(values.len());
        for sealed in values {
            plaintexts.push(decrypt_with(&guard, sealed)?);
        }

        let mut new_key = [0u8; KEY_LEN];
        OsRng.fill_bytes(&mut new_key);

        let mut resealed = Vec::with_capacity(plaintexts.len());
        for plain in &plaintexts {
            resealed.push(encrypt_with(&new_key, plain)?);
        }

        // Only now is the old key discarded; every value has a replacement.
        *guard = new_key;

        Ok(resealed)
    }
}

fn cipher(key: &[u8; KEY_LEN]) -> Aes256Gcm {
    Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key))
}

fn encrypt_with(
    key: &[u8; KEY_LEN],
    plaintext: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    let cipher = cipher(key);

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

fn decrypt_with(
    key: &[u8; KEY_LEN],
    ciphertext: &str,
) -> Result<String, Box<dyn std::error::Error>> {
    let cipher = cipher(key);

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

    /// The previous implementation swapped the key and left every stored
    /// credential unreadable. Rotation must carry the data across instead.
    #[tokio::test]
    async fn rotation_reseals_existing_credentials() {
        let svc = service();
        let sealed = vec![
            svc.encrypt("sk-live-abc123").await.expect("encrypts"),
            svc.encrypt("sk-live-def456").await.expect("encrypts"),
        ];

        let resealed = svc.rotate_key(&sealed).await.expect("rotates");

        assert_eq!(resealed.len(), 2);
        // The new ciphertext differs from the old, but still opens.
        assert_ne!(resealed[0], sealed[0]);
        assert_eq!(svc.decrypt(&resealed[0]).await.expect("opens"), "sk-live-abc123");
        assert_eq!(svc.decrypt(&resealed[1]).await.expect("opens"), "sk-live-def456");
    }

    /// A value that cannot be decrypted must abort the rotation and leave the
    /// old key in place, or the remaining credentials would be stranded.
    #[tokio::test]
    async fn rotation_aborts_and_keeps_the_old_key_on_failure() {
        let svc = service();
        let good = svc.encrypt("sk-live-abc123").await.expect("encrypts");
        let values = vec![good.clone(), "not-base64!!!".to_string()];

        assert!(svc.rotate_key(&values).await.is_err());

        // The key was not swapped, so the good credential still opens.
        assert_eq!(svc.decrypt(&good).await.expect("opens"), "sk-live-abc123");
    }

    #[tokio::test]
    async fn rotation_of_an_empty_set_still_changes_the_key() {
        let svc = service();
        let before = svc.encrypt("x").await.expect("encrypts");

        let resealed = svc.rotate_key(&[]).await.expect("rotates");
        assert!(resealed.is_empty());

        // The key did change, so the old ciphertext no longer opens.
        assert!(svc.decrypt(&before).await.is_err());
    }
}
