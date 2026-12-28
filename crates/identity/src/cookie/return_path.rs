//! A return address crosses the proxy, the login form and possibly a provider.
//! Validate decoded forms but never use them in place of the original bookmark.

use std::borrow::Cow;

/// Return an origin-relative path and query, or the signed-in home.
#[must_use]
pub fn safe_next(value: Option<&str>) -> String {
    value
        .filter(|address| safe(address))
        .unwrap_or("/")
        .to_owned()
}

fn safe(address: &str) -> bool {
    if address.contains('#') || address.parse::<http::uri::PathAndQuery>().is_err() {
        return false;
    }
    if address.split('%').skip(1).any(|suffix| {
        !suffix
            .as_bytes()
            .get(..2)
            .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }) {
        return false;
    }

    // Bound the work on nested escapes. An unresolved layer is not a destination.
    const MAX_DECODINGS: usize = 4;
    let mut layer = Cow::Borrowed(address);
    for _ in 0..=MAX_DECODINGS {
        if layer.contains('\\') || layer.chars().any(char::is_control) {
            return false;
        }
        let (path, query) = layer.split_once('?').unwrap_or((&layer, ""));
        if !local_path(path) || sensitive_query(query) {
            return false;
        }
        match urlencoding::decode(&layer) {
            Ok(decoded) if decoded == layer => return true,
            Ok(decoded) => layer = Cow::Owned(decoded.into_owned()),
            Err(_invalid_utf8) => return false,
        }
    }
    false
}

fn local_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !matches!(
            path.split('/')
                .nth(1)
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str(),
            "login" | "logout" | "api" | "overlay"
        )
        && !path.split('/').any(|part| part == "." || part == "..")
}

fn sensitive_query(query: &str) -> bool {
    query.split('&').any(|pair| {
        let name = pair.split_once('=').map_or(pair, |(name, _)| name);
        matches!(
            name.to_ascii_lowercase().as_str(),
            "code"
                | "token"
                | "access_token"
                | "id_token"
                | "refresh_token"
                | "secret"
                | "client_secret"
                | "password"
                | "api_key"
                | "session"
                | "state"
        )
    })
}
