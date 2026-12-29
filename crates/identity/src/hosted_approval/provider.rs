use serde::{Deserialize, Serialize};

/// Upstream methods supported by optional Prism3D Identity.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostedProvider {
    Google,
    Github,
}

impl HostedProvider {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Github => "github",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "google" => Some(Self::Google),
            "github" => Some(Self::Github),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::HostedProvider;

    #[test]
    fn provider_labels_have_one_wire_and_storage_spelling() {
        for provider in [HostedProvider::Google, HostedProvider::Github] {
            let wire = serde_json::to_value(provider).unwrap();
            assert_eq!(wire.as_str(), Some(provider.as_str()));
            assert_eq!(HostedProvider::parse(provider.as_str()), Some(provider));
        }
        assert_eq!(HostedProvider::parse("not-a-provider"), None);
    }
}
