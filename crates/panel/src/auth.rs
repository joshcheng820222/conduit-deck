use chrono::{Duration, Utc};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};

use crate::db::Db;

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,
    pub exp: usize,
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).expect("OS CSPRNG unavailable");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_password(len: usize) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    let mut buf = vec![0u8; len];
    getrandom::getrandom(&mut buf).expect("OS CSPRNG unavailable");
    buf.iter()
        .map(|b| ALPHABET[(*b as usize) % ALPHABET.len()] as char)
        .collect()
}

/// Initialize single-admin credentials on first run and return the JWT signing secret.
pub async fn ensure_admin_initialized(
    db: &Db,
    env_password: Option<&str>,
) -> Result<String, Box<dyn std::error::Error>> {
    if let Some((_, secret)) = db.get_admin_settings().await? {
        return Ok(secret);
    }

    let (password, generated) = match env_password {
        Some(pw) => (pw.to_string(), false),
        None => (random_password(16), true),
    };

    let hash = bcrypt::hash(&password, 10)?;
    let jwt_secret = random_hex(32);
    db.insert_admin_settings(&hash, &jwt_secret).await?;

    if generated {
        tracing::warn!("============================================================");
        tracing::warn!("First-boot admin password generated: {}", password);
        tracing::warn!("Save it or set ADMIN_PASSWORD env before first boot.");
        tracing::warn!("============================================================");
    } else {
        tracing::info!("Admin password initialized from ADMIN_PASSWORD env.");
    }

    Ok(jwt_secret)
}

pub fn verify_password(password: &str, hash: &str) -> bool {
    bcrypt::verify(password, hash).unwrap_or(false)
}

pub fn hash_password(password: &str) -> Result<String, bcrypt::BcryptError> {
    bcrypt::hash(password, 10)
}

pub fn issue_jwt(secret: &str) -> Result<String, jsonwebtoken::errors::Error> {
    let exp = (Utc::now() + Duration::days(7)).timestamp() as usize;
    let claims = Claims {
        sub: "admin".to_string(),
        exp,
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
}

pub fn verify_jwt(secret: &str, token: &str) -> Result<Claims, jsonwebtoken::errors::Error> {
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )?;
    Ok(data.claims)
}
