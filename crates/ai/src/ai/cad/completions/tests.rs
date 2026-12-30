use serde_json::{Value, json};

use super::{Call, Completions, Update, Usage};
use crate::ai::cad::Tool;

fn chunk(delta: Value, finish: Option<&str>) -> String {
    json!({"choices":[{"index":0, "delta":delta, "finish_reason":finish}]}).to_string()
}

fn proposal(arguments: &str) -> Value {
    json!({
        "index":0, "id":"call_7", "type":"function",
        "function":{"name":"cad_command", "arguments":arguments}
    })
}

fn call(part: Value, finish: Option<&str>) -> String {
    chunk(json!({"tool_calls":[part]}), finish)
}

fn text(text: &str) -> Result<Option<Update>, &'static str> {
    Ok(Some(Update::Text { text: text.into() }))
}

#[test]
fn only_visible_content_streams_including_the_last_token_and_spaces() {
    let mut stream = Completions::default();
    let role = json!({
        "role":"assistant","content":"","refusal":null,
        "tool_calls":null,"reasoning_content":"private"
    });
    assert_eq!(stream.accept(&chunk(role, None)), Ok(None));
    let thought = json!({"content":null,"reasoning":"private","tool_calls":[]});
    assert_eq!(stream.accept(&chunk(thought, None)), Ok(None));
    for token in ["8", " "] {
        let delta = json!({"content":token, "thinking":"private"});
        assert_eq!(stream.accept(&chunk(delta, None)), text(token));
    }
    let last = json!({
        "choices":[{"index":0, "delta":{"content":"mm"}, "finish_reason":"stop"}],
        "usage":{"prompt_tokens":10, "completion_tokens":3, "total_tokens":13},
        "system_fingerprint":"private"
    });
    assert_eq!(stream.accept(&last.to_string()), text("mm"));
    assert_eq!(
        stream.accept("[DONE]"),
        Ok(Some(Update::Done {
            call: None,
            usage: Some(Usage {
                input_tokens: 10,
                output_tokens: 3
            })
        }))
    );
    assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
}

#[test]
fn fragmented_call_waits_for_both_finish_and_terminator_across_a_usage_trailer() {
    let mut stream = Completions::default();
    let start = json!({
        "content":"Checking",
        "tool_calls":[{"index":0,"type":"function","id":"call_7",
            "function":{"name":"cad_mea", "arguments":""}}]
    });
    assert_eq!(stream.accept(&chunk(start, None)), text("Checking"));
    let first = json!({"index":0,"function":{"name":"sure","arguments":"{\"point\":[1,-2,"}});
    let last = json!({"index":0,"function":{"arguments":"0.5],\"units\":\"mm\",\"flag\":true,\"hint\":null}"}});
    assert_eq!(stream.accept(&call(first, None)), Ok(None));
    assert_eq!(stream.accept(&call(last, None)), Ok(None));
    assert_eq!(
        stream.accept(&chunk(json!({}), Some("tool_calls"))),
        Ok(None)
    );
    let usage = json!({"choices":[], "usage":{
        "prompt_tokens":19, "completion_tokens":7, "completion_tokens_details":{"reasoning_tokens":4}
    }});
    assert_eq!(stream.accept(&usage.to_string()), Ok(None));
    assert_eq!(
        stream.accept("[DONE]"),
        Ok(Some(Update::Done {
            call: Some(Call {
                continuation: None,
                id: "call_7".into(),
                name: Tool::Measure,
                arguments: [
                    ("point".into(), json!([1, -2, 0.5])),
                    ("units".into(), json!("mm")),
                    ("flag".into(), json!(true)),
                    ("hint".into(), Value::Null),
                ]
                .into_iter()
                .collect(),
            }),
            usage: Some(Usage {
                input_tokens: 19,
                output_tokens: 7
            }),
        }))
    );
}

#[test]
fn a_complete_call_can_arrive_with_its_finish_and_without_usage_or_text() {
    for (name, tool) in [("cad_command", Tool::Command), ("cad_view", Tool::View)] {
        let mut stream = Completions::default();
        let mut part = proposal("{}");
        part["function"]["name"] = json!(name);
        assert_eq!(stream.accept(&call(part, Some("tool_calls"))), Ok(None));
        assert_eq!(
            stream.accept("[DONE]"),
            Ok(Some(Update::Done {
                call: Some(Call {
                    continuation: None,
                    id: "call_7".into(),
                    name: tool,
                    arguments: Default::default()
                }),
                usage: None
            }))
        );
    }
}

#[test]
fn a_terminator_cannot_replace_a_missing_or_mismatched_finish() {
    let mut stream = Completions::default();
    assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
    for finish in [None, Some("stop"), Some("unknown")] {
        let mut stream = Completions::default();
        assert_eq!(stream.accept(&call(proposal("{}"), None)), Ok(None));
        if let Some(reason) = finish {
            assert_eq!(
                stream.accept(&chunk(json!({}), Some(reason))),
                Err("unreadable_answer")
            );
        }
        assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
    }
}

#[test]
fn a_finish_requires_a_real_answer_of_the_matching_kind() {
    for data in [
        chunk(json!({}), Some("stop")),
        chunk(json!({"content":" \n"}), Some("stop")),
        chunk(json!({"content":"8"}), Some("tool_calls")),
        chunk(json!({"function_call":{}, "content":"8"}), Some("stop")),
    ] {
        assert_eq!(
            Completions::default().accept(&data),
            Err("unreadable_answer")
        );
    }
}

#[test]
fn malformed_and_ambiguous_chunks_cannot_become_text() {
    for data in [
        "not JSON",
        "{}",
        r#"{"choices":[]}"#,
        r#"{"choices":[{}]}"#,
        r#"{"choices":[{"delta":{"content":45}}]}"#,
        r#"{"choices":[{"delta":{"role":"user","content":"8"}}]}"#,
        r#"{"choices":[{"index":1,"delta":{"content":"8"}}]}"#,
        r#"{"choices":[{"delta":{"content":"8"}},{"delta":{}}]}"#,
        r#"{"choices":[{"delta":{"content":"8","content":"9"}}]}"#,
        r#"{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":-1}}"#,
    ] {
        assert_eq!(
            Completions::default().accept(data),
            Err("unreadable_answer"),
            "{data}"
        );
    }
}

#[test]
fn missing_invalid_or_parallel_call_headers_never_select_a_command() {
    for calls in [
        json!([proposal("{}"), proposal("{}")]),
        json!([{"index":1, "id":"call_7","function":{"name":"cad_view","arguments":"{}"}}]),
        json!([{"id":"call_7","function":{"name":"cad_view","arguments":"{}"}}]),
        json!([{"index":0, "type":"custom", "id":"call_7","function":{"name":"cad_view","arguments":"{}"}}]),
        json!([{"index":0, "function":{"name":"cad_view","arguments":"{}"}}]),
        json!([{"index":0, "id":"", "function":{"name":"cad_view","arguments":"{}"}}]),
        json!([{"index":0, "id":"call_7", "function":{"name":"print","arguments":"{}"}}]),
        json!([{"index":0, "id":"call_7", "function":{"arguments":"{}"}}]),
        json!([{"index":0, "id":"call_7", "function":{"name":"cad_view"}}]),
        json!([{"index":0}]),
    ] {
        let data = chunk(json!({"tool_calls":calls}), Some("tool_calls"));
        assert_eq!(
            Completions::default().accept(&data),
            Err("unreadable_answer"),
            "{data}"
        );
    }
}

#[test]
fn a_second_header_cannot_reuse_the_first_calls_arguments() {
    for id in ["call_7", "call_8"] {
        let mut stream = Completions::default();
        assert_eq!(stream.accept(&call(proposal("{}"), None)), Ok(None));
        let second = json!({"index":0,"id":id});
        assert_eq!(
            stream.accept(&call(second, Some("tool_calls"))),
            Err("unreadable_answer")
        );
        assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
    }
}

#[test]
fn only_one_unambiguous_json_object_is_a_proposal() {
    for arguments in [
        "",
        "{",
        "[]",
        "false",
        "null",
        "{}{}",
        r#"{"x":1,"x":2}"#,
        r#"{"points":[{"x":1,"\u0078":2}]}"#,
    ] {
        let data = call(proposal(arguments), Some("tool_calls"));
        assert_eq!(
            Completions::default().accept(&data),
            Err("unreadable_answer"),
            "{arguments}"
        );
    }
}

#[test]
fn refusal_and_abnormal_finishes_discard_call_and_same_chunk_text() {
    for (finish, expected) in [
        ("content_filter", "refused"),
        ("refusal", "refused"),
        ("length", "usage_limit"),
        ("error", "provider_error"),
    ] {
        let mut stream = Completions::default();
        assert_eq!(stream.accept(&call(proposal("{}"), None)), Ok(None));
        let last = chunk(json!({"content":"private"}), Some(finish));
        assert_eq!(stream.accept(&last), Err(expected));
        assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
    }
    let refused = chunk(json!({"refusal":"private","content":"private"}), None);
    assert_eq!(Completions::default().accept(&refused), Err("refused"));
}

#[test]
fn trailing_errors_or_extra_choices_invalidate_an_already_finished_proposal() {
    for (extra, error) in [
        (r#"{"error":{"message":"private"}}"#, "provider_error"),
        (
            r#"{"choices":[{"finish_reason":"tool_calls"}]}"#,
            "unreadable_answer",
        ),
        (
            r#"{"choices":[{"delta":{"content":"late"}}]}"#,
            "unreadable_answer",
        ),
    ] {
        let mut stream = Completions::default();
        assert_eq!(
            stream.accept(&call(proposal("{}"), Some("tool_calls"))),
            Ok(None)
        );
        assert_eq!(stream.accept(extra), Err(error));
        assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
    }
}

#[test]
fn a_matching_content_free_usage_choice_preserves_the_finished_answer() {
    for reason in ["stop", "tool_calls"] {
        let mut stream = Completions::default();
        if reason == "stop" {
            assert_eq!(
                stream.accept(&chunk(json!({"content":"8"}), Some(reason))),
                text("8")
            );
        } else {
            assert_eq!(stream.accept(&call(proposal("{}"), Some(reason))), Ok(None));
        }
        let trailer = json!({
            "usage":{"prompt_tokens":8,"completion_tokens":4},
            "choices":[{"index":0,"delta":{"content":""},"finish_reason":reason}]
        });
        assert_eq!(stream.accept(&trailer.to_string()), Ok(None));
        let done = stream.accept("[DONE]").unwrap().unwrap();
        let Update::Done { call, usage } = done else {
            panic!("missing final result")
        };
        assert_eq!(
            usage,
            Some(Usage {
                input_tokens: 8,
                output_tokens: 4
            })
        );
        assert_eq!(
            call.map(|call| call.name),
            (reason == "tool_calls").then_some(Tool::Command)
        );
    }
}

#[test]
fn a_usage_choice_cannot_change_or_extend_a_finished_proposal() {
    for (delta, reason) in [
        (json!({}), "stop"),
        (json!({"content":"late"}), "tool_calls"),
        (json!({"tool_calls":[proposal("{}")]}), "tool_calls"),
        (json!({"refusal":"no"}), "tool_calls"),
        (json!({"error":{"code":"bad"}}), "tool_calls"),
    ] {
        let mut stream = Completions::default();
        assert_eq!(
            stream.accept(&call(proposal("{}"), Some("tool_calls"))),
            Ok(None)
        );
        let trailer = json!({
            "usage":{"prompt_tokens":8,"completion_tokens":4},
            "choices":[{"delta":delta,"finish_reason":reason}]
        });
        assert!(stream.accept(&trailer.to_string()).is_err());
        assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
    }
}

#[test]
fn only_one_usage_trailer_is_allowed() {
    let mut stream = Completions::default();
    let usage = r#"{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":2}}"#;
    assert_eq!(
        stream.accept(&chunk(json!({"content":"8"}), Some("stop"))),
        text("8")
    );
    assert_eq!(stream.accept(usage), Ok(None));
    assert_eq!(stream.accept(usage), Err("unreadable_answer"));
    assert_eq!(stream.accept("[DONE]"), Err("unreadable_answer"));
}

#[test]
fn provider_errors_expose_only_known_codes_never_messages_or_concurrent_text() {
    for (code, expected) in [
        ("invalid_api_key", "key_refused"),
        ("rate_limit_exceeded", "usage_limit"),
        ("content_policy_violation", "refused"),
        ("unsupported_tools", "unsupported_tools"),
        ("unsupported_images", "unsupported_images"),
        ("unsupported_streaming", "unsupported_streaming"),
        ("private", "provider_error"),
    ] {
        let data = json!({"choices":[{"delta":{"content":"private"}}],
            "error":{"code":code,"message":"private"}});
        assert_eq!(
            Completions::default().accept(&data.to_string()),
            Err(expected)
        );
    }
    let error = r#"{"choices":[{"error":{"type":"authentication_error"}}]}"#;
    assert_eq!(Completions::default().accept(error), Err("key_refused"));
}

#[test]
fn text_budget_counts_utf8_bytes_across_chunks() {
    let mut stream = Completions::default();
    let full = "ø".repeat(128 * 1024);
    assert_eq!(
        stream.accept(&chunk(json!({"content":full}), None)),
        text(&full)
    );
    assert_eq!(
        stream.accept(&chunk(json!({"content":"a"}), None)),
        Err("unreadable_answer")
    );
}

#[test]
fn a_valid_object_cannot_cross_the_argument_budget_in_fragments() {
    let mut stream = Completions::default();
    let full = format!("{{{}", " ".repeat(256 * 1024 - 1));
    assert_eq!(stream.accept(&call(proposal(&full), None)), Ok(None));
    let last = json!({"index":0,"function":{"arguments":"}"}});
    assert_eq!(
        stream.accept(&call(last, Some("tool_calls"))),
        Err("unreadable_answer")
    );
}
