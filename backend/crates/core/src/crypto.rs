//! Byte-compatible HMAC, scrypt and Better-Auth encryption helpers (W1-E/R11.3).
//!
//! Every function here reproduces a value the TypeScript stack already wrote into cookies,
//! Redis or Postgres (`RUST_MIGRATION.md` §6), so the cutover keeps sessions, share links,
//! passwords and OAuth tokens valid. The TS origin of each helper is named on it, and
//! `backend/fixtures/crypto.json` (generated from the real TS code by
//! `tests/helpers/generate-rust-fixtures.ts`) pins the exact bytes in the tests below.
//!
//! All keyed helpers take `BETTER_AUTH_SECRET` as a [`SecretString`] and expose it only to
//! the MAC or key derivation.

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD, URL_SAFE_NO_PAD_INDIFFERENT};
use hmac::{Hmac, KeyInit, Mac};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use secrecy::{ExposeSecret, SecretString};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::error::{AppError, AppResult};

/// Session cookie name when any app origin is plain HTTP (`useSecureCookies` false).
pub const SESSION_COOKIE: &str = "better-auth.session_token";
/// Session cookie name when every app origin is HTTPS (Better-Auth adds `__Secure-`).
pub const SECURE_SESSION_COOKIE: &str = "__Secure-better-auth.session_token";

/// scrypt work factor: Node's `crypto.scrypt` defaults (N = 2^14, r = 8, p = 1).
const SCRYPT_LOG_N: u8 = 14;
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
/// Output length of new password hashes (`KEY_LENGTH` in `lib/share-links.ts`).
const SCRYPT_KEY_LEN: usize = 32;
const SCRYPT_SALT_LEN: usize = 16;

/// Bytes the JS `encodeURIComponent` leaves alone besides ASCII alphanumerics.
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// Failures of the helpers that can fail; all of them are server-side faults.
#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    /// The stored value is not valid hex, or too short to hold a nonce and tag.
    #[error("malformed ciphertext")]
    MalformedCiphertext,
    /// Authentication failed: wrong key or tampered data.
    #[error("ciphertext failed authentication")]
    Decrypt,
    /// The AEAD refused to encrypt (plaintext too long).
    #[error("encryption failed")]
    Encrypt,
    /// The decrypted bytes are not UTF-8, so they cannot be a token.
    #[error("decrypted value is not UTF-8")]
    NotUtf8,
    /// scrypt rejected its parameters.
    #[error("scrypt failed")]
    Scrypt,
    /// The blocking task running scrypt panicked or was cancelled.
    #[error("password hashing task failed")]
    TaskFailed,
}

impl From<CryptoError> for AppError {
    fn from(err: CryptoError) -> Self {
        Self::internal(err)
    }
}

/// HMAC-SHA256 keyed with the secret.
#[allow(clippy::expect_used)]
fn mac(secret: &SecretString) -> Hmac<Sha256> {
    // Invariant: HMAC accepts keys of any length, so `new_from_slice` never fails.
    <Hmac<Sha256> as KeyInit>::new_from_slice(secret.expose_secret().as_bytes())
        .expect("HMAC accepts keys of any length")
}

/// `createHmac("sha256", secret).update(message).digest("base64url")`.
fn hmac_b64url(secret: &SecretString, message: &str) -> String {
    let mut mac = mac(secret);
    mac.update(message.as_bytes());
    URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
}

/// `createHash("sha256").update(value).digest("hex")`.
fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

/// Constant-time equality for secrets, tokens, MACs and hashes (§7.9).
///
/// Different lengths compare unequal; only the length itself may leak, exactly like the TS
/// `actual.length === expected.length && timingSafeEqual(actual, expected)` idiom.
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).into()
}

/// Signed session cookie value as Better-Auth sets it: url-encoded
/// `<token>.<base64(HMAC-SHA256(token))>` (better-call `signCookieValue`).
///
/// Rust never issues sessions; this exists for tests and fixtures that need a valid cookie.
#[must_use]
pub fn sign_session_cookie(token: &str, secret: &SecretString) -> String {
    let mut mac = mac(secret);
    mac.update(token.as_bytes());
    let signature = STANDARD.encode(mac.finalize().into_bytes());
    utf8_percent_encode(&format!("{token}.{signature}"), URI_COMPONENT).to_string()
}

/// Verify a raw session cookie value and return the session token it carries.
///
/// Mirrors better-call `getSignedCookie`: percent-decode, split at the **last** `.`, require a
/// 44-character padded base64 signature, then check the HMAC in constant time. `None` for
/// anything that does not verify; the caller treats that as "no session".
#[must_use]
pub fn verify_session_cookie(raw: &str, secret: &SecretString) -> Option<String> {
    let value = if raw.contains('%') {
        percent_decode_str(raw)
            .decode_utf8()
            .map_or_else(|_| raw.to_owned(), std::borrow::Cow::into_owned)
    } else {
        raw.to_owned()
    };
    let dot = value.rfind('.').filter(|&pos| pos >= 1)?;
    let (token, signature) = (&value[..dot], &value[dot + 1..]);
    if signature.len() != 44 || !signature.ends_with('=') {
        return None;
    }
    let tag = STANDARD.decode(signature).ok()?;
    let mut mac = mac(secret);
    mac.update(token.as_bytes());
    mac.verify_slice(&tag).ok()?;
    Some(token.to_owned())
}

/// A freshly minted share token: store both fields on the link row.
#[derive(Debug, Clone)]
pub struct MintedShareToken {
    /// `ShareLink.tokenNonce`: random input of the URL token.
    pub token_nonce: String,
    /// `ShareLink.token`: hex SHA-256 of the URL token, used for lookups.
    pub token_hash: String,
}

/// 24 random bytes, base64url (`newTokenNonce`).
#[must_use]
pub fn new_token_nonce() -> String {
    let mut nonce = [0u8; 24];
    rand::fill(&mut nonce);
    URL_SAFE_NO_PAD.encode(nonce)
}

/// URL token of a nonce: base64url(HMAC(`share-token:<nonce>`)) (`tokenFromNonce`).
#[must_use]
pub fn share_token_from_nonce(nonce: &str, secret: &SecretString) -> String {
    hmac_b64url(secret, &format!("share-token:{nonce}"))
}

/// Column value for a URL token: hex SHA-256 (`hashShareToken`).
#[must_use]
pub fn hash_share_token(token: &str) -> String {
    sha256_hex(token)
}

/// Fresh nonce plus the hashed token column for it (`mintShareToken`).
#[must_use]
pub fn mint_share_token(secret: &SecretString) -> MintedShareToken {
    let token_nonce = new_token_nonce();
    let token_hash = hash_share_token(&share_token_from_nonce(&token_nonce, secret));
    MintedShareToken {
        token_nonce,
        token_hash,
    }
}

/// Grant cookie name of a share link (`grantCookieName`).
#[must_use]
pub fn grant_cookie_name(link_id: &str) -> String {
    format!("ac_share_{link_id}")
}

/// Grant cookie value, bound to the link's token column and password hash so regenerating
/// or re-passwording revokes outstanding grants. `expires_at` (Unix seconds) is signed into it,
/// so a saved cookie ends on time whatever the browser does.
#[must_use]
pub fn grant_cookie_value(
    link_id: &str,
    token_hash: &str,
    password_hash: Option<&str>,
    expires_at: i64,
    secret: &SecretString,
) -> String {
    let password_hash = password_hash.unwrap_or_default();
    let signature = hmac_b64url(
        secret,
        &format!("share-grant:{expires_at}:{link_id}:{token_hash}:{password_hash}"),
    );
    format!("{expires_at}.{signature}")
}

/// Unlock cookie name of a password-protected file (`fileUnlockCookieName`).
#[must_use]
pub fn unlock_cookie_name(file_id: &str) -> String {
    format!("ac_file_{file_id}")
}

/// Unlock cookie value, bound to the file's current access password hash
/// (`fileUnlockCookieValue`).
#[must_use]
pub fn unlock_cookie_value(
    file_id: &str,
    access_password_hash: Option<&str>,
    secret: &SecretString,
) -> String {
    let hash = access_password_hash.unwrap_or_default();
    hmac_b64url(secret, &format!("file-unlock:{file_id}:{hash}"))
}

/// Value stored at `share:otp:<linkId>` for a code: hex SHA-256 of `<linkId>:<code>`
/// (`issueShareOtp` / `verifyShareOtp`).
#[must_use]
pub fn otp_hash(link_id: &str, code: &str) -> String {
    sha256_hex(&format!("{link_id}:{code}"))
}

#[allow(clippy::expect_used)]
fn scrypt_params() -> scrypt::Params {
    // Invariant: constant, valid parameters (log_n < 64, r * p < 2^30).
    scrypt::Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P).expect("constant scrypt parameters are valid")
}

/// `scrypt:<b64url salt>:<b64url hash>` for a given salt. CPU-bound: call off the runtime.
fn scrypt_hash_with_salt(password: &str, salt: &[u8]) -> Result<String, CryptoError> {
    let mut hash = [0u8; SCRYPT_KEY_LEN];
    scrypt::scrypt(password.as_bytes(), salt, &scrypt_params(), &mut hash)
        .map_err(|_| CryptoError::Scrypt)?;
    Ok(format!(
        "scrypt:{}:{}",
        URL_SAFE_NO_PAD.encode(salt),
        URL_SAFE_NO_PAD.encode(hash)
    ))
}

/// Check a password against `scrypt:<salt>:<hash>`. CPU-bound: call off the runtime.
///
/// Like `verifySharePassword`, the derived length follows the stored hash and any other
/// scheme is rejected. A stored hash that decodes to nothing is rejected too (Node would
/// derive an empty key and compare equal).
fn scrypt_verify(password: &str, stored: &str) -> bool {
    let mut parts = stored.split(':');
    let (Some("scrypt"), Some(salt), Some(hash)) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if salt.is_empty() || hash.is_empty() {
        return false;
    }
    let (Ok(salt), Ok(expected)) = (
        URL_SAFE_NO_PAD_INDIFFERENT.decode(salt),
        URL_SAFE_NO_PAD_INDIFFERENT.decode(hash),
    ) else {
        return false;
    };
    if expected.is_empty() {
        return false;
    }
    let mut actual = vec![0u8; expected.len()];
    if scrypt::scrypt(password.as_bytes(), &salt, &scrypt_params(), &mut actual).is_err() {
        return false;
    }
    constant_time_eq(&actual, &expected)
}

/// Hash a share-link or file access password (`hashSharePassword`): random 16-byte salt,
/// scrypt N=16384 r=8 p=1, 32-byte key. Runs on the blocking pool (§7.6).
pub async fn hash_password(password: SecretString) -> AppResult<String> {
    let mut salt = [0u8; SCRYPT_SALT_LEN];
    rand::fill(&mut salt);
    tokio::task::spawn_blocking(move || scrypt_hash_with_salt(password.expose_secret(), &salt))
        .await
        .map_err(|_| CryptoError::TaskFailed)?
        .map_err(AppError::from)
}

/// Verify a password against a stored `scrypt:` hash (`verifySharePassword`). Runs on the
/// blocking pool (§7.6). `Ok(false)` for a wrong password or an unknown stored format.
pub async fn verify_password(password: SecretString, stored: String) -> AppResult<bool> {
    tokio::task::spawn_blocking(move || scrypt_verify(password.expose_secret(), &stored))
        .await
        .map_err(|_| AppError::from(CryptoError::TaskFailed))
}

/// Better-Auth `symmetricEncrypt` / `symmetricDecrypt` for OAuth tokens at rest.
///
/// Format: `hex(nonce24 ‖ XChaCha20-Poly1305 ciphertext ‖ tag16)` with
/// key = SHA-256(`BETTER_AUTH_SECRET`). Values written with a versioned secret config carry a
/// `$ba$<version>$` envelope; this deployment has a single secret, so the version is parsed and
/// ignored (`BETTER_AUTH_SECRETS` rotation is not supported).
pub mod better_auth {
    use chacha20poly1305::aead::Aead;
    use chacha20poly1305::{Key, KeyInit, XChaCha20Poly1305, XNonce};
    use secrecy::{ExposeSecret, SecretString};
    use sha2::{Digest, Sha256};

    use super::CryptoError;

    const NONCE_LEN: usize = 24;
    const TAG_LEN: usize = 16;
    const ENVELOPE_PREFIX: &str = "$ba$";

    fn cipher(secret: &SecretString) -> XChaCha20Poly1305 {
        let key: Key = Sha256::digest(secret.expose_secret().as_bytes());
        XChaCha20Poly1305::new(&key)
    }

    /// Encrypt with a given nonce; split out so tests can reproduce TS output byte for byte.
    pub(super) fn encrypt_with_nonce(
        secret: &SecretString,
        nonce: &XNonce,
        plaintext: &str,
    ) -> Result<String, CryptoError> {
        let sealed = cipher(secret)
            .encrypt(nonce, plaintext.as_bytes())
            .map_err(|_| CryptoError::Encrypt)?;
        let mut out = Vec::with_capacity(NONCE_LEN + sealed.len());
        out.extend_from_slice(nonce);
        out.extend_from_slice(&sealed);
        Ok(hex::encode(out))
    }

    /// Encrypt a token exactly like Better-Auth's `symmetricEncrypt` with a string key
    /// (bare hex, random nonce), so Next.js can still read what Rust writes.
    pub fn encrypt(secret: &SecretString, plaintext: &str) -> Result<String, CryptoError> {
        let mut nonce = [0u8; NONCE_LEN];
        rand::fill(&mut nonce);
        encrypt_with_nonce(secret, &XNonce::from(nonce), plaintext)
    }

    /// Strip a `$ba$<version>$` envelope (`parseEnvelope`); bare values pass through.
    fn strip_envelope(data: &str) -> &str {
        let Some(rest) = data.strip_prefix(ENVELOPE_PREFIX) else {
            return data;
        };
        match rest.split_once('$') {
            Some((version, ciphertext)) if version.parse::<u32>().is_ok() => ciphertext,
            _ => data,
        }
    }

    /// Decrypt a value written by Better-Auth (bare hex or `$ba$<v>$` enveloped).
    pub fn decrypt(secret: &SecretString, data: &str) -> Result<String, CryptoError> {
        let bytes = hex::decode(strip_envelope(data)).map_err(|_| CryptoError::MalformedCiphertext)?;
        if bytes.len() < NONCE_LEN + TAG_LEN {
            return Err(CryptoError::MalformedCiphertext);
        }
        let (nonce, sealed) = bytes.split_at(NONCE_LEN);
        let nonce = XNonce::try_from(nonce).map_err(|_| CryptoError::MalformedCiphertext)?;
        let plain = cipher(secret)
            .decrypt(&nonce, sealed)
            .map_err(|_| CryptoError::Decrypt)?;
        String::from_utf8(plain).map_err(|_| CryptoError::NotUtf8)
    }

    /// `isLikelyEncrypted` from Better-Auth's `oauth2/utils`: enveloped, or even-length hex.
    #[must_use]
    pub fn is_likely_encrypted(token: &str) -> bool {
        token.starts_with(ENVELOPE_PREFIX)
            || (!token.is_empty()
                && token.len().is_multiple_of(2)
                && token.bytes().all(|b| b.is_ascii_hexdigit()))
    }

    /// Read an `account.accessToken` / `refreshToken` column like `decryptOAuthToken`:
    /// values stored before encryption was enabled are returned as they are.
    pub fn decrypt_oauth_token(secret: &SecretString, stored: &str) -> Result<String, CryptoError> {
        if is_likely_encrypted(stored) {
            decrypt(secret, stored)
        } else {
            Ok(stored.to_owned())
        }
    }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        secret: String,
        session_cookies: Vec<SessionCookie>,
        share_tokens: Vec<ShareToken>,
        scrypt: Vec<ScryptCase>,
        grant_cookies: Vec<GrantCookie>,
        unlock_cookies: Vec<UnlockCookie>,
        otps: Vec<Otp>,
        oauth_tokens: Vec<OauthToken>,
    }

    #[derive(Deserialize)]
    struct SessionCookie {
        token: String,
        value: String,
    }

    #[derive(Deserialize)]
    struct ShareToken {
        nonce: String,
        token: String,
        hash: String,
    }

    #[derive(Deserialize)]
    struct ScryptCase {
        password: String,
        stored: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct GrantCookie {
        id: String,
        token: String,
        password_hash: Option<String>,
        name: String,
        value: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct UnlockCookie {
        id: String,
        access_password_hash: Option<String>,
        name: String,
        value: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Otp {
        link_id: String,
        code: String,
        hash: String,
    }

    #[derive(Deserialize)]
    struct OauthToken {
        plaintext: String,
        bare: String,
        enveloped: String,
    }

    fn fixture() -> (Fixture, SecretString) {
        let fixture: Fixture = serde_json::from_str(include_str!("../../../fixtures/crypto.json")).unwrap();
        let secret = SecretString::from(fixture.secret.clone());
        (fixture, secret)
    }

    #[test]
    fn session_cookies_match_better_call_both_ways() {
        let (fx, secret) = fixture();
        for case in &fx.session_cookies {
            assert_eq!(
                sign_session_cookie(&case.token, &secret),
                case.value,
                "{}",
                case.token
            );
            assert_eq!(
                verify_session_cookie(&case.value, &secret).as_deref(),
                Some(case.token.as_str())
            );
            let decoded = percent_decode_str(&case.value).decode_utf8().unwrap();
            assert_eq!(
                verify_session_cookie(&decoded, &secret).as_deref(),
                Some(case.token.as_str())
            );
        }
    }

    #[test]
    fn session_cookies_reject_tampering_and_wrong_shapes() {
        let (fx, secret) = fixture();
        let other = SecretString::from("another-secret-another-secret-another".to_owned());
        let good = &fx.session_cookies[0].value;
        assert_eq!(verify_session_cookie(good, &other), None);
        assert_eq!(verify_session_cookie(&good.replacen('Z', "Y", 1), &secret), None);
        for bad in [
            "",
            "no-dot",
            ".sig",
            "token.short=",
            "token.!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!=",
        ] {
            assert_eq!(verify_session_cookie(bad, &secret), None, "{bad}");
        }
    }

    #[test]
    fn share_tokens_match_typescript() {
        let (fx, secret) = fixture();
        for case in &fx.share_tokens {
            assert_eq!(share_token_from_nonce(&case.nonce, &secret), case.token);
            assert_eq!(hash_share_token(&case.token), case.hash);
        }
    }

    #[test]
    fn minted_tokens_are_consistent() {
        let (_, secret) = fixture();
        let minted = mint_share_token(&secret);
        assert_eq!(minted.token_nonce.len(), 32);
        let url_token = share_token_from_nonce(&minted.token_nonce, &secret);
        assert_eq!(hash_share_token(&url_token), minted.token_hash);
        assert_ne!(mint_share_token(&secret).token_nonce, minted.token_nonce);
    }

    #[test]
    fn grant_and_unlock_cookies_match_typescript() {
        let (fx, secret) = fixture();
        for case in &fx.grant_cookies {
            assert_eq!(grant_cookie_name(&case.id), case.name);
            let value = grant_cookie_value(&case.id, &case.token, case.password_hash.as_deref(), 7, &secret);
            assert!(value.starts_with("7."), "{value}");
            assert_ne!(value, case.value, "grants without an end are refused");
        }
        for case in &fx.unlock_cookies {
            assert_eq!(unlock_cookie_name(&case.id), case.name);
            let value = unlock_cookie_value(&case.id, case.access_password_hash.as_deref(), &secret);
            assert_eq!(value, case.value);
        }
    }

    #[test]
    fn otp_hashes_match_typescript() {
        let (fx, _) = fixture();
        for case in &fx.otps {
            assert_eq!(otp_hash(&case.link_id, &case.code), case.hash);
        }
    }

    #[test]
    fn constant_time_eq_compares_bytes_and_lengths() {
        assert!(constant_time_eq(b"bearer-secret", b"bearer-secret"));
        assert!(!constant_time_eq(b"bearer-secret", b"bearer-secreT"));
        assert!(!constant_time_eq(b"bearer-secret", b"bearer-secret-longer"));
        assert!(constant_time_eq(b"", b""));
    }

    #[tokio::test]
    async fn scrypt_hashes_match_typescript_both_ways() {
        let (fx, _) = fixture();
        for case in &fx.scrypt {
            let password = SecretString::from(case.password.clone());
            assert!(
                verify_password(password, case.stored.clone()).await.unwrap(),
                "{}",
                case.password
            );
            let wrong = SecretString::from(format!("{}?", case.password));
            assert!(!verify_password(wrong, case.stored.clone()).await.unwrap());

            let salt_b64 = case.stored.split(':').nth(1).unwrap();
            let salt = URL_SAFE_NO_PAD.decode(salt_b64).unwrap();
            assert_eq!(scrypt_hash_with_salt(&case.password, &salt).unwrap(), case.stored);
        }
    }

    #[tokio::test]
    async fn scrypt_round_trips_and_rejects_foreign_formats() {
        let stored = hash_password(SecretString::from("rust side".to_owned()))
            .await
            .unwrap();
        assert!(stored.starts_with("scrypt:"));
        assert!(
            verify_password(SecretString::from("rust side".to_owned()), stored)
                .await
                .unwrap()
        );
        for bad in [
            "",
            "scrypt",
            "scrypt::",
            "bcrypt:abc:def",
            "scrypt:abc:",
            "scrypt:!!!:###",
        ] {
            assert!(!scrypt_verify("rust side", bad), "{bad}");
        }
    }

    #[test]
    fn oauth_tokens_decrypt_and_reencrypt_byte_for_byte() {
        let (fx, secret) = fixture();
        for case in &fx.oauth_tokens {
            assert_eq!(better_auth::decrypt(&secret, &case.bare).unwrap(), case.plaintext);
            assert_eq!(
                better_auth::decrypt(&secret, &case.enveloped).unwrap(),
                case.plaintext
            );

            let bytes = hex::decode(&case.bare).unwrap();
            let nonce = chacha20poly1305::XNonce::try_from(&bytes[..24]).unwrap();
            let again = better_auth::encrypt_with_nonce(&secret, &nonce, &case.plaintext).unwrap();
            assert_eq!(again, case.bare);
        }
    }

    #[test]
    fn oauth_tokens_round_trip_and_fail_closed() {
        let (fx, secret) = fixture();
        let sealed = better_auth::encrypt(&secret, "ya29.rust").unwrap();
        assert_eq!(better_auth::decrypt(&secret, &sealed).unwrap(), "ya29.rust");
        assert_ne!(better_auth::encrypt(&secret, "ya29.rust").unwrap(), sealed);

        let other = SecretString::from("another-secret-another-secret-another".to_owned());
        assert!(matches!(
            better_auth::decrypt(&other, &fx.oauth_tokens[0].bare),
            Err(CryptoError::Decrypt)
        ));
        assert!(matches!(
            better_auth::decrypt(&secret, "abcd"),
            Err(CryptoError::MalformedCiphertext)
        ));
        assert!(matches!(
            better_auth::decrypt(&secret, "not hex at all"),
            Err(CryptoError::MalformedCiphertext)
        ));
    }

    #[test]
    fn plaintext_oauth_tokens_pass_through() {
        let (fx, secret) = fixture();
        assert_eq!(
            better_auth::decrypt_oauth_token(&secret, "ya29.plain-token").unwrap(),
            "ya29.plain-token"
        );
        assert_eq!(
            better_auth::decrypt_oauth_token(&secret, &fx.oauth_tokens[0].enveloped).unwrap(),
            fx.oauth_tokens[0].plaintext
        );
        assert!(!better_auth::is_likely_encrypted(""));
        assert!(better_auth::is_likely_encrypted("$ba$1$00"));
    }
}
