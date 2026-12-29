//! Local profile enrollment, sign-in cookies and the identity a host forwards after admission.
//! Only the sign-in host uses the profile store. A bundled service consumes the
//! forwarded identity, not the host's cookies, credentials or database tables.

mod app;
pub mod bootstrap;
pub mod browser_sessions;
pub mod cookie;
pub mod cookie_headers;
mod database;
pub mod device_codes;
pub mod hosted_approval;
pub mod ingress;
mod pages;
pub mod profiles;
pub mod sign_in;

pub use app::{AppState as Host, Product};
pub use prism3d_http as error;
pub use sign_in::{Provider, Secrets, public_origin, read_providers, read_providers_file};

use http::{HeaderMap, HeaderValue};
use uuid::Uuid;

#[derive(Debug, thiserror::Error)]
pub enum PermissionError {
    #[error("this profile is not authorized")]
    Denied,
    #[error("the profile or workshop changed; review it again")]
    Conflict,
    #[error("keep at least one Admin who can sign in")]
    LastAdmin,
    #[error("workshop permissions unavailable")]
    Database(#[from] sqlx::Error),
}

const ROLE: &str = "x-prism3d-role";
const PROFILE: &str = "x-prism3d-profile";

/// These headers are not credentials. Only read them behind a proxy that removes
/// client-supplied values and forwards the session check's decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardedIdentity {
    User(Uuid),
    Admin(Uuid),
}

impl ForwardedIdentity {
    /// The verified profile, independent of its role.
    #[must_use]
    pub fn profile(self) -> Uuid {
        match self {
            Self::User(id) | Self::Admin(id) => id,
        }
    }

    /// Create a fresh set of identity headers, never copying the browser's headers.
    pub fn headers(self) -> HeaderMap {
        let role = match self {
            Self::User(_) => "user",
            Self::Admin(_) => "admin",
        };
        let mut headers = HeaderMap::new();
        headers.insert(ROLE, HeaderValue::from_static(role));
        headers.insert(
            PROFILE,
            self.profile()
                .to_string()
                .parse()
                .expect("UUID is a header value"),
        );
        headers
    }

    /// Require exactly one verified role and profile, even for read-only access.
    pub fn from_headers(headers: &HeaderMap) -> Option<Self> {
        let profile = Uuid::parse_str(one(headers, PROFILE)?).ok()?;
        match one(headers, ROLE)? {
            "user" => Some(Self::User(profile)),
            "admin" => Some(Self::Admin(profile)),
            _ => None,
        }
    }
}

/// An editor may still be open after the session switched accounts. This
/// precondition can only refuse a request, never select the acting profile.
pub fn matches_profile(headers: &HeaderMap, verified: Uuid) -> bool {
    const EXPECTED: &str = "x-filament-if-profile";
    !headers.contains_key(EXPECTED)
        || one(headers, EXPECTED).is_some_and(|id| id == verified.to_string())
}

fn one<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admission_rejects_unknown_missing_and_ambiguous_identity() {
        let caller = ForwardedIdentity::Admin(Uuid::from_u128(42));
        for role in ["guest", "member", "owner", "Admin", "admin,user"] {
            let mut headers = caller.headers();
            headers.insert(ROLE, HeaderValue::from_static(role));
            assert_eq!(ForwardedIdentity::from_headers(&headers), None);
        }
        for name in [ROLE, PROFILE] {
            let mut headers = caller.headers();
            headers.append(name, headers[name].clone());
            assert_eq!(ForwardedIdentity::from_headers(&headers), None);
            headers.remove(name);
            assert_eq!(ForwardedIdentity::from_headers(&headers), None);
        }
        let mut headers = HeaderMap::new();
        headers.insert(ROLE, HeaderValue::from_static("guest"));
        assert_eq!(ForwardedIdentity::from_headers(&headers), None);
    }

    #[test]
    fn admission_round_trips_only_the_role_and_verified_profile() {
        let id = Uuid::from_u128(42);
        for (caller, role) in [
            (ForwardedIdentity::User(id), "user"),
            (ForwardedIdentity::Admin(id), "admin"),
        ] {
            let headers = caller.headers();
            assert_eq!(headers[ROLE], role);
            assert_eq!(headers[PROFILE], id.to_string());
            assert_eq!(ForwardedIdentity::from_headers(&headers), Some(caller));
            assert_eq!(headers.len(), 2);
        }
    }
}
