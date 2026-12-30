//! Reading browser cookies and setting the host's login and session cookies.

use chrono::Utc;
use http::{HeaderMap, header};

use crate::browser_sessions::{Issued, Mode};
use crate::cookie::LOGIN_SECONDS;

pub const SESSION_COOKIE: &str = "prism3d_session";
pub const LOGIN_COOKIE: &str = "prism3d_login";
pub(crate) const INVITE_RETURN_COOKIE: &str = "prism3d_invite_return";
pub(crate) const INVITE_RETURN_PATH: &str = "/login/invite/return";
pub const CEREMONY_COOKIE: &str = "prism3d_passkey";
pub const SETUP_COOKIE: &str = "prism3d_setup";

pub fn named_cookie(headers: &HeaderMap, cookie_name: &str) -> Option<String> {
    unique_cookie(headers, cookie_name)
        .ok()
        .flatten()
        .map(str::to_owned)
}

#[derive(Debug)]
pub(crate) struct AmbiguousCookie;

/// A caller about to set a new cookie must distinguish absence from
/// ambiguity. Never replace a session just because its header was unreadable.
pub(crate) fn unique_cookie<'a>(
    headers: &'a HeaderMap,
    cookie_name: &str,
) -> Result<Option<&'a str>, AmbiguousCookie> {
    let mut found = None;
    for value in headers.get_all(header::COOKIE) {
        // An unreadable field may hide a second credential.
        let Ok(header) = value.to_str() else {
            return Err(AmbiguousCookie);
        };
        for part in header.split(';') {
            let Some((name, value)) = part.trim().split_once('=') else {
                continue;
            };
            // Neither wire order nor the browser's Path sorting can decide
            // which of two credentials is authoritative.
            if name == cookie_name && found.replace(value).is_some() {
                return Err(AmbiguousCookie);
            }
        }
    }
    Ok(found)
}

pub fn set_login(value: &str, public_url: &str) -> String {
    let same_site = if public_url.starts_with("https://") {
        "; Secure; SameSite=None"
    } else {
        "; SameSite=Lax"
    };
    format!("{LOGIN_COOKIE}={value}; HttpOnly; Path=/; Max-Age={LOGIN_SECONDS}{same_site}")
}

pub(crate) fn invite_return(value: Option<&str>, public_url: &str) -> String {
    let age = if value.is_some() { LOGIN_SECONDS } else { 0 };
    format!(
        "{INVITE_RETURN_COOKIE}={}; HttpOnly; SameSite=Lax; Path={INVITE_RETURN_PATH}; Max-Age={age}{}",
        value.unwrap_or_default(),
        secure(public_url)
    )
}

pub(crate) fn set_session(issued: &Issued, public_url: &str) -> String {
    let max_age = match issued.record.mode {
        Mode::Personal => Some((issued.record.deadline() - Utc::now()).num_seconds().max(0)),
        Mode::Shared => None,
    };
    session_header(&issued.secret.to_cookie(), public_url, max_age)
}

fn session_header(value: &str, public_url: &str, max_age: Option<i64>) -> String {
    let age = max_age.map_or_else(String::new, |seconds| format!("; Max-Age={seconds}"));
    format!(
        "{SESSION_COOKIE}={value}; HttpOnly; SameSite=Lax; Path=/{age}{}",
        secure(public_url)
    )
}

pub fn clear_session(public_url: &str) -> String {
    format!(
        "{SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{}",
        secure(public_url)
    )
}

/// Passkey state is scoped to the ceremony endpoints, including when it is cleared.
pub fn ceremony_cookie(value: Option<&str>, public_url: &str) -> String {
    passkey_state(CEREMONY_COOKIE, "/login/passkey", value, public_url)
}

pub(crate) fn setup_cookie(value: Option<&str>, public_url: &str) -> String {
    passkey_state(SETUP_COOKIE, "/login/passkey/setup", value, public_url)
}

fn passkey_state(name: &str, path: &str, value: Option<&str>, public_url: &str) -> String {
    let age = if value.is_some() { LOGIN_SECONDS } else { 0 };
    format!(
        "{name}={}; HttpOnly; SameSite=Strict; Path={path}; Max-Age={age}{}",
        value.unwrap_or_default(),
        secure(public_url)
    )
}

fn secure(public_url: &str) -> &'static str {
    if public_url.starts_with("https://") {
        "; Secure"
    } else {
        ""
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_must_be_unique_even_across_cookie_headers() {
        for name in [
            SESSION_COOKIE,
            LOGIN_COOKIE,
            CEREMONY_COOKIE,
            SETUP_COOKIE,
            INVITE_RETURN_COOKIE,
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(
                header::COOKIE,
                format!("{name}=a; {name}=b").parse().unwrap(),
            );
            assert_eq!(named_cookie(&headers, name), None);
            headers.insert(header::COOKIE, format!("{name}=a").parse().unwrap());
            headers.append(header::COOKIE, format!("{name}=a").parse().unwrap());
            assert_eq!(named_cookie(&headers, name), None);
        }
    }

    #[test]
    fn cookie_skips_a_part_without_equals() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            "a; prism3d_session=abc".parse().expect("cookie"),
        );
        assert_eq!(
            named_cookie(&headers, SESSION_COOKIE).as_deref(),
            Some("abc")
        );
    }

    #[test]
    fn an_unreadable_field_cannot_hide_a_duplicate_cookie() {
        let mut headers = HeaderMap::new();
        headers.append(
            header::COOKIE,
            "other=x; prism3d_login=a=b".parse().unwrap(),
        );
        assert_eq!(named_cookie(&headers, LOGIN_COOKIE).as_deref(), Some("a=b"));
        headers.append(
            header::COOKIE,
            http::HeaderValue::from_bytes(b"prism3d_login=\xff").unwrap(),
        );
        assert_eq!(named_cookie(&headers, LOGIN_COOKIE), None);
    }

    #[test]
    fn enrollment_state_is_cleared_on_the_same_path() {
        for (origin, suffix) in [
            ("https://workshop.example", "; Secure"),
            ("http://localhost:8080", ""),
        ] {
            for (value, age) in [(Some("abc"), 300), (None, 0)] {
                assert_eq!(
                    invite_return(value, origin),
                    format!(
                        "prism3d_invite_return={}; HttpOnly; SameSite=Lax; Path=/login/invite/return; Max-Age={age}{suffix}",
                        value.unwrap_or_default()
                    )
                );
                assert_eq!(
                    setup_cookie(value, origin),
                    format!(
                        "prism3d_setup={}; HttpOnly; SameSite=Strict; Path=/login/passkey/setup; Max-Age={age}{suffix}",
                        value.unwrap_or_default()
                    )
                );
                assert_eq!(
                    ceremony_cookie(value, origin),
                    format!(
                        "prism3d_passkey={}; HttpOnly; SameSite=Strict; Path=/login/passkey; Max-Age={age}{suffix}",
                        value.unwrap_or_default()
                    )
                );
            }
        }
    }

    #[test]
    fn login_and_session_attributes_match_the_public_origin() {
        let https = "https://workshop.example";
        let http = "http://localhost:8080";
        assert_eq!(
            set_login("abc", https),
            "prism3d_login=abc; HttpOnly; Path=/; Max-Age=300; Secure; SameSite=None"
        );
        assert_eq!(
            set_login("abc", http),
            "prism3d_login=abc; HttpOnly; Path=/; Max-Age=300; SameSite=Lax"
        );
        for (origin, suffix) in [(https, "; Secure"), (http, "")] {
            assert_eq!(
                session_header("abc", origin, Some(1209600)),
                format!(
                    "prism3d_session=abc; HttpOnly; SameSite=Lax; Path=/; Max-Age=1209600{suffix}"
                )
            );
            assert_eq!(
                session_header("abc", origin, None),
                format!("prism3d_session=abc; HttpOnly; SameSite=Lax; Path=/{suffix}")
            );
            assert_eq!(
                clear_session(origin),
                format!("prism3d_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{suffix}")
            );
        }
    }
}
