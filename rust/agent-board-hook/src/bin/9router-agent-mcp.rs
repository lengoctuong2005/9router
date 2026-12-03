use std::env;
use std::io::{self, Read, Stdout, Write};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;

use agent_board_hook::file_ops::{
    exec_cmd_run, exec_file_batch, exec_file_insert, exec_file_patch, exec_file_read,
    exec_file_write, exec_fs_outline, exec_fs_search, exec_fs_undo, exec_repo_pulse,
};
use agent_board_hook::http::{percent_encode_query, request_api_pooled};
use agent_board_hook::json::{self, JsonValue};

const VERSION: &str = "9router-agent-mcp 0.1.0";
const PROTOCOL_VERSION: &str = "2024-11-05";
const RESOURCE_URI: &str = "9router://board/active";
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const HTTP_TIMEOUT_MS: u64 = 5000;

struct ToolDef {
    name: &'static str,
    description: &'static str,
    schema_fn: fn() -> JsonValue,
}

fn s(v: &str) -> JsonValue {
    JsonValue::str_val(v)
}

fn str_array(items: &[&str]) -> JsonValue {
    JsonValue::Array(items.iter().map(|x| s(x)).collect())
}

fn schema_board_status() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![(
                "projectRoot",
                JsonValue::obj(vec![
                    ("type", s("string")),
                    ("minLength", JsonValue::int(1)),
                    ("maxLength", JsonValue::int(512)),
                ]),
            )]),
        ),
    ])
}

fn schema_claim_files() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["sessionId", "paths"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "paths",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("minItems", JsonValue::int(1)),
                        ("maxItems", JsonValue::int(50)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("string")),
                                ("minLength", JsonValue::int(1)),
                                ("maxLength", JsonValue::int(1024)),
                            ]),
                        ),
                    ]),
                ),
                (
                    "kind",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("enum", str_array(&["planned", "editing"])),
                    ]),
                ),
                (
                    "scope",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("enum", str_array(&["file", "glob", "repo-lock"])),
                    ]),
                ),
                (
                    "mode",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        (
                            "enum",
                            str_array(&["exclusive", "shared-write", "read-pin"]),
                        ),
                    ]),
                ),
                (
                    "intent",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(300)),
                    ]),
                ),
                (
                    "cwd",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
                (
                    "projectRoot",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
                (
                    "leaseMinutes",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(1440)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_release_files() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["sessionId"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "paths",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("maxItems", JsonValue::int(50)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("string")),
                                ("minLength", JsonValue::int(1)),
                                ("maxLength", JsonValue::int(1024)),
                            ]),
                        ),
                    ]),
                ),
                (
                    "kind",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("enum", str_array(&["released", "done"])),
                    ]),
                ),
                (
                    "readyForReview",
                    JsonValue::obj(vec![("type", s("boolean"))]),
                ),
            ]),
        ),
    ])
}

fn schema_check_conflicts() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "paths",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("maxItems", JsonValue::int(50)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("string")),
                                ("minLength", JsonValue::int(1)),
                                ("maxLength", JsonValue::int(1024)),
                            ]),
                        ),
                    ]),
                ),
                (
                    "command",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(4000)),
                    ]),
                ),
                (
                    "op",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        (
                            "enum",
                            str_array(&["edit", "write", "create", "delete", "move", "bash_rm"]),
                        ),
                    ]),
                ),
                (
                    "cwd",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
                (
                    "projectRoot",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_who_edits() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["path"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "path",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(1024)),
                    ]),
                ),
                (
                    "cwd",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
                (
                    "projectRoot",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_room_inbox() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["sessionId"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "roomId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "projectRoot",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
                (
                    "cwd",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(512)),
                    ]),
                ),
                (
                    "maxTokens",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(50)),
                        ("maximum", JsonValue::int(2000)),
                    ]),
                ),
                ("markAsRead", JsonValue::obj(vec![("type", s("boolean"))])),
            ]),
        ),
    ])
}

fn schema_room_post() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["roomId", "sessionId", "body"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "roomId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "body",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(8000)),
                    ]),
                ),
                (
                    "kind",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        (
                            "enum",
                            str_array(&[
                                "note",
                                "proposal",
                                "question",
                                "objection",
                                "vote",
                                "decision",
                                "handoff",
                                "info",
                                "critique",
                                "review",
                                "evidence",
                                "warning",
                                "blocker",
                                "summary",
                                "claim_request",
                                "conflict_report",
                                "test_result",
                            ]),
                        ),
                    ]),
                ),
                (
                    "title",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(120)),
                    ]),
                ),
                (
                    "tldr",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("maxLength", JsonValue::int(200)),
                    ]),
                ),
                (
                    "refs",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("maxItems", JsonValue::int(50)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("string")),
                                ("minLength", JsonValue::int(1)),
                                ("maxLength", JsonValue::int(1024)),
                            ]),
                        ),
                    ]),
                ),
                (
                    "mentions",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("maxItems", JsonValue::int(25)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("string")),
                                ("minLength", JsonValue::int(1)),
                                ("maxLength", JsonValue::int(128)),
                            ]),
                        ),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_room_vote() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "required",
            str_array(&["roomId", "sessionId", "vote", "rationale"]),
        ),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "roomId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "vote",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("enum", str_array(&["yes", "no", "abstain"])),
                    ]),
                ),
                (
                    "rationale",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(4000)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_handoff_create() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["roomId", "sessionId", "ticket"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "roomId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "to",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "paths",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("maxItems", JsonValue::int(50)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("string")),
                                ("minLength", JsonValue::int(1)),
                                ("maxLength", JsonValue::int(1024)),
                            ]),
                        ),
                    ]),
                ),
                (
                    "ticket",
                    JsonValue::obj(vec![
                        ("type", s("object")),
                        ("additionalProperties", JsonValue::Bool(false)),
                        (
                            "required",
                            str_array(&[
                                "completed",
                                "remaining",
                                "dead_ends",
                                "verify_cmd",
                                "next_action",
                            ]),
                        ),
                        (
                            "properties",
                            JsonValue::obj(vec![
                                (
                                    "completed",
                                    JsonValue::obj(vec![
                                        ("type", str_array(&["string", "object"])),
                                        ("maxLength", JsonValue::int(2000)),
                                    ]),
                                ),
                                (
                                    "remaining",
                                    JsonValue::obj(vec![
                                        ("type", str_array(&["string", "array"])),
                                        ("maxLength", JsonValue::int(2000)),
                                    ]),
                                ),
                                (
                                    "dead_ends",
                                    JsonValue::obj(vec![
                                        ("type", str_array(&["string", "array"])),
                                        ("maxLength", JsonValue::int(2000)),
                                    ]),
                                ),
                                (
                                    "verify_cmd",
                                    JsonValue::obj(vec![
                                        ("type", s("string")),
                                        ("minLength", JsonValue::int(1)),
                                        ("maxLength", JsonValue::int(500)),
                                    ]),
                                ),
                                (
                                    "next_action",
                                    JsonValue::obj(vec![
                                        ("type", s("string")),
                                        ("minLength", JsonValue::int(1)),
                                        ("maxLength", JsonValue::int(1000)),
                                    ]),
                                ),
                            ]),
                        ),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_handoff_accept() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["roomId", "sessionId"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "roomId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
                (
                    "sessionId",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("minLength", JsonValue::int(1)),
                        ("maxLength", JsonValue::int(128)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_opt_str(min_len: Option<i64>, max_len: i64) -> JsonValue {
    let mut entries = vec![("type", s("string"))];
    if let Some(m) = min_len {
        entries.push(("minLength", JsonValue::int(m)));
    }
    entries.push(("maxLength", JsonValue::int(max_len)));
    JsonValue::obj(entries)
}

fn schema_file_read() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["path"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("path", schema_opt_str(Some(1), 1024)),
                (
                    "offset",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(10_000_000)),
                    ]),
                ),
                (
                    "limit",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(2000)),
                    ]),
                ),
                (
                    "ranges",
                    JsonValue::obj(vec![
                        ("type", str_array(&["array", "string"])),
                        ("maxItems", JsonValue::int(20)),
                        ("maxLength", JsonValue::int(512)),
                        ("items", schema_opt_str(Some(1), 64)),
                    ]),
                ),
                ("cwd", schema_opt_str(None, 512)),
            ]),
        ),
    ])
}

fn schema_file_write() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["path", "content"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("path", schema_opt_str(Some(1), 1024)),
                ("content", schema_opt_str(None, 1_000_000)),
                ("expectSha256", schema_opt_str(Some(64), 64)),
                ("validateSyntax", JsonValue::obj(vec![("type", s("boolean"))])),
                ("cwd", schema_opt_str(None, 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
                ("challengeId", schema_opt_str(Some(1), 128)),
                ("approvalToken", schema_opt_str(Some(1), 256)),
            ]),
        ),
    ])
}

fn schema_file_patch() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["path", "old", "new"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("path", schema_opt_str(Some(1), 1024)),
                ("old", schema_opt_str(Some(1), 500_000)),
                ("new", schema_opt_str(None, 500_000)),
                ("replaceAll", JsonValue::obj(vec![("type", s("boolean"))])),
                ("dryRun", JsonValue::obj(vec![("type", s("boolean"))])),
                ("validateSyntax", JsonValue::obj(vec![("type", s("boolean"))])),
                ("expectSha256", schema_opt_str(Some(64), 64)),
                ("cwd", schema_opt_str(None, 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
                ("challengeId", schema_opt_str(Some(1), 128)),
                ("approvalToken", schema_opt_str(Some(1), 256)),
            ]),
        ),
    ])
}

fn schema_file_insert() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["path", "text"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("path", schema_opt_str(Some(1), 1024)),
                ("text", schema_opt_str(None, 500_000)),
                ("before", schema_opt_str(Some(1), 10_000)),
                ("after", schema_opt_str(Some(1), 10_000)),
                (
                    "line",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(10_000_000)),
                    ]),
                ),
                ("dryRun", JsonValue::obj(vec![("type", s("boolean"))])),
                ("validateSyntax", JsonValue::obj(vec![("type", s("boolean"))])),
                ("expectSha256", schema_opt_str(Some(64), 64)),
                ("cwd", schema_opt_str(None, 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
                ("challengeId", schema_opt_str(Some(1), 128)),
                ("approvalToken", schema_opt_str(Some(1), 256)),
            ]),
        ),
    ])
}

fn schema_file_batch() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["operations"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "operations",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("minItems", JsonValue::int(1)),
                        ("maxItems", JsonValue::int(25)),
                        (
                            "items",
                            JsonValue::obj(vec![
                                ("type", s("object")),
                                ("additionalProperties", JsonValue::Bool(false)),
                                ("required", str_array(&["action", "path"])),
                                (
                                    "properties",
                                    JsonValue::obj(vec![
                                        (
                                            "action",
                                            JsonValue::obj(vec![
                                                ("type", s("string")),
                                                ("enum", str_array(&["write", "patch", "insert"])),
                                            ]),
                                        ),
                                        ("path", schema_opt_str(Some(1), 1024)),
                                        ("content", schema_opt_str(None, 1_000_000)),
                                        ("old", schema_opt_str(Some(1), 500_000)),
                                        ("new", schema_opt_str(None, 500_000)),
                                        ("replaceAll", JsonValue::obj(vec![("type", s("boolean"))])),
                                        ("text", schema_opt_str(None, 500_000)),
                                        ("before", schema_opt_str(Some(1), 10_000)),
                                        ("after", schema_opt_str(Some(1), 10_000)),
                                        (
                                            "line",
                                            JsonValue::obj(vec![
                                                ("type", s("integer")),
                                                ("minimum", JsonValue::int(1)),
                                                ("maximum", JsonValue::int(10_000_000)),
                                            ]),
                                        ),
                                        ("expectSha256", schema_opt_str(Some(64), 64)),
                                    ]),
                                ),
                            ]),
                        ),
                    ]),
                ),
                ("dryRun", JsonValue::obj(vec![("type", s("boolean"))])),
                ("validateSyntax", JsonValue::obj(vec![("type", s("boolean"))])),
                ("cwd", schema_opt_str(None, 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
                ("challengeId", schema_opt_str(Some(1), 128)),
                ("approvalToken", schema_opt_str(Some(1), 256)),
            ]),
        ),
    ])
}

fn schema_fs_outline() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["path"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("path", schema_opt_str(Some(1), 1024)),
                ("cwd", schema_opt_str(None, 512)),
            ]),
        ),
    ])
}

fn schema_fs_search() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["pattern"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("pattern", schema_opt_str(Some(1), 1024)),
                ("path", schema_opt_str(Some(1), 1024)),
                (
                    "max",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(100)),
                    ]),
                ),
                ("cwd", schema_opt_str(None, 512)),
            ]),
        ),
    ])
}

fn schema_cmd_run() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["command"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("command", schema_opt_str(Some(1), 16_384)),
                ("cwd", schema_opt_str(None, 512)),
                (
                    "mode",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("enum", str_array(&["raw", "test", "build"])),
                    ]),
                ),
                (
                    "timeoutSec",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(300)),
                    ]),
                ),
                ("sessionId", schema_opt_str(Some(1), 128)),
                ("challengeId", schema_opt_str(Some(1), 128)),
                ("approvalToken", schema_opt_str(Some(1), 256)),
            ]),
        ),
    ])
}

fn schema_repo_pulse() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![("cwd", schema_opt_str(None, 512))]),
        ),
    ])
}

fn schema_fs_undo() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![
                ("checkpointId", schema_opt_str(Some(1), 128)),
                (
                    "onlyPaths",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("maxItems", JsonValue::int(50)),
                        ("items", schema_opt_str(Some(1), 1024)),
                    ]),
                ),
                ("dryRun", JsonValue::obj(vec![("type", s("boolean"))])),
                ("force", JsonValue::obj(vec![("type", s("boolean"))])),
                ("cwd", schema_opt_str(None, 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
            ]),
        ),
    ])
}

fn schema_pad_get() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![
                ("repoRoot", schema_opt_str(Some(1), 512)),
                ("prefix", schema_opt_str(None, 128)),
                (
                    "limit",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(200)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_pad_set() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["key"])),
        (
            "properties",
            JsonValue::obj(vec![
                (
                    "action",
                    JsonValue::obj(vec![
                        ("type", s("string")),
                        ("enum", str_array(&["set", "delete"])),
                    ]),
                ),
                ("key", schema_opt_str(Some(1), 128)),
                ("value", schema_opt_str(None, 4096)),
                ("repoRoot", schema_opt_str(Some(1), 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
                (
                    "ttlMs",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1000)),
                        ("maximum", JsonValue::int(86_400_000)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_contract_drift() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![
                ("repoRoot", schema_opt_str(Some(1), 512)),
                ("sessionId", schema_opt_str(Some(1), 128)),
                (
                    "limit",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(200)),
                    ]),
                ),
                ("acknowledge", JsonValue::obj(vec![("type", s("boolean"))])),
            ]),
        ),
    ])
}

fn schema_git_slice() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![
                ("repoRoot", schema_opt_str(Some(1), 512)),
                (
                    "files",
                    JsonValue::obj(vec![
                        ("type", s("array")),
                        ("minItems", JsonValue::int(1)),
                        ("maxItems", JsonValue::int(80)),
                        ("items", schema_opt_str(Some(1), 512)),
                    ]),
                ),
                (
                    "timeoutMs",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(500)),
                        ("maximum", JsonValue::int(60_000)),
                    ]),
                ),
            ]),
        ),
    ])
}

fn schema_doc_pin() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        ("required", str_array(&["docKey", "content"])),
        (
            "properties",
            JsonValue::obj(vec![
                ("docKey", schema_opt_str(Some(1), 128)),
                ("content", schema_opt_str(Some(1), 500_000)),
                ("title", schema_opt_str(Some(1), 256)),
                ("version", schema_opt_str(None, 64)),
                ("sourceUrl", schema_opt_str(None, 1024)),
                ("projectRoot", schema_opt_str(Some(1), 512)),
            ]),
        ),
    ])
}

fn schema_doc_search() -> JsonValue {
    JsonValue::obj(vec![
        ("type", s("object")),
        ("additionalProperties", JsonValue::Bool(false)),
        (
            "properties",
            JsonValue::obj(vec![
                ("q", schema_opt_str(None, 512)),
                ("version", schema_opt_str(None, 64)),
                (
                    "limit",
                    JsonValue::obj(vec![
                        ("type", s("integer")),
                        ("minimum", JsonValue::int(1)),
                        ("maximum", JsonValue::int(50)),
                    ]),
                ),
                ("projectRoot", schema_opt_str(Some(1), 512)),
            ]),
        ),
    ])
}

const TOOLS: &[ToolDef] = &[
    ToolDef {
        name: "board_status",
        description: "Get active agents, file claims, conflicts, and open meeting rooms.",
        schema_fn: schema_board_status,
    },
    ToolDef {
        name: "claim_files",
        description: "Claim files or glob/repo-lock scope before editing.",
        schema_fn: schema_claim_files,
    },
    ToolDef {
        name: "release_files",
        description: "Release claimed files for a session.",
        schema_fn: schema_release_files,
    },
    ToolDef {
        name: "check_conflicts",
        description: "Check whether paths or a shell command conflict with other active sessions.",
        schema_fn: schema_check_conflicts,
    },
    ToolDef {
        name: "who_edits",
        description: "Check who is currently claiming or recently edited a specific file path.",
        schema_fn: schema_who_edits,
    },
    ToolDef {
        name: "room_inbox",
        description: "Read unread meeting room messages within the 600-token smart window.",
        schema_fn: schema_room_inbox,
    },
    ToolDef {
        name: "room_post",
        description: "Post a structured message to a meeting room.",
        schema_fn: schema_room_post,
    },
    ToolDef {
        name: "room_vote",
        description: "Cast a vote with rationale in a meeting room.",
        schema_fn: schema_room_vote,
    },
    ToolDef {
        name: "handoff_create",
        description: "Create a 5-field structured handoff and mark claims pending_handoff.",
        schema_fn: schema_handoff_create,
    },
    ToolDef {
        name: "handoff_accept",
        description: "Accept a pending handoff and atomically transfer claims to the receiving session.",
        schema_fn: schema_handoff_accept,
    },
    ToolDef {
        name: "file_read",
        description: "Read a file with 1-based N|content line numbers, sha256 hash, offset/limit window, and binary/budget guards.",
        schema_fn: schema_file_read,
    },
    ToolDef {
        name: "file_write",
        description: "Atomically write a file with BOM/CRLF/mode preservation, expectSha256 CAS lock, secret scan, and syntax validation.",
        schema_fn: schema_file_write,
    },
    ToolDef {
        name: "file_patch",
        description: "Patch a file with 7-strategy fuzzy matching, N| gutter stripping, auto-reindent, dryRun diff preview, and atomic write.",
        schema_fn: schema_file_patch,
    },
    ToolDef {
        name: "file_insert",
        description: "Insert text before/after an anchor or at a 1-based line number with CRLF preservation and dryRun preview.",
        schema_fn: schema_file_insert,
    },
    ToolDef {
        name: "file_batch",
        description: "Apply up to 25 atomic write/patch/insert operations across files with full preflight and rollback on failure.",
        schema_fn: schema_file_batch,
    },
    ToolDef {
        name: "fs_outline",
        description: "Extract structural symbols and line ranges (Lstart-Lend) for code, JSON, Markdown, Python, and HDL files.",
        schema_fn: schema_fs_outline,
    },
    ToolDef {
        name: "fs_search",
        description: "Fast sandboxed code search via ripgrep with enclosing symbol context and output guard.",
        schema_fn: schema_fs_search,
    },
    ToolDef {
        name: "cmd_run",
        description: "Execute a sandboxed non-interactive command with hardline guard, timeout process-group kill, test/build failure filtering, and strike tracking.",
        schema_fn: schema_cmd_run,
    },
    ToolDef {
        name: "repo_pulse",
        description: "Inspect repository git status, recent commits, build scripts, and 2-level tree without running full shell chains.",
        schema_fn: schema_repo_pulse,
    },
    ToolDef {
        name: "fs_undo",
        description: "Restore files from a shadow backup checkpoint via /api/native-agents.",
        schema_fn: schema_fs_undo,
    },
    ToolDef {
        name: "pad_get",
        description: "Read active TTL-bounded coordination notes from the shared_pad store.",
        schema_fn: schema_pad_get,
    },
    ToolDef {
        name: "pad_set",
        description: "Set or delete a redacted TTL-bounded entry in the shared_pad coordination store.",
        schema_fn: schema_pad_set,
    },
    ToolDef {
        name: "contract_drift",
        description: "Inspect or acknowledge cross-agent exported API contract drift alerts.",
        schema_fn: schema_contract_drift,
    },
    ToolDef {
        name: "git_slice",
        description: "Plan atomic git commit slices by session attribution or verify a file slice cleanly.",
        schema_fn: schema_git_slice,
    },
    ToolDef {
        name: "doc_pin",
        description: "Pin sanitized untrusted documentation into the per-repo FTS5 knowledge store.",
        schema_fn: schema_doc_pin,
    },
    ToolDef {
        name: "doc_search",
        description: "Search pinned FTS5 documentation or list pinned docs for the repository.",
        schema_fn: schema_doc_search,
    },
];

fn find_tool(name: &str) -> Option<&'static ToolDef> {
    TOOLS.iter().find(|t| t.name == name)
}

fn get_port() -> String {
    let raw = env::var("NINEROUTER_PORT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| env::var("PORT").ok().filter(|s| !s.trim().is_empty()))
        .unwrap_or_else(|| "20128".to_string());
    let trimmed = raw.trim();
    if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        trimmed.to_string()
    } else {
        "20128".to_string()
    }
}

fn validate_value_against_schema(
    val: &JsonValue,
    schema: &JsonValue,
    path_label: &str,
) -> Option<String> {
    if let Some(type_val) = schema.get("type") {
        let mut types: Vec<&str> = Vec::new();
        match type_val {
            JsonValue::String(ts) => types.push(ts.as_str()),
            JsonValue::Array(arr) => {
                for item in arr {
                    if let Some(ts) = item.as_str() {
                        types.push(ts);
                    }
                }
            }
            _ => {}
        }
        if !types.is_empty() {
            let actual_type = val.type_name();
            let matches = types.iter().any(|&t| {
                if t == "integer" {
                    val.is_integer()
                } else {
                    actual_type == t
                }
            });
            if !matches {
                return Some(format!(
                    "{} must be of type {}",
                    path_label,
                    types.join("|")
                ));
            }
        }
    }

    if let Some(enum_arr) = schema.get("enum").and_then(|v| v.as_array()) {
        if !enum_arr.iter().any(|e| e == val) {
            let joined: Vec<String> = enum_arr.iter().map(|e| e.to_string_value()).collect();
            return Some(format!(
                "{} must be one of: {}",
                path_label,
                joined.join(", ")
            ));
        }
    }

    if let Some(sv) = val.as_str() {
        if sv.contains('\0') {
            return Some(format!("{} must not contain NUL bytes", path_label));
        }
        if let Some(min_len) = schema.get("minLength").and_then(|v| v.as_i64()) {
            if (sv.trim().chars().count() as i64) < min_len {
                return Some(format!("{} must have length >= {}", path_label, min_len));
            }
        }
        if let Some(max_len) = schema.get("maxLength").and_then(|v| v.as_i64()) {
            if (sv.chars().count() as i64) > max_len {
                return Some(format!("{} must have length <= {}", path_label, max_len));
            }
        }
    }

    if let Some(num) = val.as_f64() {
        if let Some(min_v) = schema.get("minimum").and_then(|v| v.as_f64()) {
            if num < min_v {
                return Some(format!("{} must be >= {}", path_label, min_v));
            }
        }
        if let Some(max_v) = schema.get("maximum").and_then(|v| v.as_f64()) {
            if num > max_v {
                return Some(format!("{} must be <= {}", path_label, max_v));
            }
        }
    }

    if let Some(arr) = val.as_array() {
        if let Some(min_items) = schema.get("minItems").and_then(|v| v.as_i64()) {
            if (arr.len() as i64) < min_items {
                return Some(format!(
                    "{} must have at least {} items",
                    path_label, min_items
                ));
            }
        }
        if let Some(max_items) = schema.get("maxItems").and_then(|v| v.as_i64()) {
            if (arr.len() as i64) > max_items {
                return Some(format!(
                    "{} must have at most {} items",
                    path_label, max_items
                ));
            }
        }
        if let Some(item_schema) = schema.get("items") {
            for (i, item) in arr.iter().enumerate() {
                if let Some(err) =
                    validate_value_against_schema(item, item_schema, &format!("{}[{}]", path_label, i))
                {
                    return Some(err);
                }
            }
        }
    }

    if let Some(obj_entries) = val.as_object() {
        if let Some(props) = schema.get("properties") {
            if let Some(req_arr) = schema.get("required").and_then(|v| v.as_array()) {
                for rk in req_arr {
                    if let Some(rk_str) = rk.as_str() {
                        if val.get(rk_str).is_none() {
                            return Some(format!("{}.{} is required", path_label, rk_str));
                        }
                    }
                }
            }
            let disallow_extra = schema
                .get("additionalProperties")
                .and_then(|v| v.as_bool())
                == Some(false);
            for (k, v) in obj_entries {
                let prop_schema = props.get(k);
                if disallow_extra && prop_schema.is_none() {
                    return Some(format!("Unknown property: {}.{}", path_label, k));
                }
                if let Some(ps) = prop_schema {
                    if let Some(err) =
                        validate_value_against_schema(v, ps, &format!("{}.{}", path_label, k))
                    {
                        return Some(err);
                    }
                }
            }
        }
    }

    None
}

fn validate_tool_args(tool_name: &str, args: &JsonValue) -> Option<String> {
    let Some(tool) = find_tool(tool_name) else {
        return Some(format!("Unknown tool: {}", tool_name));
    };
    if !matches!(args, JsonValue::Object(_)) {
        return Some("arguments must be an object".to_string());
    }
    let schema = (tool.schema_fn)();
    validate_value_against_schema(args, &schema, "arguments")
}

fn json_rpc_result(id: JsonValue, result: JsonValue) -> JsonValue {
    JsonValue::obj(vec![
        ("jsonrpc", s("2.0")),
        ("id", id),
        ("result", result),
    ])
}

fn json_rpc_error(id: Option<&JsonValue>, code: i64, message: &str) -> JsonValue {
    let id_val = id.cloned().unwrap_or(JsonValue::Null);
    JsonValue::obj(vec![
        ("jsonrpc", s("2.0")),
        ("id", id_val),
        (
            "error",
            JsonValue::obj(vec![
                ("code", JsonValue::int(code)),
                ("message", s(message)),
            ]),
        ),
    ])
}

fn build_post_body(action: &str, args: &JsonValue, include_from: bool) -> JsonValue {
    let mut entries = Vec::new();
    entries.push(("action".to_string(), s(action)));
    if include_from {
        if let Some(sid) = args.get("sessionId") {
            entries.push(("from".to_string(), sid.clone()));
        }
    }
    if let Some(obj) = args.as_object() {
        for (k, v) in obj {
            entries.push((k.clone(), v.clone()));
        }
    }
    JsonValue::Object(entries)
}

struct HttpErr {
    message: String,
    details: JsonValue,
}

fn call_rest_api_with_timeout(
    method: &str,
    path_with_query: &str,
    body: Option<&JsonValue>,
    port: &str,
    timeout_ms: u64,
) -> Result<JsonValue, HttpErr> {
    let (status, text) = request_api_pooled(method, path_with_query, body, port, timeout_ms)
        .map_err(|e| HttpErr {
            message: e,
            details: JsonValue::Null,
        })?;

    let parsed = if text.trim().is_empty() {
        JsonValue::Object(Vec::new())
    } else {
        json::parse(&text).unwrap_or_else(|_| JsonValue::obj(vec![("raw", s(&text))]))
    };

    if !(200..300).contains(&status) {
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .filter(|m| !m.is_empty())
            .map(|m| m.to_string())
            .unwrap_or_else(|| format!("HTTP {}", status));
        return Err(HttpErr {
            message: msg,
            details: parsed,
        });
    }

    Ok(parsed)
}

fn call_rest_api(
    method: &str,
    path_with_query: &str,
    body: Option<&JsonValue>,
    port: &str,
) -> Result<JsonValue, HttpErr> {
    call_rest_api_with_timeout(method, path_with_query, body, port, HTTP_TIMEOUT_MS)
}

fn execute_tool(name: &str, args: &JsonValue, port: &str) -> Result<JsonValue, HttpErr> {
    match name {
        "board_status" => {
            let qs = match args.get("projectRoot").and_then(|v| v.as_str()) {
                Some(pr) if !pr.is_empty() => format!("?projectRoot={}", percent_encode_query(pr)),
                _ => String::new(),
            };
            call_rest_api("GET", &format!("/api/native-agents{}", qs), None, port)
        }
        "claim_files" => {
            let body = build_post_body("claim.add", args, false);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "release_files" => {
            let body = build_post_body("claim.release", args, false);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "check_conflicts" | "who_edits" => {
            let body = build_post_body("conflict.check", args, false);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "room_inbox" => {
            let body = build_post_body("room.read", args, false);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "room_post" => {
            let body = build_post_body("room.post", args, true);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "room_vote" => {
            let body = build_post_body("room.vote", args, true);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "handoff_create" => {
            let body = build_post_body("handoff.create", args, true);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "handoff_accept" => {
            let body = build_post_body("handoff.accept", args, false);
            call_rest_api("POST", "/api/native-agents", Some(&body), port)
        }
        "file_read" => exec_file_read(args).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "file_write" => exec_file_write(args, port).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "file_patch" => exec_file_patch(args, port).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "file_insert" => exec_file_insert(args, port).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "file_batch" => exec_file_batch(args, port).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "fs_outline" => exec_fs_outline(args).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "fs_search" => exec_fs_search(args).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "cmd_run" => exec_cmd_run(args, port).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "repo_pulse" => exec_repo_pulse(args).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "fs_undo" => exec_fs_undo(args, port).map_err(|e| HttpErr {
            message: e.message,
            details: e.details,
        }),
        "pad_get" => {
            let mut params = Vec::new();
            if let Some(rr) = args.get("repoRoot").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                params.push(format!("repoRoot={}", percent_encode_query(rr)));
            }
            if let Some(px) = args.get("prefix").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                params.push(format!("prefix={}", percent_encode_query(px)));
            }
            if let Some(lim) = args.get("limit").and_then(|v| v.as_i64()) {
                params.push(format!("limit={}", lim));
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            call_rest_api("GET", &format!("/api/native-agents/shared-pad{}", qs), None, port)
        }
        "pad_set" => {
            let mut entries = Vec::new();
            if let Some(obj) = args.as_object() {
                for (k, v) in obj {
                    entries.push((k.clone(), v.clone()));
                }
            }
            if args.get("sessionId").is_none() {
                if let Ok(sid) = env::var("NINEROUTER_SESSION_ID") {
                    let trimmed = sid.trim();
                    if !trimmed.is_empty() {
                        entries.push(("sessionId".to_string(), s(trimmed)));
                    }
                }
            }
            let body = JsonValue::Object(entries);
            call_rest_api("POST", "/api/native-agents/shared-pad", Some(&body), port)
        }
        "contract_drift" => {
            if args.get("acknowledge").and_then(|v| v.as_bool()) == Some(true) {
                let mut entries = vec![("action".to_string(), s("acknowledge"))];
                if let Some(rr) = args.get("repoRoot").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                    entries.push(("repoRoot".to_string(), s(rr)));
                }
                if let Some(sid) = args
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .filter(|x| !x.is_empty())
                    .map(|x| x.to_string())
                    .or_else(|| {
                        env::var("NINEROUTER_SESSION_ID")
                            .ok()
                            .map(|x| x.trim().to_string())
                            .filter(|x| !x.is_empty())
                    })
                {
                    entries.push(("sessionId".to_string(), s(&sid)));
                }
                if let Some(lim) = args.get("limit").and_then(|v| v.as_i64()) {
                    entries.push(("limit".to_string(), JsonValue::int(lim)));
                }
                let body = JsonValue::Object(entries);
                call_rest_api("POST", "/api/native-agents/contract-drift", Some(&body), port)
            } else {
                let mut params = Vec::new();
                if let Some(rr) = args.get("repoRoot").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                    params.push(format!("repoRoot={}", percent_encode_query(rr)));
                }
                if let Some(sid) = args.get("sessionId").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                    params.push(format!("sessionId={}", percent_encode_query(sid)));
                }
                if let Some(lim) = args.get("limit").and_then(|v| v.as_i64()) {
                    params.push(format!("limit={}", lim));
                }
                let qs = if params.is_empty() {
                    String::new()
                } else {
                    format!("?{}", params.join("&"))
                };
                call_rest_api("GET", &format!("/api/native-agents/contract-drift{}", qs), None, port)
            }
        }
        "git_slice" => {
            if args.get("files").and_then(|v| v.as_array()).is_some_and(|a| !a.is_empty()) {
                let timeout_ms = args
                    .get("timeoutMs")
                    .and_then(|v| v.as_i64())
                    .filter(|&t| t > 0)
                    .map(|t| (t as u64).saturating_add(2000).clamp(5000, 65_000))
                    .unwrap_or(30_000);
                call_rest_api_with_timeout("POST", "/api/native-agents/git-slice", Some(args), port, timeout_ms)
            } else {
                let qs = match args.get("repoRoot").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                    Some(rr) => format!("?repoRoot={}", percent_encode_query(rr)),
                    None => String::new(),
                };
                call_rest_api("GET", &format!("/api/native-agents/git-slice{}", qs), None, port)
            }
        }
        "doc_pin" => call_rest_api("POST", "/api/knowledge/doc-pin", Some(args), port),
        "doc_search" => {
            let mut params = Vec::new();
            if let Some(q) = args.get("q").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                params.push(format!("q={}", percent_encode_query(q)));
            }
            if let Some(ver) = args.get("version").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                params.push(format!("version={}", percent_encode_query(ver)));
            }
            if let Some(lim) = args.get("limit").and_then(|v| v.as_i64()) {
                params.push(format!("limit={}", lim));
            }
            if let Some(pr) = args.get("projectRoot").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
                params.push(format!("projectRoot={}", percent_encode_query(pr)));
            }
            let qs = if params.is_empty() {
                String::new()
            } else {
                format!("?{}", params.join("&"))
            };
            call_rest_api("GET", &format!("/api/knowledge/doc-pin{}", qs), None, port)
        }
        _ => Err(HttpErr {
            message: format!("Unknown tool: {}", name),
            details: JsonValue::Null,
        }),
    }
}

fn handle_json_rpc_message(msg: &JsonValue, port: &str) -> Option<JsonValue> {
    if !matches!(msg, JsonValue::Object(_))
        || msg.get("jsonrpc").and_then(|v| v.as_str()) != Some("2.0")
    {
        return Some(json_rpc_error(msg.get("id"), -32600, "Invalid Request"));
    }

    let id = msg.get("id");
    let is_notification = id.is_none();
    let method = match msg.get("method").and_then(|v| v.as_str()) {
        Some(m) if !m.is_empty() => m,
        _ => {
            return if is_notification {
                None
            } else {
                Some(json_rpc_error(id, -32600, "Invalid Request"))
            };
        }
    };

    if method == "notifications/initialized" || method.starts_with("notifications/") {
        return None;
    }

    let id_val = id.cloned().unwrap_or(JsonValue::Null);
    let params = msg.get("params");

    match method {
        "initialize" => Some(json_rpc_result(
            id_val,
            JsonValue::obj(vec![
                ("protocolVersion", s(PROTOCOL_VERSION)),
                (
                    "capabilities",
                    JsonValue::obj(vec![
                        ("tools", JsonValue::Object(Vec::new())),
                        ("resources", JsonValue::Object(Vec::new())),
                    ]),
                ),
                (
                    "serverInfo",
                    JsonValue::obj(vec![
                        ("name", s("9router-agent-board")),
                        ("version", s("2.0.0")),
                    ]),
                ),
            ]),
        )),
        "ping" => Some(json_rpc_result(id_val, JsonValue::Object(Vec::new()))),
        "tools/list" => {
            let tools_json: Vec<JsonValue> = TOOLS
                .iter()
                .map(|t| {
                    JsonValue::obj(vec![
                        ("name", s(t.name)),
                        ("description", s(t.description)),
                        ("inputSchema", (t.schema_fn)()),
                    ])
                })
                .collect();
            Some(json_rpc_result(
                id_val,
                JsonValue::obj(vec![("tools", JsonValue::Array(tools_json))]),
            ))
        }
        "tools/call" => {
            let tool_name = params.and_then(|p| p.get("name")).and_then(|v| v.as_str());
            let Some(name_str) = tool_name else {
                return Some(json_rpc_error(
                    Some(&id_val),
                    -32602,
                    "Unknown tool: undefined",
                ));
            };
            if find_tool(name_str).is_none() {
                return Some(json_rpc_error(
                    Some(&id_val),
                    -32602,
                    &format!("Unknown tool: {}", name_str),
                ));
            }
            let empty_args = JsonValue::Object(Vec::new());
            let tool_args = match params.and_then(|p| p.get("arguments")) {
                Some(JsonValue::Null) | None => &empty_args,
                Some(v) => v,
            };
            if let Some(err) = validate_tool_args(name_str, tool_args) {
                return Some(json_rpc_error(Some(&id_val), -32602, &err));
            }
            match execute_tool(name_str, tool_args, port) {
                Ok(result) => Some(json_rpc_result(
                    id_val,
                    JsonValue::obj(vec![
                        (
                            "content",
                            JsonValue::Array(vec![JsonValue::obj(vec![
                                ("type", s("text")),
                                ("text", s(&result.serialize())),
                            ])]),
                        ),
                        ("isError", JsonValue::Bool(false)),
                    ]),
                )),
                Err(err) => {
                    let err_payload = JsonValue::obj(vec![
                        ("error", s(&err.message)),
                        ("details", err.details),
                    ]);
                    Some(json_rpc_result(
                        id_val,
                        JsonValue::obj(vec![
                            (
                                "content",
                                JsonValue::Array(vec![JsonValue::obj(vec![
                                    ("type", s("text")),
                                    ("text", s(&err_payload.serialize())),
                                ])]),
                            ),
                            ("isError", JsonValue::Bool(true)),
                        ]),
                    ))
                }
            }
        }
        "resources/list" => Some(json_rpc_result(
            id_val,
            JsonValue::obj(vec![(
                "resources",
                JsonValue::Array(vec![JsonValue::obj(vec![
                    ("uri", s(RESOURCE_URI)),
                    ("name", s("Active Agent Board")),
                    (
                        "description",
                        s("Current active agents, claims, conflicts, and open meeting rooms."),
                    ),
                    ("mimeType", s("application/json")),
                ])]),
            )]),
        )),
        "resources/read" => {
            let uri = params
                .and_then(|p| p.get("uri"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if uri != RESOURCE_URI {
                return Some(json_rpc_error(
                    Some(&id_val),
                    -32002,
                    &format!("Resource not found: {}", uri),
                ));
            }
            match call_rest_api("GET", "/api/native-agents", None, port) {
                Ok(data) => Some(json_rpc_result(
                    id_val,
                    JsonValue::obj(vec![(
                        "contents",
                        JsonValue::Array(vec![JsonValue::obj(vec![
                            ("uri", s(RESOURCE_URI)),
                            ("mimeType", s("application/json")),
                            ("text", s(&data.serialize())),
                        ])]),
                    )]),
                )),
                Err(err) => Some(json_rpc_error(Some(&id_val), -32603, &err.message)),
            }
        }
        _ => {
            if is_notification {
                None
            } else {
                Some(json_rpc_error(
                    Some(&id_val),
                    -32601,
                    &format!("Method not found: {}", method),
                ))
            }
        }
    }
}

struct ServerState {
    port: String,
    framing: AtomicU8,
    stdout: Mutex<Stdout>,
}

fn send_frame(state: &ServerState, obj: &JsonValue) {
    let serialized = obj.serialize();
    let mut out = state.stdout.lock().unwrap_or_else(|e| e.into_inner());
    if state.framing.load(Ordering::Relaxed) == 1 {
        let header = format!("Content-Length: {}\r\n\r\n", serialized.len());
        let _ = out.write_all(header.as_bytes());
        let _ = out.write_all(serialized.as_bytes());
    } else {
        let _ = out.write_all(serialized.as_bytes());
        let _ = out.write_all(b"\n");
    }
    let _ = out.flush();
}

struct FrameParser {
    buf: Vec<u8>,
}

impl FrameParser {
    fn new() -> Self {
        Self { buf: Vec::new() }
    }

    fn feed(&mut self, chunk: &[u8]) -> Vec<Result<(u8, JsonValue), ()>> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        loop {
            let mut start = 0;
            while start < self.buf.len() && (self.buf[start] == b'\r' || self.buf[start] == b'\n')
            {
                start += 1;
            }
            if start > 0 {
                self.buf.drain(..start);
            }
            if self.buf.is_empty() {
                break;
            }

            let head_len = self.buf.len().min(64);
            let head_ascii = String::from_utf8_lossy(&self.buf[..head_len]);
            if head_ascii
                .get(..15)
                .is_some_and(|p| p.eq_ignore_ascii_case("content-length:"))
            {
                let (sep_idx, sep_len) =
                    if let Some(pos) = self.buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        (pos, 4)
                    } else if let Some(pos) = self.buf.windows(2).position(|w| w == b"\n\n") {
                        (pos, 2)
                    } else {
                        if self.buf.len() > 8192 {
                            self.buf.clear();
                            out.push(Err(()));
                        }
                        break;
                    };

                let header = String::from_utf8_lossy(&self.buf[..sep_idx]);
                let content_len = header.lines().find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("content-length") {
                        v.trim().parse::<usize>().ok()
                    } else {
                        None
                    }
                });
                let Some(len) = content_len else {
                    self.buf.drain(..sep_idx + sep_len);
                    out.push(Err(()));
                    continue;
                };
                if len > MAX_LINE_BYTES {
                    self.buf.drain(..sep_idx + sep_len);
                    out.push(Err(()));
                    continue;
                }
                let total = sep_idx + sep_len + len;
                if self.buf.len() < total {
                    break;
                }
                let body = std::str::from_utf8(&self.buf[sep_idx + sep_len..total])
                    .map(|s| s.to_string());
                self.buf.drain(..total);
                match body.ok().and_then(|s| json::parse(&s).ok()) {
                    Some(val) => out.push(Ok((1, val))),
                    None => out.push(Err(())),
                }
            } else {
                let Some(nl) = self.buf.iter().position(|&b| b == b'\n') else {
                    if self.buf.len() > MAX_LINE_BYTES {
                        self.buf.clear();
                        out.push(Err(()));
                    }
                    break;
                };
                if nl > MAX_LINE_BYTES {
                    self.buf.drain(..=nl);
                    out.push(Err(()));
                    continue;
                }
                let line_res = std::str::from_utf8(&self.buf[..nl]).map(|s| s.trim().to_string());
                self.buf.drain(..=nl);
                if let Ok(trimmed) = line_res {
                    if trimmed.is_empty() {
                        continue;
                    }
                    match json::parse(&trimmed) {
                        Ok(val) => out.push(Ok((0, val))),
                        Err(()) => out.push(Err(())),
                    }
                } else {
                    out.push(Err(()));
                }
            }
        }
        out
    }
}

fn dispatch_message(state: &ServerState, msg: JsonValue) {
    if let Some(resp) = handle_json_rpc_message(&msg, &state.port) {
        send_frame(state, &resp);
    }
}

fn main() {
    if env::args().skip(1).any(|a| a == "--version" || a == "-V") {
        println!("{}", VERSION);
        return;
    }

    let state = ServerState {
        port: get_port(),
        framing: AtomicU8::new(0),
        stdout: Mutex::new(io::stdout()),
    };

    let mut parser = FrameParser::new();
    let mut stdin = io::stdin();
    let mut chunk = [0u8; 8192];

    loop {
        match stdin.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                for item in parser.feed(&chunk[..n]) {
                    match item {
                        Ok((mode, val)) => {
                            state.framing.store(mode, Ordering::Relaxed);
                            match val {
                                JsonValue::Array(items) => {
                                    for entry in items {
                                        dispatch_message(&state, entry);
                                    }
                                }
                                other => dispatch_message(&state, other),
                            }
                        }
                        Err(()) => {
                            send_frame(&state, &json_rpc_error(None, -32700, "Parse error"));
                        }
                    }
                }
            }
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_initialize_and_notifications() {
        let init_req = json::parse(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let resp = handle_json_rpc_message(&init_req, "20128").unwrap();
        let result = resp.get("result").unwrap();
        assert_eq!(
            result.get("protocolVersion").and_then(|v| v.as_str()),
            Some("2024-11-05")
        );
        assert_eq!(
            result
                .get("serverInfo")
                .and_then(|v| v.get("name"))
                .and_then(|v| v.as_str()),
            Some("9router-agent-board")
        );
        assert_eq!(
            result
                .get("serverInfo")
                .and_then(|v| v.get("version"))
                .and_then(|v| v.as_str()),
            Some("2.0.0")
        );

        let notif = json::parse(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).unwrap();
        assert!(handle_json_rpc_message(&notif, "20128").is_none());
    }

    #[test]
    fn test_tools_list_exact_26() {
        let req = json::parse(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#).unwrap();
        let resp = handle_json_rpc_message(&req, "20128").unwrap();
        let tools = resp
            .get("result")
            .and_then(|r| r.get("tools"))
            .and_then(|t| t.as_array())
            .unwrap();
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(|n| n.as_str()))
            .collect();
        assert_eq!(
            names,
            vec![
                "board_status",
                "claim_files",
                "release_files",
                "check_conflicts",
                "who_edits",
                "room_inbox",
                "room_post",
                "room_vote",
                "handoff_create",
                "handoff_accept",
                "file_read",
                "file_write",
                "file_patch",
                "file_insert",
                "file_batch",
                "fs_outline",
                "fs_search",
                "cmd_run",
                "repo_pulse",
                "fs_undo",
                "pad_get",
                "pad_set",
                "contract_drift",
                "git_slice",
                "doc_pin",
                "doc_search",
            ]
        );
    }

    #[test]
    fn test_validation_rules() {
        let bad_claim = json::parse(r#"{"sessionId":"s1","paths":["a.js"],"extra":1}"#).unwrap();
        assert!(validate_tool_args("claim_files", &bad_claim)
            .unwrap()
            .contains("Unknown property"));

        let bad_lease =
            json::parse(r#"{"sessionId":"s1","paths":["a.js"],"leaseMinutes":1.5}"#).unwrap();
        assert!(validate_tool_args("claim_files", &bad_lease)
            .unwrap()
            .contains("integer"));

        let bad_nul = json::parse("{\"path\":\"a\\u0000b\"}").unwrap();
        assert!(validate_tool_args("who_edits", &bad_nul)
            .unwrap()
            .contains("NUL"));

        let bad_trim = json::parse(r#"{"path":"   "}"#).unwrap();
        assert!(validate_tool_args("who_edits", &bad_trim)
            .unwrap()
            .contains("length >= 1"));

        let valid_handoff = json::parse(
            r#"{"roomId":"r1","sessionId":"s1","ticket":{"completed":{"a":1},"remaining":["b"],"dead_ends":"none","verify_cmd":"npm test","next_action":"ship"}}"#,
        )
        .unwrap();
        assert_eq!(validate_tool_args("handoff_create", &valid_handoff), None);

        let valid_ranges_str = json::parse(r#"{"path":"a.js","ranges":"1-10,20-30"}"#).unwrap();
        assert_eq!(validate_tool_args("file_read", &valid_ranges_str), None);
        let valid_ranges_arr = json::parse(r#"{"path":"a.js","ranges":["1-10","20-30"]}"#).unwrap();
        assert_eq!(validate_tool_args("file_read", &valid_ranges_arr), None);

        let valid_patch =
            json::parse(r#"{"path":"a.js","old":"a","new":"b","validateSyntax":false}"#).unwrap();
        assert_eq!(validate_tool_args("file_patch", &valid_patch), None);

        let valid_cmd =
            json::parse(r#"{"command":"cargo test","mode":"test","timeoutSec":30}"#).unwrap();
        assert_eq!(validate_tool_args("cmd_run", &valid_cmd), None);
    }

    #[test]
    fn test_resources_list_and_unknown_uri() {
        let list_req =
            json::parse(r#"{"jsonrpc":"2.0","id":3,"method":"resources/list"}"#).unwrap();
        let resp = handle_json_rpc_message(&list_req, "20128").unwrap();
        let resources = resp
            .get("result")
            .and_then(|r| r.get("resources"))
            .and_then(|a| a.as_array())
            .unwrap();
        assert_eq!(
            resources[0].get("uri").and_then(|v| v.as_str()),
            Some("9router://board/active")
        );

        let read_bad = json::parse(
            r#"{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"uri":"9router://nope"}}"#,
        )
        .unwrap();
        let err_resp = handle_json_rpc_message(&read_bad, "20128").unwrap();
        assert_eq!(
            err_resp
                .get("error")
                .and_then(|e| e.get("code"))
                .and_then(|c| c.as_i64()),
            Some(-32002)
        );
    }

    #[test]
    fn test_frame_parser_jsonl_and_content_length() {
        let mut parser = FrameParser::new();
        let body = r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;
        let framed = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let res1 = parser.feed(&framed.as_bytes()[..12]);
        assert!(res1.is_empty());
        let res2 = parser.feed(&framed.as_bytes()[12..]);
        assert_eq!(res2.len(), 1);
        let (mode1, msg1) = res2[0].as_ref().unwrap();
        assert_eq!(*mode1, 1);
        assert_eq!(msg1.get("method").and_then(|v| v.as_str()), Some("ping"));

        let res3 = parser.feed(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n");
        assert_eq!(res3.len(), 1);
        let (mode2, msg2) = res3[0].as_ref().unwrap();
        assert_eq!(*mode2, 0);
        assert_eq!(
            msg2.get("method").and_then(|v| v.as_str()),
            Some("tools/list")
        );
    }
}
