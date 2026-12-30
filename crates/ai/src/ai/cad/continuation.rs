//! Provider-private material needed to replay a completed call, not a
//! credential or an authorization grant. Nothing is saved by the Host.

use std::collections::HashMap;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};

use super::input::{Message, Turn};
use super::{Access, Call, INVALID, INVALID_TURN, MAX_FIELD, Tool};
use crate::error::ApiResult;

impl Access {
    // Use structured fields so a separator in a model or call ID can never
    // move a value across a boundary. Connection kinds are immutable.
    fn context(&self, id: &str, name: Tool) -> Vec<u8> {
        json!([
            "prism3d.cad.continuation.v1",
            self.caller.profile(),
            self.provider,
            self.revision,
            self.model,
            id,
            name
        ])
        .to_string()
        .into_bytes()
    }

    pub(super) fn seal(&self, call: &Call, private: &Value) -> Result<String, &'static str> {
        let key = self.state.settings_key.as_ref().ok_or("no_settings_key")?;
        let bytes = private.to_string();
        if bytes.len() > MAX_FIELD {
            return Err(INVALID);
        }
        let sealed = key
            .seal_bytes(&self.context(&call.id, call.name), bytes.as_bytes())
            .ok_or("provider_error")?;
        Ok(STANDARD.encode(sealed))
    }

    pub(super) fn opened(&self, turn: &Turn) -> ApiResult<HashMap<String, Value>> {
        let mut opened = HashMap::new();
        for message in &turn.messages {
            let Message::Tool {
                id,
                name,
                continuation: Some(token),
                ..
            } = message
            else {
                continue;
            };
            let key = self.state.settings_key.as_ref().ok_or(INVALID_TURN)?;
            let sealed = STANDARD
                .decode(token)
                .map_err(|_invalid_base64| INVALID_TURN)?;
            let bytes = key
                .open_bytes(&self.context(id, *name), &sealed)
                .ok_or(INVALID_TURN)?;
            let data = serde_json::from_slice(&bytes).map_err(|_invalid_json| INVALID_TURN)?;
            opened.insert(id.clone(), data);
        }
        Ok(opened)
    }
}
