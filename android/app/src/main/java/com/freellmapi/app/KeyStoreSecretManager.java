package com.freellmapi.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

final class KeyStoreSecretManager {
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "freellmapi_master_key_v1";
    private static final String PREFS_NAME = "freellmapi_secure_prefs";
    private static final String PREF_CIPHERTEXT = "enc_key_ct";
    private static final String PREF_IV = "enc_key_iv";
    private static final int GCM_TAG_BITS = 128;

    private KeyStoreSecretManager() {
    }

    static synchronized String getOrCreateEncryptionKeyHex(Context context) throws Exception {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String encodedCt = prefs.getString(PREF_CIPHERTEXT, null);
        String encodedIv = prefs.getString(PREF_IV, null);
        SecretKey wrappingKey = getOrCreateWrappingKey();

        if (encodedCt != null && encodedIv != null) {
            try {
                byte[] iv = Base64.decode(encodedIv, Base64.NO_WRAP);
                byte[] ct = Base64.decode(encodedCt, Base64.NO_WRAP);
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, wrappingKey, new GCMParameterSpec(GCM_TAG_BITS, iv));
                String hex = new String(cipher.doFinal(ct), StandardCharsets.UTF_8);
                if (hex.length() == 64 && hex.matches("^[0-9a-fA-F]+$")) {
                    return hex;
                }
            } catch (Exception ignored) {
                // Re-provision only if corrupted/unreadable; wait: if DB already exists,
                // surfacing failure is safer than silently overwriting if KeyStore failed transiently.
                throw ignored;
            }
        }

        byte[] raw = new byte[32];
        new SecureRandom().nextBytes(raw);
        String hex = bytesToHex(raw);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, wrappingKey);
        byte[] iv = cipher.getIV();
        byte[] ct = cipher.doFinal(hex.getBytes(StandardCharsets.UTF_8));

        prefs.edit()
            .putString(PREF_CIPHERTEXT, Base64.encodeToString(ct, Base64.NO_WRAP))
            .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
            .apply();
        return hex;
    }

    private static SecretKey getOrCreateWrappingKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }

        KeyGenerator keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        keyGen.init(spec);
        return keyGen.generateKey();
    }

    private static String bytesToHex(byte[] bytes) {
        char[] hexChars = new char[bytes.length * 2];
        final char[] alphabet = "0123456789abcdef".toCharArray();
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            hexChars[i * 2] = alphabet[v >>> 4];
            hexChars[i * 2 + 1] = alphabet[v & 0x0F];
        }
        return new String(hexChars);
    }
}
