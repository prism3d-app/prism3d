use super::*;

fn request(messages: Value, opened: HashMap<String, Value>) -> Value {
    let turn: Turn = serde_json::from_value(json!({
        "provider":"10000000-0000-0000-0000-000000000001",
        "revision":"2026-12-15T01:02:03Z", "model":"fixture", "messages":messages
    }))
    .unwrap();
    body(&turn, &opened)
}

#[test]
fn host_offers_only_native_client_tools_one_at_a_time() {
    let sent = request(json!([{"role":"user","text":"units?"}]), HashMap::new());
    assert_eq!(sent["model"], "fixture");
    assert_eq!(sent["stream"], true);
    assert_eq!(sent["max_tokens"], 32_000);
    assert_eq!(
        sent["tool_choice"],
        json!({"type":"auto","disable_parallel_tool_use":true})
    );
    assert!(!sent["system"].as_str().unwrap().is_empty());
    assert_eq!(sent.as_object().unwrap().len(), 7);
    let tools = sent["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 3);
    for (tool, name) in tools.iter().zip(["cad_command", "cad_measure", "cad_view"]) {
        assert_eq!(tool["name"], name);
        assert!(!tool["description"].as_str().unwrap().is_empty());
        assert_eq!(tool["input_schema"]["type"], "object");
        assert_eq!(tool["input_schema"]["additionalProperties"], false);
        assert_eq!(tool.as_object().unwrap().len(), 3);
    }
    assert_eq!(tools[1]["input_schema"]["required"], json!(["parts"]));
}

#[test]
fn pictures_and_text_history_are_native_messages() {
    let sent = request(
        json!([
            {"role":"user","text":"inspect","images":[
                {"media_type":"image/jpeg","data":"/9j/"},
                {"media_type":"image/png","data":"iVBORw0KGgo="}
            ]},
            {"role":"assistant","text":"two parts"},
            {"role":"user","text":"compare"}
        ]),
        HashMap::new(),
    );
    assert_eq!(
        sent["messages"],
        json!([
            {"role":"user","content":[
                {"type":"text","text":"inspect"},
                {"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"/9j/"}},
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw0KGgo="}}
            ]},
            {"role":"assistant","content":"two parts"},
            {"role":"user","content":[{"type":"text","text":"compare"}]}
        ])
    );
}

#[test]
fn consecutive_results_pair_with_their_own_call_and_only_matching_opened_state() {
    let opened = HashMap::from([
        (
            "one".into(),
            json!([{"type":"redacted_thinking","data":"proof"}]),
        ),
        (
            "other".into(),
            json!([{"type":"redacted_thinking","data":"unrelated"}]),
        ),
    ]);
    let sent = request(
        json!([
            {"role":"user","text":"inspect"},
            {"role":"tool","name":"cad_view","id":"one","arguments":{},
             "continuation":"sealed","result":{"ok":true}},
            {"role":"tool","name":"cad_command","id":"two",
             "arguments":{"type":"design.units","units":"mm"},"result":{"ok":false}}
        ]),
        opened,
    );
    assert_eq!(
        sent["messages"],
        json!([
            {"role":"user","content":[{"type":"text","text":"inspect"}]},
            {"role":"assistant","content":[
                {"type":"redacted_thinking","data":"proof"},
                {"type":"tool_use","id":"one","name":"cad_view","input":{}}
            ]},
            {"role":"user","content":[{"type":"tool_result","tool_use_id":"one","content":"{\"ok\":true}"}]},
            {"role":"assistant","content":[{"type":"tool_use","id":"two","name":"cad_command",
                "input":{"type":"design.units","units":"mm"}}]},
            {"role":"user","content":[{"type":"tool_result","tool_use_id":"two","content":"{\"ok\":false}"}]}
        ])
    );
}

const STOP: &str = r#"{"type":"message_stop"}"#;
const PING: &str = r#"{"type":"ping"}"#;

fn stream(usage: Value) -> Anthropic {
    let mut stream = Anthropic::default();
    let start = json!({"type":"message_start","message":{
        "type":"message","role":"assistant","content":[],"stop_reason":null,"usage":usage
    }});
    assert_eq!(stream.accept(&start.to_string()), Ok(None));
    stream
}

fn start(index: u32, block: Value) -> String {
    json!({"type":"content_block_start","index":index,"content_block":block}).to_string()
}

fn change(index: u32, delta: Value) -> String {
    json!({"type":"content_block_delta","index":index,"delta":delta}).to_string()
}

fn stop(index: u32) -> String {
    json!({"type":"content_block_stop","index":index}).to_string()
}

fn finish(reason: &str, usage: Value) -> String {
    json!({"type":"message_delta","delta":{"stop_reason":reason,"stop_sequence":null},"usage":usage})
        .to_string()
}

fn tool(name: &str) -> Value {
    json!({"type":"tool_use","id":"toolu_1","name":name,"input":{},"caller":{"type":"direct"}})
}

fn input(index: u32, fragment: &str) -> String {
    change(
        index,
        json!({"type":"input_json_delta","partial_json":fragment}),
    )
}

#[track_caller]
fn silent<const N: usize>(stream: &mut Anthropic, events: [String; N]) {
    for event in events {
        assert_eq!(stream.accept(&event), Ok(None));
    }
}

#[track_caller]
fn rejects(stream: &mut Anthropic, event: &str, code: &'static str) {
    assert_eq!(stream.accept(event), Err(code));
    assert_eq!(stream.accept(STOP), Err("unreadable_answer"));
    assert_eq!(stream.continuation(), None);
}

#[test]
fn streams_only_visible_text_and_reports_cumulative_usage_once() {
    let mut s = stream(json!({
        "input_tokens":8,"output_tokens":1,"cache_read_input_tokens":5,"cache_creation_input_tokens":3
    }));
    silent(
        &mut s,
        [
            start(
                0,
                json!({"type":"thinking","thinking":"secret","signature":"signed"}),
            ),
            stop(0),
        ],
    );
    for (event, value) in [
        (start(1, json!({"type":"text","text":"2"})), "2"),
        (change(1, json!({"type":"text_delta","text":" "})), " "),
        (
            change(
                1,
                json!({"type":"text_delta","text":"mm","thinking":"secret"}),
            ),
            "mm",
        ),
    ] {
        assert_eq!(
            s.accept(&event),
            Ok(Some(Update::Text { text: value.into() }))
        );
    }
    silent(
        &mut s,
        [
            stop(1),
            finish("end_turn", json!({"output_tokens":11})),
            PING.into(),
        ],
    );
    assert_eq!(
        s.accept(STOP),
        Ok(Some(Update::Done {
            call: None,
            usage: Some(Usage {
                input_tokens: 16,
                output_tokens: 11
            }),
        }))
    );
    assert_eq!(s.continuation(), None);
    assert_eq!(s.accept(STOP), Err("unreadable_answer"));
}

#[test]
fn signed_and_redacted_thinking_stays_private_until_a_confirmed_tool_call() {
    let mut s = stream(Value::Null);
    silent(
        &mut s,
        [
            start(0, json!({"type":"thinking","thinking":""})),
            change(0, json!({"type":"thinking_delta","thinking":"check "})),
            change(0, json!({"type":"thinking_delta","thinking":"units"})),
            change(0, json!({"type":"signature_delta","signature":"sig"})),
            change(0, json!({"type":"signature_delta","signature":"nature"})),
            stop(0),
            start(1, json!({"type":"redacted_thinking","data":"opaque"})),
            stop(1),
            start(2, tool("cad_command")),
            input(2, r#"{"type":"design."#),
            PING.into(),
            input(2, r#"units","units":"mm"}"#),
            stop(2),
            finish("tool_use", json!({"input_tokens":9,"output_tokens":24})),
        ],
    );
    assert_eq!(s.continuation(), None);
    assert_eq!(
        s.accept(STOP),
        Ok(Some(Update::Done {
            call: Some(Call {
                id: "toolu_1".into(),
                name: Tool::Command,
                continuation: None,
                arguments: [
                    ("type".into(), json!("design.units")),
                    ("units".into(), json!("mm"))
                ]
                .into_iter()
                .collect(),
            }),
            usage: Some(Usage {
                input_tokens: 9,
                output_tokens: 24
            }),
        }))
    );
    assert_eq!(
        s.continuation(),
        Some(json!([
            {"type":"thinking","thinking":"check units","signature":"signature"},
            {"type":"redacted_thinking","data":"opaque"}
        ]))
    );
    assert_eq!(s.continuation(), None);
}

fn view() -> Anthropic {
    let mut s = stream(Value::Null);
    silent(&mut s, [start(0, tool("cad_view")), stop(0)]);
    s
}

#[test]
fn argument_free_view_needs_no_deltas_or_continuation() {
    let mut s = view();
    assert_eq!(s.accept(&finish("tool_use", Value::Null)), Ok(None));
    assert_eq!(
        s.accept(STOP),
        Ok(Some(Update::Done {
            call: Some(Call {
                id: "toolu_1".into(),
                name: Tool::View,
                arguments: Map::new(),
                continuation: None,
            }),
            usage: None,
        }))
    );
    assert_eq!(s.continuation(), None);
}

#[test]
fn late_error_codes_discard_a_pending_call_without_leaking_provider_messages() {
    for (kind, code) in [
        ("authentication_error", "key_refused"),
        ("rate_limit_error", "usage_limit"),
        ("refusal", "refused"),
        ("unsupported_images", "unsupported_images"),
        ("unsupported_streaming", "unsupported_streaming"),
        ("unsupported_tools", "unsupported_tools"),
        ("overloaded_error", "provider_error"),
    ] {
        let mut s = view();
        assert_eq!(s.accept(&finish("tool_use", Value::Null)), Ok(None));
        let error = json!({"type":"error","request_id":"fixture","error":{
            "type":kind,"message":"private provider detail"
        }});
        rejects(&mut s, &error.to_string(), code);
    }
}

#[test]
fn refusal_and_truncation_override_even_a_parseable_proposal() {
    for (reason, code) in [
        ("refusal", "refused"),
        ("max_tokens", "usage_limit"),
        ("model_context_window_exceeded", "usage_limit"),
        ("end_turn", "unreadable_answer"),
        ("pause_turn", "unreadable_answer"),
    ] {
        rejects(&mut view(), &finish(reason, Value::Null), code);
    }
}

#[test]
fn server_actions_ambiguous_inputs_and_incomplete_arguments_cannot_be_proposed() {
    let mut server = tool("cad_view");
    server["caller"] = json!({"type":"code_execution_20250825"});
    let mut prefilled = tool("cad_command");
    prefilled["input"] = json!({"type":"body.rename"});
    let mut bad_id = tool("cad_command");
    bad_id["id"] = json!("invalid id");
    for (block, json) in [
        (server, "{}"),
        (prefilled, "{}"),
        (bad_id, "{}"),
        (tool("execute"), "{}"),
        (tool("cad_command"), ""),
        (tool("cad_measure"), "{"),
        (tool("cad_command"), r#"{"a":{"b":1,"b":2}}"#),
        (tool("cad_command"), "[]"),
    ] {
        let mut s = stream(Value::Null);
        silent(&mut s, [start(0, block), input(0, json), stop(0)]);
        rejects(
            &mut s,
            &finish("tool_use", Value::Null),
            "unreadable_answer",
        );
    }
}

#[test]
fn block_indices_types_and_stops_must_match() {
    for invalid in [
        start(1, tool("cad_view")),
        change(1, json!({"type":"text_delta","text":"bad index"})),
        input(0, "{}"),
        stop(1),
        finish("end_turn", Value::Null),
        STOP.into(),
    ] {
        let mut s = stream(Value::Null);
        silent(&mut s, [start(0, json!({"type":"text","text":""}))]);
        rejects(&mut s, &invalid, "unreadable_answer");
    }
    for invalid in [
        start(1, tool("cad_view")),
        start(0, json!({"type":"tool_use","name":"cad_view","input":{}})),
        start(0, json!({"type":"server_tool_use","name":"web_search"})),
        stop(0),
        finish("tool_use", Value::Null),
        finish("end_turn", Value::Null),
    ] {
        rejects(&mut stream(Value::Null), &invalid, "unreadable_answer");
    }
}

#[test]
fn a_second_tool_or_conflicting_finish_cannot_replace_the_first() {
    rejects(
        &mut view(),
        &start(1, tool("cad_measure")),
        "unreadable_answer",
    );
    rejects(&mut view(), STOP, "unreadable_answer");
    let mut s = view();
    assert_eq!(s.accept(&finish("tool_use", Value::Null)), Ok(None));
    rejects(
        &mut s,
        &finish("end_turn", Value::Null),
        "unreadable_answer",
    );
}

#[test]
fn a_repeated_text_stop_without_final_usage_does_not_publish_a_provisional_count() {
    let mut s = stream(json!({"input_tokens":8,"output_tokens":1}));
    let text = start(0, json!({"type":"text","text":"ready"}));
    assert_eq!(
        s.accept(&text),
        Ok(Some(Update::Text {
            text: "ready".into()
        }))
    );
    silent(
        &mut s,
        [
            stop(0),
            finish("end_turn", Value::Null),
            finish("end_turn", Value::Null),
        ],
    );
    assert_eq!(
        s.accept(STOP),
        Ok(Some(Update::Done {
            call: None,
            usage: None
        }))
    );
}

#[test]
fn cumulative_deltas_update_usage_without_releasing_a_proposal_before_stop() {
    let mut s = view();
    silent(
        &mut s,
        [
            json!({"type":"message_delta","delta":{"stop_reason":null},"usage":{"input_tokens":9}})
                .to_string(),
            finish("tool_use", json!({"output_tokens":3})),
            finish("tool_use", json!({"output_tokens":5})),
            json!({"type":"message_delta","delta":{},"usage":{"output_tokens":7}}).to_string(),
        ],
    );
    assert_eq!(
        s.accept(STOP),
        Ok(Some(Update::Done {
            call: Some(Call {
                id: "toolu_1".into(),
                name: Tool::View,
                arguments: Map::new(),
                continuation: None
            }),
            usage: Some(Usage {
                input_tokens: 9,
                output_tokens: 7
            })
        }))
    );
    let mut refused = view();
    silent(&mut refused, [finish("tool_use", Value::Null)]);
    rejects(&mut refused, &finish("refusal", Value::Null), "refused");
    let mut incomplete = view();
    silent(
        &mut incomplete,
        [json!({"type":"message_delta","delta":{}}).to_string()],
    );
    rejects(&mut incomplete, STOP, "unreadable_answer");
}

#[test]
fn invalid_or_duplicate_protocol_fields_never_start_an_answer() {
    for event in [
        "[DONE]",
        STOP,
        r#"{"type":"message_start","message":{"content":[{}]}}"#,
        r#"{"type":"message_start","message":{"role":"user"}}"#,
        r#"{"type":"message_start","message":{"stop_reason":"end_turn"}}"#,
        r#"{"type":"message_start","message":{},"type":"ping"}"#,
    ] {
        rejects(&mut Anthropic::default(), event, "unreadable_answer");
    }
}

#[test]
fn a_duplicate_caller_or_ambiguous_terminal_event_invalidates_the_call() {
    let duplicate = r#"{"type":"content_block_start","index":0,"content_block":{
        "type":"tool_use","id":"toolu_1","name":"cad_view","input":{},
        "caller":{"type":"code_execution","type":"direct"}
    }}"#;
    rejects(&mut stream(Value::Null), duplicate, "unreadable_answer");
    rejects(
        &mut view(),
        r#"{"type":"message_delta","delta":["tool_use"]}"#,
        "unreadable_answer",
    );
    let mut s = view();
    assert_eq!(s.accept(&finish("tool_use", Value::Null)), Ok(None));
    rejects(
        &mut s,
        r#"{"type":"message_stop","error":{"type":"api_error"}}"#,
        "unreadable_answer",
    );
}

#[test]
fn incomplete_private_blocks_cannot_supply_a_continuation() {
    for block in [
        json!({"type":"thinking","thinking":"unsigned"}),
        json!({"type":"redacted_thinking","data":""}),
    ] {
        let mut s = stream(Value::Null);
        silent(&mut s, [start(0, block)]);
        rejects(&mut s, &stop(0), "unreadable_answer");
    }
}

#[test]
fn byte_limits_apply_across_fragments_and_token_counts_cannot_wrap() {
    let full = "x".repeat(256 * 1024);
    let mut s = stream(Value::Null);
    silent(&mut s, [start(0, tool("cad_measure")), input(0, &full)]);
    rejects(&mut s, &input(0, "}"), "unreadable_answer");
    let mut s = stream(Value::Null);
    let text = start(0, json!({"type":"text","text":full}));
    assert_eq!(s.accept(&text), Ok(Some(Update::Text { text: full })));
    rejects(
        &mut s,
        &change(0, json!({"type":"text_delta","text":"!"})),
        "unreadable_answer",
    );
    let counts = json!({"input_tokens":u64::MAX,"cache_read_input_tokens":1,"output_tokens":7});
    rejects(
        &mut view(),
        &finish("tool_use", counts),
        "unreadable_answer",
    );
}
