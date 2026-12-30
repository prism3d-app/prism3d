use super::*;
use crate::ai::cad::Tool;

fn history() -> Turn {
    serde_json::from_value(json!({
        "provider":"aaaaaaaa-bbbb-cccc-dddd-000000000001",
        "revision":"2026-04-12T11:00:00Z", "model":"drawing",
        "messages":[
            {"role":"user", "text":"Match these.", "images":[
                {"media_type":"image/png", "data":"iVBORw0KGgo="},
                {"media_type":"image/jpeg", "data":"/9j/"}
            ]},
            {"role":"assistant", "text":"Check the units."},
            {"role":"tool", "id":"units", "name":"cad_command",
                "arguments":{"units":"mm"}, "result":{"accepted":false}},
            {"role":"tool", "id":"view", "name":"cad_view",
                "arguments":{}, "result":{"image":1}, "continuation":"unopened"}
        ]
    }))
    .expect("browser history")
}

#[test]
fn unstored_requests_expose_only_the_three_client_functions_with_optional_fields() {
    let request = body(&history(), &HashMap::new());
    assert_eq!(request["model"], "drawing");
    assert_eq!(request["stream"], true);
    assert_eq!(request["store"], false);
    assert_eq!(request["parallel_tool_calls"], false);
    assert_eq!(request["include"], json!(["reasoning.encrypted_content"]));
    assert!(!request["instructions"].as_str().unwrap().is_empty());
    assert_eq!(request.as_object().unwrap().len(), 8);
    let tools = request["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 3);
    for (tool, name) in tools.iter().zip(["cad_command", "cad_measure", "cad_view"]) {
        assert_eq!(tool["name"], name);
        assert_eq!(tool["type"], "function");
        assert_eq!(tool["strict"], false);
        assert!(!tool["description"].as_str().unwrap().is_empty());
        assert_eq!(tool["parameters"]["type"], "object");
    }
    assert_eq!(tools[0]["parameters"]["required"], json!(["type"]));
    assert_eq!(tools[1]["parameters"]["required"], json!(["parts"]));
    assert_eq!(tools[2]["parameters"]["properties"], json!({}));
}

#[test]
fn images_and_consecutive_results_replay_in_order_without_unopened_private_data() {
    let request = body(&history(), &HashMap::new());
    assert_eq!(
        request["input"],
        json!([
            {"role":"user", "content":[
                {"type":"input_text", "text":"Match these."},
                {"type":"input_image", "image_url":"data:image/png;base64,iVBORw0KGgo="},
                {"type":"input_image", "image_url":"data:image/jpeg;base64,/9j/"}
            ]},
            {"role":"assistant", "content":"Check the units."},
            {"type":"function_call", "call_id":"units", "name":"cad_command",
                "arguments":r#"{"units":"mm"}"#},
            {"type":"function_call_output", "call_id":"units", "output":r#"{"accepted":false}"#},
            {"type":"function_call", "call_id":"view", "name":"cad_view", "arguments":"{}"},
            {"type":"function_call_output", "call_id":"view", "output":r#"{"image":1}"#}
        ])
    );
}

fn proposal_item() -> Value {
    json!({
        "type":"function_call", "id":"fc_private", "status":"completed",
        "call_id":"view", "name":"cad_view", "arguments":"{}"
    })
}

fn completed(output: Value) -> Value {
    json!({"type":"response.completed", "response":{"status":"completed", "output":output}})
}

fn proposed() -> Update {
    Update::Done {
        call: Some(Call {
            id: "view".into(),
            name: Tool::View,
            arguments: Default::default(),
            continuation: None,
        }),
        usage: None,
    }
}

#[test]
fn only_visible_deltas_reach_the_browser_and_final_text_is_not_repeated() {
    let mut stream = Responses::default();
    for event in [
        json!({"type":"response.created"}),
        json!({"type":"response.reasoning_summary_text.delta", "delta":"private"}),
        json!({"type":"response.reasoning_text.delta", "delta":"private"}),
        json!({"type":"response.output_text.delta", "delta":""}),
        json!({"type":"response.output_text.done", "text":"complete"}),
    ] {
        assert_eq!(stream.accept(&event.to_string()).unwrap(), None);
    }
    for delta in ["2", " mm"] {
        let event = json!({"type":"response.output_text.delta", "delta":delta, "logprobs":[1]});
        assert_eq!(
            stream.accept(&event.to_string()).unwrap(),
            Some(Update::Text { text: delta.into() })
        );
    }
    let mut end = completed(json!([
        {"type":"reasoning", "encrypted_content":"not needed"},
        {"type":"message", "role":"assistant", "status":"completed",
            "content":[{"type":"output_text", "text":"2 mm"}]}
    ]));
    end["response"]["usage"] = json!({
        "input_tokens":21, "output_tokens":13, "total_tokens":34,
        "output_tokens_details":{"reasoning_tokens":9}
    });
    assert_eq!(
        stream.accept(&end.to_string()).unwrap(),
        Some(Update::Done {
            call: None,
            usage: Some(Usage {
                input_tokens: 21,
                output_tokens: 13
            })
        })
    );
    assert_eq!(stream.continuation(), None);
    assert!(matches!(
        stream.accept(&end.to_string()),
        Err(Error::Invalid)
    ));
}

#[test]
fn partial_and_item_done_events_cannot_release_a_call_or_override_the_terminal_output() {
    let mut stream = Responses::default();
    let mut draft = proposal_item();
    draft["call_id"] = json!("draft");
    for event in [
        json!({"type":"response.output_item.added", "item":draft}),
        json!({"type":"response.function_call_arguments.delta", "delta":"{"}),
        json!({"type":"response.function_call_arguments.done", "arguments":"{}"}),
        json!({"type":"response.output_item.done", "item":draft}),
    ] {
        assert_eq!(stream.accept(&event.to_string()).unwrap(), None);
        assert_eq!(stream.continuation(), None);
    }
    let end = completed(json!([proposal_item()]));
    assert_eq!(stream.accept(&end.to_string()).unwrap(), Some(proposed()));
    assert_eq!(stream.continuation(), None);
}

#[test]
fn only_ciphertexts_survive_for_the_matching_completed_call_not_private_ids_or_reasoning() {
    let mut stream = Responses::default();
    let end = completed(json!([
        {"type":"reasoning", "id":"rs_private", "encrypted_content":"first",
            "summary":[{"type":"summary_text", "text":"private"}], "content":"private"},
        {"type":"reasoning", "summary":[], "encrypted_content":null},
        {"type":"reasoning", "encrypted_content":"second"},
        proposal_item()
    ]));
    assert_eq!(stream.accept(&end.to_string()).unwrap(), Some(proposed()));
    let state = stream.continuation().unwrap();
    assert_eq!(state, json!(["first", "second"]));
    assert_eq!(stream.continuation(), None);
    let request = body(&history(), &HashMap::from([("view".into(), state)]));
    let items = request["input"].as_array().unwrap();
    assert_eq!(items.len(), 8);
    assert_eq!(items[3]["call_id"], "units");
    assert_eq!(
        items[4],
        json!({"type":"reasoning", "summary":[], "encrypted_content":"first"})
    );
    assert_eq!(
        items[5],
        json!({"type":"reasoning", "summary":[], "encrypted_content":"second"})
    );
    assert_eq!(items[6]["call_id"], "view");
    assert_eq!(items[7]["call_id"], "view");
}

fn rejected(data: &str) -> Error {
    let mut stream = Responses::default();
    let error = stream.accept(data).unwrap_err();
    assert_eq!(stream.continuation(), None);
    let late = completed(json!([proposal_item()]));
    assert!(matches!(
        stream.accept(&late.to_string()),
        Err(Error::Invalid)
    ));
    error
}

fn rejects(event: Value, expected: &'static str) {
    assert_eq!(rejected(&event.to_string()).code(), expected);
}

#[test]
fn malformed_events_are_distinct_from_json_failures() {
    for data in [
        "[]",
        "{}",
        r#"{"type":"response.output_text.delta","delta":1}"#,
    ] {
        assert!(matches!(rejected(data), Error::Invalid));
    }
}

#[test]
fn invalid_events_and_arguments_keep_the_json_cause() {
    use serde_json::error::Category;

    for (data, category) in [
        ("[DONE]", Category::Syntax),
        ("{", Category::Eof),
        ("{} {}", Category::Syntax),
        (
            r#"{"type":"response.output_text.delta","delta":"one","delta":"two"}"#,
            Category::Data,
        ),
    ] {
        let mut item = proposal_item();
        item["arguments"] = json!(data);
        let event = completed(json!([item])).to_string();
        for input in [data, &event] {
            let error = rejected(input);
            assert!(matches!(&error, Error::Json(cause) if cause.classify() == category));
            assert_eq!(error.code(), "unreadable_answer");
        }
    }
}

#[test]
fn error_formatting_and_codes_do_not_expose_provider_details_or_json_input() {
    let event = json!({"type":"error", "message":"private-detail"});
    let provider = rejected(&event.to_string());
    assert!(matches!(provider, Error::Provider));
    let cause = serde_json::from_value::<Tool>(json!("private-detail")).unwrap_err();
    let json = Error::from(cause);
    assert!(
        std::error::Error::source(&json)
            .unwrap()
            .is::<serde_json::Error>()
    );
    let different =
        rejected(&json!({"type":"error","message":"another provider detail"}).to_string());
    let syntax = rejected("{");
    for (error, other, code) in [
        (provider, different, "provider_error"),
        (json, syntax, "unreadable_answer"),
    ] {
        // Rendering must be independent of the provider's payload and parse cause.
        assert_eq!(format!("{error} {error:?}"), format!("{other} {other:?}"));
        assert_eq!(error.code(), code);
    }
}

#[test]
fn a_completion_needs_a_completed_status_full_output_and_a_visible_answer_or_call() {
    for response in [
        json!({"output":[proposal_item()]}),
        json!({"status":"incomplete", "output":[proposal_item()]}),
        json!({"status":"completed", "incomplete_details":{}, "output":[proposal_item()]}),
        json!({"status":"completed"}),
        json!({"status":"completed", "output":[]}),
        json!({"status":"completed", "output":[{"type":"reasoning"}]}),
    ] {
        rejects(
            json!({"type":"response.completed", "response":response}),
            "unreadable_answer",
        );
    }
}

#[test]
fn an_invalid_or_ambiguous_function_never_becomes_a_proposal() {
    for (field, invalid) in [
        ("call_id", Value::Null),
        ("call_id", json!("a b")),
        ("name", json!("server")),
        ("name", Value::Null),
        ("status", json!("in_progress")),
        ("arguments", json!({})),
    ] {
        let mut item = proposal_item();
        item[field] = invalid;
        rejects(completed(json!([item])), "unreadable_answer");
    }
}

#[test]
fn later_refusals_parallel_calls_and_server_actions_veto_the_entire_output() {
    let refused = json!({"type":"message", "content":[{"type":"refusal","refusal":"private"}]});
    rejects(completed(json!([proposal_item(), refused])), "refused");
    rejects(
        completed(json!([proposal_item(), {"type":"refusal"}])),
        "refused",
    );
    for other in [
        proposal_item(),
        json!({"type":"web_search_call"}),
        json!({"type":"custom_tool_call"}),
        json!({"type":"message", "role":"user", "content":[]}),
        json!({"type":"message", "content":[{"type":"input_text","text":"bad"}]}),
        json!({"type":"message"}),
    ] {
        rejects(
            completed(json!([proposal_item(), other])),
            "unreadable_answer",
        );
    }
}

#[test]
fn malformed_usage_or_continuation_cannot_authorize_a_proposal() {
    for tokens in [
        json!({"input_tokens":-1, "output_tokens":4}),
        json!({"input_tokens":5, "output_tokens":1.2}),
    ] {
        let mut event = completed(json!([proposal_item()]));
        event["response"]["usage"] = tokens;
        rejects(event, "unreadable_answer");
    }
    for data in [json!({}), json!(""), json!("z".repeat(262_144))] {
        let output = json!([
            {"type":"reasoning", "encrypted_content":"first"},
            {"type":"reasoning", "encrypted_content":data},
            proposal_item()
        ]);
        rejects(completed(output), "unreadable_answer");
    }
}

#[test]
fn text_is_limited_across_deltas_by_utf8_bytes() {
    let mut stream = Responses::default();
    let text = "ø".repeat(131_072);
    let delta = json!({"type":"response.output_text.delta", "delta":text});
    assert_eq!(
        stream.accept(&delta.to_string()).unwrap(),
        Some(Update::Text { text })
    );
    let extra = json!({"type":"response.output_text.delta", "delta":"!"});
    assert!(matches!(
        stream.accept(&extra.to_string()),
        Err(Error::Invalid)
    ));
}

#[test]
fn streamed_refusals_or_incomplete_output_do_not_wait_for_a_later_completion() {
    for event in [
        json!({"type":"response.refusal.delta", "delta":"private"}),
        json!({"type":"response.refusal.done"}),
        json!({"type":"response.content_part.added", "part":{"type":"refusal"}}),
        json!({"type":"response.output_item.added", "item":{"type":"refusal"}}),
        json!({"type":"response.output_item.done", "item":{
            "type":"message", "content":[{"type":"refusal"}]
        }}),
    ] {
        rejects(event, "refused");
    }
    for (reason, code) in [
        ("content_filter", "refused"),
        ("max_output_tokens", "usage_limit"),
        ("other", "unreadable_answer"),
    ] {
        rejects(
            json!({"type":"response.incomplete", "response":{
                "incomplete_details":{"reason":reason}, "output":[proposal_item()]
            }}),
            code,
        );
    }
}

#[test]
fn failed_or_contradictory_responses_preserve_plan_and_auth_signals_without_error_details() {
    for (error, code) in [
        (
            json!({"code":"subscription_sharing_usage_limit_exceeded"}),
            "usage_limit",
        ),
        (
            json!("subscription_sharing_user_not_eligible"),
            "plan_not_shared",
        ),
        (json!({"type":"token_expired"}), "sign_in_again"),
        (json!({"code":"invalid_api_key"}), "key_refused"),
        (json!({"code":"content_policy_violation"}), "refused"),
        (json!({"message":"sensitive"}), "provider_error"),
    ] {
        rejects(
            json!({"type":"response.failed", "response":{"error":error}}),
            code,
        );
        let mut event = completed(json!([proposal_item()]));
        event["response"]["error"] = error;
        rejects(event, code);
    }
    rejects(json!({"type":"response.failed"}), "provider_error");
    rejects(json!({"type":"response.cancelled"}), "provider_error");
    rejects(
        json!({"type":"error", "error":{"code":"rate_limit_exceeded"}}),
        "usage_limit",
    );
}

#[test]
fn top_level_stream_errors_identify_the_unsupported_capability() {
    for (param, expected) in [
        ("tool_choice", "unsupported_tools"),
        ("image_url", "unsupported_images"),
        ("stream", "unsupported_streaming"),
    ] {
        rejects(json!({"type":"error", "code":expected}), expected);
        rejects(
            json!({"type":"error", "code":"unsupported_parameter", "param":param}),
            expected,
        );
    }
}
