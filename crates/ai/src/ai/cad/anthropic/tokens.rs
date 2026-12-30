use serde::Deserialize;

use super::{INVALID, Usage};

#[derive(Default, Deserialize)]
pub(super) struct Tokens {
    input_tokens: Option<u64>,
    #[serde(rename = "cache_read_input_tokens")]
    read: Option<u64>,
    #[serde(rename = "cache_creation_input_tokens")]
    created: Option<u64>,
    pub(super) output_tokens: Option<u64>,
}

impl Tokens {
    // Counts are cumulative. A later delta can omit an unchanged field.
    pub(super) fn update(&mut self, last: Self) -> Result<(), &'static str> {
        self.input_tokens = last.input_tokens.or(self.input_tokens);
        self.read = last.read.or(self.read);
        self.created = last.created.or(self.created);
        self.output_tokens = last.output_tokens.or(self.output_tokens);
        self.input().ok_or(INVALID)?;
        Ok(())
    }

    fn input(&self) -> Option<u64> {
        self.input_tokens
            .unwrap_or_default()
            .checked_add(self.read.unwrap_or_default())?
            .checked_add(self.created.unwrap_or_default())
    }

    pub(super) fn total(&self) -> Option<Usage> {
        self.input_tokens?;
        Some(Usage {
            input_tokens: self.input()?,
            output_tokens: self.output_tokens?,
        })
    }
}
