const OWNER: &str = "prism3d-app";

// Only this immutable release matrix predates the rename. Its original
// locations are evidence, never network destinations or release notes links.
pub(super) fn publisher(tag: &str) -> &'static str {
    match tag {
        "v2026.12.0-alpha.1" => "burdick-dev",
        _ => OWNER,
    }
}

pub(super) fn workspace_image(version: &str) -> &'static str {
    // Use the Workshop version, not the matrix tag: it may be carried forward.
    match version {
        "2026.12.0-alpha.1" | "2026.12.0-alpha.2" => "prism3d-projects",
        _ => "prism3d-workspace",
    }
}

pub(super) fn download(owner: &str, version: &str, name: &str) -> String {
    format!("https://github.com/{owner}/prism3d/releases/download/v{version}/{name}")
}

pub(super) fn notes(version: &str) -> String {
    format!("https://github.com/{OWNER}/prism3d/releases/tag/v{version}")
}
