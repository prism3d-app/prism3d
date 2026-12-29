use prism3d_identity::error::ApiError;
use reqwest::Url;
use serde::Deserialize;

// Bound a directory label and a public web address, not the amount of data a site serves.
const MAX_NAME_CHARS: usize = 120;
const MAX_HOMEPAGE_BYTES: usize = 2048;
const INVALID_NAME: ApiError = ApiError::CodedRefusal {
    code: "store_name_invalid",
    reason: "Enter a store name of up to 120 characters.",
};
const INVALID_HOMEPAGE: ApiError = ApiError::CodedRefusal {
    code: "store_homepage_invalid",
    reason: "Enter an HTTP or HTTPS homepage without sign-in details.",
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Input {
    name: String,
    homepage: Option<String>,
}

pub(super) struct Fields {
    pub name: String,
    pub name_key: String,
    pub homepage: Option<String>,
    pub homepage_host: Option<String>,
}

impl TryFrom<Input> for Fields {
    type Error = ApiError;

    fn try_from(input: Input) -> Result<Self, Self::Error> {
        let name = input.name.trim();
        if name.is_empty()
            || name.chars().count() > MAX_NAME_CHARS
            || name.chars().any(char::is_control)
        {
            return Err(INVALID_NAME);
        }
        let homepage = input
            .homepage
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(parse_homepage)
            .transpose()?;
        Ok(Self {
            name: name.to_owned(),
            name_key: name
                .chars()
                .filter(|c| !c.is_whitespace() && !c.is_ascii_punctuation())
                .flat_map(char::to_lowercase)
                .collect::<String>(),
            homepage_host: homepage.as_ref().and_then(host_key).map(str::to_owned),
            homepage: homepage.map(Into::into),
        })
    }
}

impl Fields {
    pub fn matches_homepage(&self, candidate: Option<&str>) -> bool {
        let url = candidate.and_then(|value| Url::parse(value).ok());
        self.homepage_host
            .as_deref()
            .is_some_and(|host| url.as_ref().and_then(host_key) == Some(host))
    }
}

fn host_key(url: &Url) -> Option<&str> {
    let host = url.host_str()?.trim_end_matches('.');
    Some(host.strip_prefix("www.").unwrap_or(host))
}

fn parse_homepage(value: &str) -> Result<Url, ApiError> {
    // Parse syntax only; never resolve the hostname or make an HTTP request.
    if !valid_homepage_input(value) {
        return Err(INVALID_HOMEPAGE);
    }
    let Ok(url) = Url::parse(value) else {
        return Err(INVALID_HOMEPAGE);
    };
    if !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.as_str().len() > MAX_HOMEPAGE_BYTES
    {
        return Err(INVALID_HOMEPAGE);
    }
    Ok(url)
}

fn valid_homepage_input(value: &str) -> bool {
    value.len() <= MAX_HOMEPAGE_BYTES
        && !value.chars().any(char::is_control)
        && value.split_once("://").is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        })
}
