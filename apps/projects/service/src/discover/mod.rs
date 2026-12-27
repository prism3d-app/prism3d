pub(crate) mod communities;
mod http;
mod provider;
mod store;

pub(crate) use http::routes;
pub(crate) use provider::brave_preview_url;
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) use store::has_credentials;

fn valid_key(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && value.bytes().all(|b| b.is_ascii_graphic())
}
