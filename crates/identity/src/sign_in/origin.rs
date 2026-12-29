//! Exact browser-origin checks against deployment configuration, never Host.

use axum::http::{HeaderMap, HeaderName, header};

pub(super) fn same_origin(public_url: &str, headers: &HeaderMap) -> bool {
    let Ok(expected) = url::Url::parse(public_url) else {
        return false;
    };
    header_is(
        headers,
        header::ORIGIN,
        &expected.origin().ascii_serialization(),
    )
}

pub(super) fn header_is(headers: &HeaderMap, name: HeaderName, expected: &str) -> bool {
    let all = headers.get_all(name);
    let mut values = all.iter();
    values.next().is_some_and(|value| value == expected) && values.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_one_exact_browser_origin() {
        let public = "https://workshop.example:443";
        let mut headers = HeaderMap::new();
        assert!(!same_origin(public, &headers));
        headers.insert(
            header::ORIGIN,
            "https://other.workshop.example".parse().unwrap(),
        );
        assert!(!same_origin(public, &headers));
        headers.insert(header::ORIGIN, "https://workshop.example".parse().unwrap());
        assert!(same_origin(public, &headers));
        assert!(!same_origin("invalid", &headers));
        headers.append(header::ORIGIN, "https://workshop.example".parse().unwrap());
        assert!(!same_origin(public, &headers));
    }
}
