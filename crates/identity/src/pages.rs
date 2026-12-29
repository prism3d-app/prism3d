//! Sign-in HTML for hosts with and without a web build.
use uuid::Uuid;

use crate::Product;

/// What the person is signing in to reach.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reason {
    Filament,
    PrintQueue,
    Library,
    Cad,
    Slicer,
    Workspace,
    Workshop,
}

impl Reason {
    /// Filament has no workshop around it, so it never names a workshop destination.
    fn of(next: &str, product: Product) -> Self {
        if matches!(product, Product::Filament) {
            return Self::Filament;
        }
        let path = next.split(['?', '#']).next().unwrap_or_default();
        match path {
            "/workspace"
            | "/workspace/library"
            | "/workspace/discover"
            | "/workspace/library/import" => Self::Library,
            "/printers/queue" | "/printers/queue/uploads"
                if matches!(product, Product::Prism3D) =>
            {
                Self::PrintQueue
            }
            "/workspace/cad" => Self::Cad,
            "/workspace/slicer" => Self::Slicer,
            _ if detail(path, "/workspace/library/projects/") => Self::Library,
            _ if matches!(product, Product::Prism3D) && upload_detail(path) => Self::PrintQueue,
            _ if matches!(product, Product::Workspace) => Self::Workspace,
            _ => Self::Workshop,
        }
    }

    // The fallback uses only fixed content, never the caller's return address.
    fn intro(self) -> &'static str {
        match self {
            Self::Filament => "Sign in to Filament.",
            Self::PrintQueue => "Print queue requires sign-in.",
            Self::Library => "Library requires sign-in.",
            Self::Cad => "CAD requires sign-in.",
            Self::Slicer => "Slicer requires sign-in.",
            Self::Workspace => "Sign in to Workspace.",
            Self::Workshop => "Sign in to the workshop.",
        }
    }
}

fn detail(path: &str, prefix: &str) -> bool {
    path.strip_prefix(prefix)
        .is_some_and(|id| !id.is_empty() && !id.contains('/'))
}

fn upload_detail(path: &str) -> bool {
    path.strip_prefix("/printers/queue/uploads/")
        .and_then(|id| urlencoding::decode(id).ok())
        .is_some_and(|id| Uuid::parse_str(&id).is_ok())
}

/// The web app replaces the initial content of #root. A failed script download
/// should leave a useful sign-in page rather than an empty document.
pub fn login_shell(index: &str, next: &str, product: Product) -> String {
    let root = r#"<div id="root">"#;
    let intro = Reason::of(next, product).intro();
    let fallback = format!(
        r#"{root}<div class="gate"><main class="gate-card">
        <h1>Sign in</h1><p>{intro}</p>
        <p>If the sign-in options don't appear, reload this page with JavaScript enabled.</p>
        </main></div>"#
    );
    index.replacen(root, &fallback, 1)
}

pub fn login_page(
    providers: &[(Uuid, String)],
    error: Option<&str>,
    next: &str,
    product: Product,
) -> String {
    let intro = Reason::of(next, product).intro();
    let brand = product.name();
    let next = urlencoding::encode(next);
    let message = match error {
        Some("denied") => "<p class=\"error\">The provider did not sign you in.</p>",
        Some("unavailable") => "<p class=\"error\">The provider could not be reached.</p>",
        Some("unknown") => {
            "<p class=\"error\">That account is not recognized. Ask an Admin for an \
             invite code, and enter it in the web app.</p>"
        }
        Some("setup") => {
            "<p class=\"error\">No one has signed in yet. Signing in with the setup \
             code needs the web app, and this server was started without it.</p>"
        }
        _ => "",
    };
    let links = if error == Some("setup") {
        String::new()
    } else if providers.is_empty() {
        "<p>No identity providers are enabled.</p>".to_string()
    } else {
        providers
            .iter()
            .map(|(id, name)| {
                format!(
                    "<a href=\"/login/start?provider={id}&next={next}\">{name}</a>",
                    name = escape(name)
                )
            })
            .collect::<Vec<_>>()
            .join("")
    };
    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · {brand}</title>
<style>
  :root {{ color-scheme: light dark; }}
  body {{ margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px/1.45 ui-sans-serif, system-ui, sans-serif; background: #f3f0e8; color: #1d1a16; }}
  main {{ width: min(24rem, calc(100% - 2rem)); }}
  h1 {{ font-size: 1.5rem; font-weight: 650; margin: 0 0 0.35rem; }}
  .lede {{ margin: 0 0 1.25rem; color: #5e584e; }}
  a {{ display: block; margin: 0.5rem 0; padding: 0.75rem 1rem; border-radius: 0.7rem;
    background: #1d1a16; color: #f7f4ee; text-align: center; text-decoration: none; }}
  .error {{ margin: 0 0 1rem; color: #8d2f2a; }}
  @media (prefers-color-scheme: dark) {{
    body {{ background: #161411; color: #f3f0e8; }}
    .lede {{ color: #b7b0a4; }}
    .error {{ color: #ffb4ab; }}
    a {{ background: #f3f0e8; color: #161411; }}
  }}
</style>
</head>
<body>
<main>
  <h1>{brand}</h1>
  <p class="lede">{intro}</p>
  {message}
  {links}
</main>
</body>
</html>"#
    )
}

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_filament_login_never_promises_workshop_destinations() {
        for next in [
            "/workspace",
            "/workspace/discover",
            "/workspace/library",
            "/printers/queue/uploads",
            "/",
        ] {
            assert_eq!(Reason::of(next, Product::Filament), Reason::Filament);
        }
    }

    #[test]
    fn names_the_library_for_its_overview_discover_import_and_detail() {
        for next in [
            "/workspace",
            "/workspace/library",
            "/workspace/discover?q=bench",
            "/workspace/library/import?source=listing",
            "/workspace/library/projects/d4464fe5-f670-41c5-a3a0-becd71e938ff#files",
        ] {
            assert_eq!(
                Reason::of(next, Product::Prism3D),
                Reason::Library,
                "{next}"
            );
        }
    }

    #[test]
    fn names_the_print_queue_for_its_overview_and_upload_bookmarks() {
        for next in [
            "/printers/queue",
            "/printers/queue/uploads?from=bookmark",
            "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938f%66?from=bookmark",
        ] {
            assert_eq!(
                Reason::of(next, Product::Prism3D),
                Reason::PrintQueue,
                "{next}"
            );
        }
    }

    #[test]
    fn standalone_workspace_sign_in_does_not_offer_print_queue() {
        assert_eq!(
            Reason::of("/workspace/library", Product::Workspace).intro(),
            "Library requires sign-in."
        );
        for path in [
            "/printers/queue",
            "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
        ] {
            assert_eq!(
                Reason::of(path, Product::Workspace).intro(),
                "Sign in to Workspace."
            );
        }
        let page = login_page(&[], None, "/", Product::Workspace);
        assert!(page.contains("<title>Sign in · Workspace by Prism3D</title>"));
    }

    #[test]
    fn names_the_workspace_editors() {
        assert_eq!(
            Reason::of("/workspace/cad?from=bookmark", Product::Prism3D),
            Reason::Cad
        );
        assert_eq!(
            Reason::of("/workspace/slicer?from=bookmark", Product::Prism3D),
            Reason::Slicer
        );
    }

    #[test]
    fn unserved_paths_do_not_claim_to_be_protected_destinations() {
        for next in [
            "/projects",
            "/projects/workspace",
            "/library",
            "/workspace/cad/more",
            "/workspace/designs?add=clip",
            "/workspace/slicer/more",
            "/workspace/library/projects/",
            "/workspace/uploads",
            "/workspace/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff",
            "/printers/queue/uploads/",
            "/printers/queue/uploads/not-a-uuid",
            "/printers/queue/uploads/d4464fe5-f670-41c5-a3a0-becd71e938ff/extra",
            "/printers/queue/uploads-more",
        ] {
            assert_eq!(
                Reason::of(next, Product::Prism3D),
                Reason::Workshop,
                "{next}"
            );
        }
    }
}
