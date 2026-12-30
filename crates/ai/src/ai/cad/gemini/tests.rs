use super::super::Tool;
use super::*;

fn history(messages: Value) -> Turn {
    serde_json::from_value(json!({
        "provider":"015de6b4-b9ff-4185-a800-ad6c2d9c925d",
        "revision":"2026-12-20T00:00:00Z", "model":"fixture", "messages":messages
    }))
    .unwrap()
}

fn frame(parts: Value, stop: bool) -> String {
    let mut candidate = json!({"index":0, "content":{"role":"model", "parts":parts}});
    if stop {
        candidate["finishReason"] = json!("STOP");
    }
    json!({"candidates":[candidate]}).to_string()
}

fn signed() -> Value {
    json!({"functionCall":{"name":"cad_view", "id":"view-8", "args":{}},
        "thoughtSignature":"c2ln"})
}

const STOP: &str = r#"{"candidates":[{"finishReason":"STOP"}]}"#;

#[test]
fn only_native_client_declarations_and_inline_pictures_reach_gemini() {
    let turn = history(json!([
        {"role":"user", "text":"check", "images":[
            {"media_type":"image/png", "data":"iVBORw0KGgo="},
            {"media_type":"image/jpeg", "data":"/9j/"}
        ]},
        {"role":"assistant", "text":"8 mm"},
        {"role":"user", "text":"again"}
    ]));
    let request = body(&turn, &HashMap::new());
    assert_eq!(request.as_object().unwrap().len(), 3);
    assert_eq!(
        request["systemInstruction"],
        json!({"parts":[{"text":instructions()}]})
    );
    assert_eq!(
        request["contents"],
        json!([
            {"role":"user", "parts":[{"text":"check"},
                {"inlineData":{"mimeType":"image/png", "data":"iVBORw0KGgo="}},
                {"inlineData":{"mimeType":"image/jpeg", "data":"/9j/"}}
            ]},
            {"role":"model", "parts":[{"text":"8 mm"}]},
            {"role":"user", "parts":[{"text":"again"}]}
        ])
    );
    let [client] = request["tools"].as_array().unwrap().as_slice() else {
        panic!("expected only client tools");
    };
    assert_eq!(client.as_object().unwrap().len(), 1);
    let declarations = client["functionDeclarations"].as_array().unwrap();
    let names: Vec<_> = declarations
        .iter()
        .map(|d| d["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["cad_command", "cad_measure", "cad_view"]);
    assert_eq!(
        declarations[0]["parametersJsonSchema"]["required"],
        json!(["type"])
    );
    assert_eq!(
        declarations[1]["parametersJsonSchema"]["required"],
        json!(["parts"])
    );
    assert_eq!(
        declarations[2]["parametersJsonSchema"]["properties"],
        json!({})
    );
}

#[test]
fn last_public_text_precedes_the_call_and_only_opened_history_restores_native_state() {
    let mut stream = Gemini::default();
    let parts = json!([
        {"thought":true,"text":"private","thoughtSignature":"aGlkZGVu"},
        {"text":"4"}, {"text":" mm","thought":false}, signed()
    ]);
    assert_eq!(
        stream.accept(&frame(parts, true)),
        Ok(Some(Update::Text {
            text: "4 mm".into()
        }))
    );
    assert_eq!(stream.continuation(), None);
    assert_eq!(
        stream.pending(),
        Some(Update::Done {
            call: Some(Call {
                id: "view-8".into(),
                name: Tool::View,
                arguments: Default::default(),
                continuation: None
            }),
            usage: None,
        })
    );
    assert_eq!(stream.pending(), None);
    let state = stream.continuation().unwrap();
    assert_eq!(state, json!({"id":"view-8", "thoughtSignature":"c2ln"}));
    assert_eq!(stream.continuation(), None);
    let turn = history(json!([
        {"role":"user", "text":"show"},
        {"role":"tool", "id":"view-8", "name":"cad_view", "arguments":{},
            "result":{"status":"ok"}, "continuation":"opaque"},
        {"role":"tool", "id":"elsewhere", "name":"cad_command",
            "arguments":{"type":"design.units","units":"mm"}, "result":{"status":"declined"}}
    ]));
    let request = body(&turn, &HashMap::from([("view-8".into(), state)]));
    assert_eq!(
        request["contents"],
        json!([
            {"role":"user", "parts":[{"text":"show"}]},
            {"role":"model", "parts":[signed()]},
            {"role":"user", "parts":[{"functionResponse":{
                "id":"view-8","name":"cad_view","response":{"status":"ok"}}}]},
            {"role":"model", "parts":[{"functionCall":{
                "name":"cad_command", "args":{"type":"design.units","units":"mm"}}}]},
            {"role":"user", "parts":[{"functionResponse":{
                "name":"cad_command", "response":{"status":"declined"}}}]}
        ])
    );
}

#[test]
fn separate_stop_releases_a_native_id_even_without_a_signature() {
    let mut stream = Gemini::default();
    let parts = json!([{"functionCall":{"id":"measure.4","name":"cad_measure",
        "args":{"parts":[{"kind":"face","body":"side"}]},"willContinue":false}}]);
    assert_eq!(stream.accept(&frame(parts, false)), Ok(None));
    assert_eq!(stream.pending(), None);
    assert_eq!(stream.continuation(), None);
    assert_eq!(
        stream.accept(STOP),
        Ok(Some(Update::Done {
            call: Some(Call {
                id: "measure.4".into(),
                name: Tool::Measure,
                arguments: [("parts".into(), json!([{"kind":"face","body":"side"}]))]
                    .into_iter()
                    .collect(),
                continuation: None,
            }),
            usage: None,
        }))
    );
    assert_eq!(stream.continuation(), Some(json!({"id":"measure.4"})));
    assert_eq!(stream.accept(STOP), Err("unreadable_answer"));
}

#[test]
fn missing_ids_are_distinct_local_uuids_never_replayed_as_native_ids() {
    let mut ids = Vec::new();
    for signature in [None, Some("c2ln")] {
        let mut part = json!({"functionCall":{"name":"cad_view","args":{}}});
        if let Some(signature) = signature {
            part["thoughtSignature"] = json!(signature);
        }
        let mut stream = Gemini::default();
        let Some(Update::Done {
            call: Some(call),
            usage: None,
        }) = stream.accept(&frame(json!([part]), true)).unwrap()
        else {
            panic!("expected one completed call");
        };
        let uuid = Uuid::parse_str(&call.id).unwrap();
        assert_eq!(uuid.get_version_num(), 4);
        ids.push(uuid);
        let turn = history(json!([
            {"role":"user","text":"view"},
            {"role":"tool","id":call.id,"name":"cad_view","arguments":{},"result":{}}
        ]));
        let state = stream.continuation();
        assert_eq!(state, signature.map(|s| json!({"thoughtSignature":s})));
        let opened = state.map(|value| (call.id, value)).into_iter().collect();
        let request = body(&turn, &opened);
        assert_eq!(request["contents"][1]["parts"], json!([part]));
        assert_eq!(
            request["contents"][2]["parts"],
            json!([
                {"functionResponse":{"name":"cad_view", "response":{}}}
            ])
        );
    }
    assert_ne!(ids[0], ids[1]);
}

#[test]
fn cumulative_usage_counts_thinking_once_but_never_releases_private_text_or_signatures() {
    let mut stream = Gemini::default();
    for metadata in [
        json!({"promptTokenCount":10}),
        json!({"promptTokenCount":10, "candidatesTokenCount":1}),
    ] {
        let event = json!({"usageMetadata":metadata, "candidates":[]});
        assert_eq!(stream.accept(&event.to_string()), Ok(None));
    }
    let thoughts = frame(json!([{"thought":true, "text":"secret"}]), false);
    assert_eq!(stream.accept(&thoughts), Ok(None));
    let visible = frame(json!([{"text":"6", "thoughtSignature":"c2ln"}]), false);
    assert_eq!(
        stream.accept(&visible),
        Ok(Some(Update::Text { text: "6".into() }))
    );
    assert_eq!(stream.pending(), None);
    let end = json!({"candidates":[{"finishReason":"STOP", "safetyRatings":[{"blocked":false}]}],
        "usageMetadata":{"promptTokenCount":10, "cachedContentTokenCount":4,
            "candidatesTokenCount":2, "thoughtsTokenCount":5, "totalTokenCount":17}});
    assert_eq!(
        stream.accept(&end.to_string()),
        Ok(Some(Update::Done {
            call: None,
            usage: Some(Usage {
                input_tokens: 10,
                output_tokens: 7
            })
        }))
    );
    assert_eq!(stream.continuation(), None);
}

fn rejects_after_proposal(data: &str, code: &'static str) {
    let mut stream = Gemini::default();
    assert_eq!(stream.accept(&frame(json!([signed()]), false)), Ok(None));
    assert_eq!(stream.accept(data), Err(code));
    assert_eq!(stream.pending(), None);
    assert_eq!(stream.continuation(), None);
    assert_eq!(stream.accept(STOP), Err("unreadable_answer"));
}

#[test]
fn refusals_truncations_and_ambiguous_endings_discard_the_entire_proposal() {
    for (reason, code) in [
        ("SAFETY", "refused"),
        ("RECITATION", "refused"),
        ("BLOCKLIST", "refused"),
        ("PROHIBITED_CONTENT", "refused"),
        ("SPII", "refused"),
        ("IMAGE_SAFETY", "refused"),
        ("IMAGE_PROHIBITED_CONTENT", "refused"),
        ("IMAGE_RECITATION", "refused"),
        ("MAX_TOKENS", "usage_limit"),
        ("MALFORMED_FUNCTION_CALL", "unreadable_answer"),
        ("FINISH_REASON_UNSPECIFIED", "unreadable_answer"),
    ] {
        let event =
            json!({"candidates":[{"finishReason":reason, "content":{"parts":[{"text":"last"}]}}]});
        rejects_after_proposal(&event.to_string(), code);
    }
    for event in [
        json!({"promptFeedback":{"blockReason":"OTHER"}}),
        json!({"promptFeedback":{"safetyRatings":[{"blocked":true}]}}),
        json!({"candidates":[{"finishReason":"STOP","safetyRatings":[{"blocked":true}]}]}),
    ] {
        rejects_after_proposal(&event.to_string(), "refused");
    }
}

#[test]
fn invalid_or_non_gemini_events_cannot_complete_an_earlier_call() {
    for data in [
        "[DONE]",
        "{",
        "{}",
        r#"{"candidates":{}}"#,
        r#"{"candidates":[{},{}]}"#,
        r#"{"candidates":[{"finishReason":"STOP","index":1}]}"#,
        r#"{"candidates":[{"finishReason":"STOP","finishReason":"STOP"}]}"#,
        r#"{"candidates":[{"finishReason":"STOP","content":{"role":"user"}}]}"#,
        r#"{"candidates":[{"finishReason":"STOP","content":{"parts":{}}}]}"#,
        r#"{"candidates":[{"finishReason":"STOP","safetyRatings":[null]}]}"#,
        r#"{"candidates":[{}]}"#,
        r#"{"promptFeedback":1}"#,
        r#"{"usageMetadata":{"promptTokenCount":-1}}"#,
        r#"{"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":18446744073709551615,"thoughtsTokenCount":1}}"#,
    ] {
        rejects_after_proposal(data, "unreadable_answer");
    }
    rejects_after_proposal(&frame(json!([signed()]), true), "unreadable_answer");
}

#[test]
fn signature_only_parts_expose_no_text_or_standalone_proposal() {
    let mut stream = Gemini::default();
    for part in [
        json!({"thoughtSignature":"c2ln"}),
        json!({"thought":true,"thoughtSignature":"c2ln"}),
    ] {
        assert_eq!(stream.accept(&frame(json!([part]), false)), Ok(None));
    }
    assert_eq!(
        stream.accept(&frame(json!([{"text":"ready"}]), true)),
        Ok(Some(Update::Text {
            text: "ready".into()
        }))
    );
    assert_eq!(
        stream.pending(),
        Some(Update::Done {
            call: None,
            usage: None
        })
    );
    assert_eq!(stream.continuation(), None);
}

#[test]
fn an_argument_free_view_can_omit_args() {
    let data = frame(
        json!([{"functionCall":{"name":"cad_view","id":"view-9"}}]),
        true,
    );
    assert_eq!(
        Gemini::default().accept(&data),
        Ok(Some(Update::Done {
            call: Some(Call {
                id: "view-9".into(),
                name: Tool::View,
                arguments: Default::default(),
                continuation: None
            }),
            usage: None
        }))
    );
}

#[test]
fn only_a_single_complete_public_function_part_can_be_a_proposal() {
    for parts in [
        json!([signed(), signed()]),
        json!([{"thought":true,"text":"hidden"}, {"text":"  "}]),
        json!([{"thought":1,"text":"hidden"}]),
        json!([{"text":"text","functionCall":{"name":"cad_view","args":{}}}]),
        json!([{"thought":true,"functionCall":{"name":"cad_view","args":{}}}]),
        json!([{"functionCall":{"name":"cad_view","args":{}},"thoughtSignature":""}]),
        json!([{"functionCall":{"name":"cad_view","args":{}},"thoughtSignature":false}]),
        json!([{"functionCall":{"name":"cad_view","args":{}},"thoughtSignature":"a".repeat(262145)}]),
        json!([{"functionCall":{"name":"cad_view","args":{}},"thoughtSignature":"a\nb"}]),
        json!([{"executableCode":{"code":"example"}}]),
        json!([{"functionCall":{"name":"cad_view","args":{},"partialArgs":[]}}]),
        json!([{"functionCall":{"name":"cad_view","args":{},"willContinue":true}}]),
        json!([{"functionCall":{"name":"cad_view","args":{},"id":""}}]),
        json!([{"functionCall":{"name":"cad_view","args":{},"id":1}}]),
        json!([{"functionCall":{"name":"cad_view","args":{}}}, {"text":42}]),
        json!([{"functionCall":{"name":"cad_view","args":null}}]),
        json!([{"functionCall":{"name":"cad_command"}}]),
        json!([{}, signed()]),
        json!([{"thought":true},signed()]),
        json!([{"functionCall":{"args":{}}}]),
        json!([{"functionCall":{"name":"cad_view","args":"{}"}}]),
        json!([{"functionCall":{"name":"run","args":{}}}]),
        json!([{"functionCall":{"name":"cad_command","args":{"note":"x".repeat(262144)}}}]),
    ] {
        let mut stream = Gemini::default();
        assert_eq!(stream.accept(&frame(parts, true)), Err("unreadable_answer"));
        assert_eq!(stream.pending(), None);
        assert_eq!(stream.continuation(), None);
    }
}

#[test]
fn duplicate_keys_inside_arguments_are_rejected_before_json_can_overwrite_them() {
    let event = r#"{"candidates":[{"content":{"parts":[{"functionCall":{
        "name":"cad_command","args":{"commands":[{"type":"group","type":"design.units"}]}
    }}]},"finishReason":"STOP"}]}"#;
    assert_eq!(Gemini::default().accept(event), Err("unreadable_answer"));
}

#[test]
fn text_budget_is_in_bytes_across_frames_and_applies_before_queuing_stop() {
    let mut stream = Gemini::default();
    let full = "µ".repeat(131072);
    let first = frame(json!([{"text":full}]), false);
    assert_eq!(stream.accept(&first), Ok(Some(Update::Text { text: full })));
    let last = frame(json!([signed(), {"text":"."}]), true);
    assert_eq!(stream.accept(&last), Err("unreadable_answer"));
    assert_eq!(stream.pending(), None);
    assert_eq!(stream.continuation(), None);
}

#[test]
fn upstream_errors_expose_only_public_codes_and_preempt_stop() {
    for (error, code) in [
        (json!({"code":429}), "usage_limit"),
        (json!({"status":"RESOURCE_EXHAUSTED"}), "usage_limit"),
        (json!({"code":403}), "key_refused"),
        (json!({"status":"UNAUTHENTICATED"}), "key_refused"),
        (
            json!({"details":[{"reason":"API_KEY_INVALID"}]}),
            "key_refused",
        ),
        (json!({"status":"UNSUPPORTED_TOOLS"}), "unsupported_tools"),
        (json!({"status":"UNSUPPORTED_IMAGES"}), "unsupported_images"),
        (json!({"status":"UNIMPLEMENTED"}), "unsupported_streaming"),
        (
            json!({"status":"INTERNAL","message":"private"}),
            "provider_error",
        ),
    ] {
        let event = json!({"error":error,"candidates":[{"finishReason":"STOP"}]});
        rejects_after_proposal(&event.to_string(), code);
    }
}
