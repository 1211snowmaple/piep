use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::http::StatusCode;
use axum::routing::post;
use axum::Router;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use super::*;

const COMPLETE: &str = r#"{"choices":[{"message":{"content":"{}"},"finish_reason":"stop"}]}"#;

/// 送信処理を一つにする前に記録した要求本文と同じか。
fn assert_body(sent: &Bytes, expected: &str) {
    let sent: serde_json::Value = serde_json::from_slice(sent).unwrap();
    let expected: serde_json::Value = serde_json::from_str(expected).unwrap();
    assert_eq!(sent, expected);
}

async fn chat_server(
    model: &str,
    replies: impl IntoIterator<Item = (StatusCode, &'static str)>,
) -> (AssistEngine, mpsc::UnboundedReceiver<Bytes>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let engine = AssistEngine {
        base_url: format!("  http://{}/v1///  ", listener.local_addr().unwrap()),
        model: model.into(),
        remote_consent_url: None,
        allow_body: false,
        feature_profile: None,
    };
    let (sent, received) = mpsc::unbounded_channel();
    let replies = Arc::new(Mutex::new(replies.into_iter().collect::<VecDeque<_>>()));
    let app = Router::new().route(
        "/v1/chat/completions",
        post(move |body: Bytes| async move {
            sent.send(body).unwrap();
            let reply = replies.lock().unwrap().pop_front();
            reply.unwrap_or((StatusCode::INTERNAL_SERVER_ERROR, "予期しない要求"))
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (engine, received)
}

#[tokio::test]
async fn one_shot_json_wire_bodies() {
    for (model, expected) in [
        (
            "qwen3.5",
            r#"{"model":"qwen3.5","temperature":0.0,"top_p":0.800000011920929,"max_tokens":600,"response_format":{"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object"}}},"messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}],"top_k":20,"presence_penalty":0.0,"repetition_penalty":1.0,"chat_template_kwargs":{"enable_thinking":false},"reasoning_effort":"none"}"#,
        ),
        (
            "qwen3.6",
            r#"{"model":"qwen3.6","temperature":0.0,"top_p":0.800000011920929,"max_tokens":600,"response_format":{"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object"}}},"messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}],"top_k":20,"presence_penalty":0.0,"repetition_penalty":1.0,"chat_template_kwargs":{"enable_thinking":false},"reasoning_effort":"none"}"#,
        ),
        (
            "qwen3",
            r#"{"model":"qwen3","temperature":0.30000001192092896,"top_p":0.949999988079071,"max_tokens":1200,"response_format":{"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object"}}},"messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}]}"#,
        ),
        (
            "other",
            r#"{"model":"other","temperature":0.20000000298023224,"top_p":0.8999999761581421,"max_tokens":100,"response_format":{"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object"}}},"messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}]}"#,
        ),
    ] {
        let (engine, mut requests) = chat_server(model, [(StatusCode::OK, COMPLETE)]).await;
        let answer = ask_json(
            &engine,
            "指示",
            "材料",
            serde_json::json!({"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object"}}}),
            100,
        )
        .await
        .unwrap();
        assert_eq!(answer, "{}");
        assert_body(&requests.try_recv().unwrap(), expected);
        assert!(requests.try_recv().is_err(), "{model}");
    }
}

#[tokio::test]
async fn one_shot_rejection_wire_bodies() {
    let rejected = r#"{"error":"Unknown fields: TOP_K, repetition_penalty, chat_template_kwargs"}"#;
    let (engine, mut requests) = chat_server(
        "qwen3.5",
        [
            (StatusCode::UNPROCESSABLE_ENTITY, rejected),
            (StatusCode::OK, COMPLETE),
        ],
    )
    .await;
    let answer = ask_json(
        &engine,
        "指示",
        "材料",
        serde_json::json!({"type":"json_object"}),
        100,
    )
    .await
    .unwrap();
    assert_eq!(answer, "{}");
    assert_body(
        &requests.try_recv().unwrap(),
        r#"{"model":"qwen3.5","temperature":0.0,"top_p":0.800000011920929,"max_tokens":600,"response_format":{"type":"json_object"},"messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}],"top_k":20,"presence_penalty":0.0,"repetition_penalty":1.0,"chat_template_kwargs":{"enable_thinking":false},"reasoning_effort":"none"}"#,
    );
    // 名指しされた項目だけを外す。
    assert_body(
        &requests.try_recv().unwrap(),
        r#"{"model":"qwen3.5","temperature":0.0,"top_p":0.800000011920929,"max_tokens":600,"response_format":{"type":"json_object"},"messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}],"reasoning_effort":"none","presence_penalty":0.0}"#,
    );
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn one_shot_ignores_rejection_for_fields_outside_its_profile() {
    for (model, rejected) in [
        ("other", "unknown field top_k"),
        ("qwen3", "unknown field reasoning_effort"),
        ("qwen3.6", "unknown field strata_prefix"),
    ] {
        let (engine, mut requests) =
            chat_server(model, [(StatusCode::BAD_REQUEST, rejected)]).await;
        let error = ask_json(
            &engine,
            "指示",
            "材料",
            serde_json::json!({"type":"json_object"}),
            100,
        )
        .await
        .unwrap_err();
        // 相手の本文は見せず、再試行もしない。
        assert!(
            error.contains("HTTP 400") && !error.contains(rejected),
            "{error}"
        );
        requests.try_recv().unwrap();
        assert!(requests.try_recv().is_err());
    }
}

#[tokio::test]
async fn one_shot_caller_retries_truncated_json_with_a_larger_budget() {
    let truncated = r#"{"choices":[{"message":{"content":"{"},"finish_reason":"length"}]}"#;
    let (engine, mut requests) = chat_server(
        "qwen3.6",
        [(StatusCode::OK, truncated), (StatusCode::OK, COMPLETE)],
    )
    .await;
    let answer = ask_json(
        &engine,
        "指示",
        "材料",
        serde_json::json!({"type":"json_object"}),
        100,
    )
    .await
    .unwrap();
    assert_eq!(answer, "{}");
    let first: serde_json::Value = serde_json::from_slice(&requests.try_recv().unwrap()).unwrap();
    let retry: serde_json::Value = serde_json::from_slice(&requests.try_recv().unwrap()).unwrap();
    assert_eq!(first["max_tokens"], 600);
    assert_eq!(retry["max_tokens"], 1200);
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn one_shot_reports_reasoning_usage_without_retrying() {
    let only_thinking = r#"{"choices":[{"message":{"content":null},"finish_reason":"length"}],"usage":{"completion_tokens":600,"completion_tokens_details":{"reasoning_tokens":600}}}"#;
    let (engine, mut requests) = chat_server("qwen3.5", [(StatusCode::OK, only_thinking)]).await;
    let error = ask_json(
        &engine,
        "指示",
        "材料",
        serde_json::json!({"type":"json_object"}),
        100,
    )
    .await
    .unwrap_err();
    assert!(
        error.contains("出力 600 トークン中、推論 600 トークン"),
        "{error}"
    );
    requests.try_recv().unwrap();
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn conversation_rejection_wire_bodies() {
    let (engine, mut requests) = chat_server(
        "qwen3.6",
        [
            (
                StatusCode::BAD_REQUEST,
                "unsupported strata_prefix and repetition_penalty",
            ),
            (StatusCode::OK, COMPLETE),
        ],
    )
    .await;
    let options = harness::CallOptions::for_effort(harness::Effort::Off, 100)
        .greedy()
        .sharing_first(1);
    let answer = harness::complete(
        &engine,
        &[harness::system("指示"), harness::user("材料")],
        Some(&serde_json::json!({"type":"json_object"})),
        None,
        None,
        options,
    )
    .await
    .unwrap();
    assert_eq!(answer.content, "{}");
    assert_body(
        &requests.try_recv().unwrap(),
        r#"{"model":"qwen3.6","messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}],"temperature":0.0,"top_p":0.800000011920929,"max_tokens":100,"reasoning_effort":"none","top_k":20,"presence_penalty":0.0,"strata_prefix":{"messages":1},"chat_template_kwargs":{"enable_thinking":false},"response_format":{"type":"json_object"}}"#,
    );
    // 送っていない repetition_penalty の名指しでは何も外さず、strata_prefix だけを外す。
    assert_body(
        &requests.try_recv().unwrap(),
        r#"{"model":"qwen3.6","messages":[{"role":"system","content":"指示"},{"role":"user","content":"材料"}],"temperature":0.0,"top_p":0.800000011920929,"max_tokens":100,"reasoning_effort":"none","top_k":20,"presence_penalty":0.0,"response_format":{"type":"json_object"},"chat_template_kwargs":{"enable_thinking":false}}"#,
    );
    assert!(requests.try_recv().is_err());
}

#[tokio::test]
async fn completion_reports_timeout_before_headers_and_during_body() {
    use axum::body::Body;
    use axum::response::Response;

    for stall_body in [false, true] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let engine = AssistEngine {
            base_url: format!("http://{}/v1", listener.local_addr().unwrap()),
            model: "other".into(),
            remote_consent_url: None,
            allow_body: false,
            feature_profile: None,
        };
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |_: Bytes| async move {
                if !stall_body {
                    return std::future::pending::<Response>().await;
                }
                Response::new(Body::from_stream(
                    futures_util::stream::once(async {
                        Ok::<_, std::io::Error>(Bytes::from_static(b"{"))
                    })
                    .chain(futures_util::stream::pending()),
                ))
            }),
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut options = harness::CallOptions::for_effort(harness::Effort::Off, 100);
        options.timeout = Duration::from_secs(1);
        let error = tokio::time::timeout(
            Duration::from_secs(5),
            harness::complete(&engine, &[harness::user("材料")], None, None, None, options),
        )
        .await
        .expect("要求ごとの期限で終了する")
        .unwrap_err();
        assert!(
            error.contains("モデルが1秒たっても答えませんでした"),
            "{error}"
        );
    }
}
