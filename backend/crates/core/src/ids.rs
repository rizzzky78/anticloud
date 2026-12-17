//! The only id constructors (R1.3, decision D8).
//!
//! Prisma generated ids client-side (`@default(cuid())`, `@default(uuid())`), so the columns have
//! no database default and every Rust `INSERT` must supply one. New rows get **cuid2** for cuid
//! models (cuid1 is deprecated, and nothing validates the cuid format) and **uuid v4** for `File`,
//! matching Prisma's lowercase hyphenated `uuid()` text.

/// A new cuid2 id (24 lowercase alphanumerics, starting with a letter) for every model except
/// `File`.
#[must_use]
pub fn new_cuid() -> String {
    cuid::cuid2()
}

/// A new uuid v4 id in lowercase hyphenated text form, for `File` rows only.
#[must_use]
pub fn new_uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuid_is_24_lowercase_alphanumerics_starting_with_a_letter() {
        for _ in 0..1000 {
            let id = new_cuid();
            assert_eq!(id.len(), 24, "{id}");
            assert!(id.starts_with(|c: char| c.is_ascii_lowercase()), "{id}");
            assert!(
                id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
                "{id}"
            );
        }
    }

    #[test]
    fn uuid_is_lowercase_hyphenated_v4() {
        let id = new_uuid();
        let parsed = uuid::Uuid::parse_str(&id).unwrap();
        assert_eq!(parsed.get_version_num(), 4);
        assert_eq!(id, id.to_lowercase());
        assert_eq!(id.len(), 36);
    }
}
