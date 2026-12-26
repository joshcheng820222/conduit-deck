use std::collections::HashMap;

use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use conduit_deck_shared::models::{IxNodePair, RuleGroup, MAX_EXTRA_EGRESS_STAGES};
use conduit_deck_shared::protocol::{
    CreateRuleRequest, McpSettingsView, RuleLatencyReport, UpdateRuleRequest,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::api::{
    build_overview_response, create_rule_internal, delete_rule_internal, replace_ix_pairs_internal,
    toggle_rule_internal, update_rule_internal, AppState,
};

#[derive(Debug, Deserialize, Default)]
pub struct McpQuery {
    #[serde(default)]
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct JsonRpcRequest {
    #[serde(default)]
    pub jsonrpc: Option<String>,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

fn cors_response(mut resp: Response) -> Response {
    let headers = resp.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("POST, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Authorization, Mcp-Session-Id"),
    );
    headers.insert(
        HeaderName::from_static("mcp-protocol-version"),
        HeaderValue::from_static("2025-03-26"),
    );
    resp
}

pub async fn handle_mcp_options() -> Response {
    cors_response(StatusCode::NO_CONTENT.into_response())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_mcp_token<'a>(headers: &'a HeaderMap, query: &'a McpQuery) -> Option<&'a str> {
    if let Some(auth) = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        if let Some(rest) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) {
            let trimmed = rest.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    query
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

async fn authorize_mcp(
    state: &AppState,
    headers: &HeaderMap,
    query: &McpQuery,
) -> Result<McpSettingsView, Response> {
    let cfg = state.db.get_mcp_settings().await.map_err(|e| {
        cors_response((StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())
    })?;

    if !cfg.enabled || cfg.api_token.trim().is_empty() {
        return Err(cors_response(
            (
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "MCP service is disabled" })),
            )
                .into_response(),
        ));
    }

    let Some(provided) = extract_mcp_token(headers, query) else {
        return Err(cors_response(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Missing MCP Bearer token" })),
            )
                .into_response(),
        ));
    };

    if !constant_time_eq(provided.as_bytes(), cfg.api_token.trim().as_bytes()) {
        return Err(cors_response(
            (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "Invalid MCP Bearer token" })),
            )
                .into_response(),
        ));
    }

    Ok(cfg)
}

fn rpc_ok(id: Value, result: Value) -> Response {
    cors_response(
        (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result
            })),
        )
            .into_response(),
    )
}

fn rpc_err(id: Value, code: i64, message: impl Into<String>) -> Response {
    cors_response(
        (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": code,
                    "message": message.into()
                }
            })),
        )
            .into_response(),
    )
}

fn tool_text(payload: &Value) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": serde_json::to_string_pretty(payload).unwrap_or_else(|_| payload.to_string())
            }
        ],
        "isError": false
    })
}

fn tool_error(msg: impl Into<String>) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": msg.into()
            }
        ],
        "isError": true
    })
}

fn hop_endpoint_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "node_id": { "type": "integer" },
            "port": { "type": "integer" },
            "outbound_ip": { "type": ["string", "null"] },
            "enabled": { "type": "boolean" }
        },
        "required": ["node_id"]
    })
}

fn egress_stage_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "nodes": {
                "type": "array",
                "items": hop_endpoint_schema()
            },
            "load_balance_strategy": { "type": "string", "enum": ["first", "failover", "round_robin", "smart"] },
            "proxy_protocol": { "type": "boolean" }
        },
        "required": ["nodes"]
    })
}

fn target_item_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "host": { "type": "string" },
            "port": { "type": "integer" },
            "enabled": { "type": "boolean" },
            "landing_node_id": { "type": "integer" },
            "landing_protocol": {
                "type": "string",
                "enum": ["ss", "socks", "snell", "anytls", "wg"]
            }
        },
        "required": ["host", "port"]
    })
}

fn tool_definitions() -> Value {
    Value::Array(vec![
        json!({
            "name": "get_overview",
            "description": "获取 ConduitDeck 面板运行总览：节点与规则统计、活跃连接数、累计流量、各规则端内 1.1.1.1 延迟，以及脱敏节点和规则快照。",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "list_nodes",
            "description": "列出所有纳管节点及其角色（entry/exit/relay/egress/overseas_direct/landing）、所属国家代码（country）、监听协议栈（ipv4/ipv6/dual）、出站禁用协议（blocked_protocols）、IX 配对节点 ID 列表（paired_ix_node_ids）、落地协议摘要（landing_protocols）、在线状态、CPU/内存、连接数、安全健康度、上报网卡 IPv4 及端口异常（已脱敏 token 与代理密码）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "role": { "type": "string", "enum": ["entry", "exit", "relay", "egress", "overseas_direct", "landing"] },
                    "online_only": { "type": "boolean" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "list_ix_pairs",
            "description": "列出所有已配置的前置入口（entry）与 IX 出口（exit）联通配对关系。",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "set_ix_pairs",
            "description": "全量替换前置入口（entry）与 IX 出口（exit）的联通配对列表。（只读模式下禁止调用）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "pairs": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "entry_node_id": { "type": "integer" },
                                "exit_node_id": { "type": "integer" }
                            },
                            "required": ["entry_node_id", "exit_node_id"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["pairs"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "list_rules",
            "description": "列出所有专线或单跳直连转发规则，含分组（dedicated_only/with_landing/dns_relay/telegram_relay/other）、端口、目标、流量统计与端内延迟。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rule_group": {
                        "type": "string",
                        "enum": ["dedicated_only", "with_landing", "dns_relay", "telegram_relay", "other"]
                    },
                    "mode": { "type": "string", "enum": ["ix_chain", "direct"] }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "get_live_traffic",
            "description": "获取最近 10 分钟与当前的实时转发吞吐（字节/秒），按单条规则和单台节点拆分。",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }),
        json!({
            "name": "toggle_rule",
            "description": "启用或暂停指定 ID 的转发规则，并立即同步推送到入口与出口节点。（只读模式下禁止调用）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rule_id": { "type": "integer", "description": "规则 ID" }
                },
                "required": ["rule_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "create_rule",
            "description": format!("创建一条支持多入口、多 IX 中继及最多 {MAX_EXTRA_EGRESS_STAGES} 跳额外受控出口（每跳可独立配置故障转移、轮询或最低延迟智能选路）的转发规则，自动校端口冲突并实时推送到节点。（只读模式下禁止调用）"),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "mode": { "type": "string", "enum": ["ix_chain", "direct"] },
                    "protocol": { "type": "string", "enum": ["tcp", "udp", "tcp_udp"] },
                    "rule_group": {
                        "type": "string",
                        "enum": ["dedicated_only", "with_landing", "dns_relay", "telegram_relay", "other"]
                    },
                    "entry_node_id": { "type": "integer" },
                    "listen_port": { "type": "integer", "description": "留空则从节点端口池自动分配" },
                    "entry_outbound_ip": { "type": "string" },
                    "exit_node_id": { "type": "integer", "description": "IX 专线模式必填（或传入 exit_hops）" },
                    "ix_port": { "type": "integer", "description": "IX 专线中继端口，留空自动分配" },
                    "exit_outbound_ip": { "type": "string" },
                    "ix_proxy_protocol": { "type": "boolean" },
                    "egress_node_id": { "type": "integer", "description": "可选：追加一跳受控出口节点（2跳或3跳落地）" },
                    "egress_port": { "type": "integer", "description": "出口节点中继端口，留空自动分配" },
                    "egress_outbound_ip": { "type": "string", "description": "可选：出口节点出站源 IPv4" },
                    "egress_proxy_protocol": { "type": "boolean" },
                    "entry_hops": {
                        "type": "array",
                        "description": "可选：多前置入口节点列表（留空则兼容单入口参数）",
                        "items": hop_endpoint_schema()
                    },
                    "exit_hops": {
                        "type": "array",
                        "description": "可选：多 IX 出口中继节点列表（ix_chain 模式使用）",
                        "items": hop_endpoint_schema()
                    },
                    "ix_load_balance_strategy": { "type": "string", "enum": ["first", "failover", "round_robin", "smart"] },
                    "egress_stages": {
                        "type": "array",
                        "description": format!("可选：最多 {MAX_EXTRA_EGRESS_STAGES} 跳额外受控出口段（每段支持多节点与独立调度策略）"),
                        "maxItems": MAX_EXTRA_EGRESS_STAGES,
                        "items": egress_stage_schema()
                    },
                    "targets": {
                        "type": "array",
                        "items": target_item_schema()
                    },
                    "load_balance_strategy": { "type": "string", "enum": ["first", "failover", "round_robin", "smart"] },
                    "proxy_protocol_send": { "type": "string", "enum": ["off", "v1", "v2"] },
                    "remark": { "type": "string" }
                },
                "required": ["name", "mode", "protocol", "targets"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "update_rule",
            "description": "修改现有转发规则的名称、分组、启停状态、多跳节点与负载均衡策略、目标列表或备注。（只读模式下禁止调用）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rule_id": { "type": "integer" },
                    "name": { "type": "string" },
                    "enabled": { "type": "boolean" },
                    "mode": { "type": "string", "enum": ["ix_chain", "direct"] },
                    "protocol": { "type": "string", "enum": ["tcp", "udp", "tcp_udp"] },
                    "rule_group": {
                        "type": "string",
                        "enum": ["dedicated_only", "with_landing", "dns_relay", "telegram_relay", "other"]
                    },
                    "entry_node_id": { "type": "integer" },
                    "listen_port": { "type": "integer" },
                    "entry_outbound_ip": { "type": ["string", "null"] },
                    "exit_node_id": { "type": ["integer", "null"] },
                    "ix_port": { "type": ["integer", "null"] },
                    "exit_outbound_ip": { "type": ["string", "null"] },
                    "ix_proxy_protocol": { "type": "boolean" },
                    "egress_node_id": { "type": ["integer", "null"], "description": "追加一跳出口节点 ID（传 null 取消追加跳）" },
                    "egress_port": { "type": ["integer", "null"], "description": "出口节点中继端口（传 null 自动分配）" },
                    "egress_outbound_ip": { "type": ["string", "null"] },
                    "egress_proxy_protocol": { "type": "boolean" },
                    "entry_hops": {
                        "type": "array",
                        "items": hop_endpoint_schema()
                    },
                    "exit_hops": {
                        "type": "array",
                        "items": hop_endpoint_schema()
                    },
                    "ix_load_balance_strategy": { "type": "string", "enum": ["first", "failover", "round_robin", "smart"] },
                    "egress_stages": {
                        "type": "array",
                        "maxItems": MAX_EXTRA_EGRESS_STAGES,
                        "items": egress_stage_schema()
                    },
                    "targets": {
                        "type": "array",
                        "items": target_item_schema()
                    },
                    "load_balance_strategy": { "type": "string", "enum": ["first", "failover", "round_robin", "smart"] },
                    "proxy_protocol_send": { "type": "string", "enum": ["off", "v1", "v2"] },
                    "remark": { "type": "string" }
                },
                "required": ["rule_id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "delete_rule",
            "description": "删除指定 ID 的转发规则并通知节点释放监听端口。（只读模式下禁止调用）",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rule_id": { "type": "integer" }
                },
                "required": ["rule_id"],
                "additionalProperties": false
            }
        }),
    ])
}

fn redact_node_view(v: &conduit_deck_shared::protocol::NodeView) -> Value {
    json!({
        "id": v.node.id,
        "name": v.node.name,
        "role": v.node.role,
        "ip_stack": v.node.ip_stack,
        "public_ip": v.node.public_ip,
        "private_ip": v.node.private_ip,
        "region": v.node.region,
        "country": v.node.country,
        "line_tag": v.node.line_tag,
        "port_range": v.node.port_range,
        "remark": v.node.remark,
        "is_po_intranet": v.node.is_po_intranet,
        "blocked_protocols": v.node.blocked_protocols,
        "paired_ix_node_ids": v.paired_ix_node_ids,
        "tcp_tuning": v.node.tcp_tuning,
        "tcp_state": v.runtime.tcp_state,
        "landing_protocols": v.runtime.landing_protocols,
        "online": v.runtime.online,
        "ws_connected": v.runtime.ws_connected,
        "last_seen": v.runtime.last_seen,
        "node_version": v.runtime.node_version,
        "cpu_usage": v.runtime.cpu_usage,
        "mem_usage": v.runtime.mem_usage,
        "active_connections": v.runtime.active_connections,
        "uptime_secs": v.runtime.uptime_secs,
        "interfaces": v.runtime.interfaces,
        "listener_errors": v.runtime.listener_errors,
        "security_health": v.runtime.security_health,
        "rule_count": v.rule_count,
        "traffic_quota": v.traffic_quota
    })
}

async fn execute_tool(state: &AppState, cfg: &McpSettingsView, name: &str, args: Value) -> Value {
    let is_write = matches!(
        name,
        "toggle_rule" | "create_rule" | "update_rule" | "delete_rule" | "set_ix_pairs"
    );
    if is_write && cfg.read_only {
        return tool_error("MCP 当前处于只读模式，禁止执行写入或修改操作");
    }

    match name {
        "get_overview" => match build_overview_response(state).await {
            Ok(ov) => {
                let redacted_nodes: Vec<Value> = ov.nodes.iter().map(redact_node_view).collect();
                tool_text(&json!({
                    "total_nodes": ov.total_nodes,
                    "online_nodes": ov.online_nodes,
                    "entry_nodes": ov.entry_nodes,
                    "exit_nodes": ov.exit_nodes,
                    "total_rules": ov.total_rules,
                    "active_rules": ov.active_rules,
                    "ix_chain_rules": ov.ix_chain_rules,
                    "active_connections": ov.active_connections,
                    "total_upload_bytes": ov.total_upload_bytes,
                    "total_download_bytes": ov.total_download_bytes,
                    "nodes": redacted_nodes,
                    "rules": ov.rules,
                    "rule_latencies": ov.rule_latencies
                }))
            }
            Err(e) => tool_error(e.message),
        },
        "list_nodes" => match state.db.list_node_views().await {
            Ok(mut views) => {
                crate::api::attach_node_live_state(state, &mut views).await;
                let role_filter = args.get("role").and_then(|v| v.as_str());
                let online_only = args
                    .get("online_only")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let items: Vec<Value> = views
                    .iter()
                    .filter(|v| role_filter.is_none_or(|rf| v.node.role.as_str() == rf))
                    .filter(|v| !online_only || v.runtime.online)
                    .map(redact_node_view)
                    .collect();
                tool_text(&json!({ "nodes": items }))
            }
            Err(e) => tool_error(e.to_string()),
        },
        "list_rules" => match state.db.list_rules().await {
            Ok(rules) => {
                let group_filter = args
                    .get("rule_group")
                    .and_then(|v| v.as_str())
                    .map(RuleGroup::from_db_str);
                let mode_filter = args.get("mode").and_then(|v| v.as_str());
                let latencies = state.telemetry.snapshot_latencies().await;
                let lat_map: HashMap<i64, RuleLatencyReport> =
                    latencies.into_iter().map(|l| (l.rule_id, l)).collect();

                let items: Vec<Value> = rules
                    .into_iter()
                    .filter(|r| group_filter.is_none_or(|g| r.rule_group == g))
                    .filter(|r| mode_filter.is_none_or(|m| r.mode.as_str() == m))
                    .map(|r| {
                        let lat = lat_map.get(&r.id);
                        json!({
                            "rule": r,
                            "latency": lat
                        })
                    })
                    .collect();
                tool_text(&json!({ "rules": items }))
            }
            Err(e) => tool_error(e.to_string()),
        },
        "get_live_traffic" => {
            let snap = state.telemetry.snapshot().await;
            tool_text(&json!(snap))
        }
        "toggle_rule" => {
            let Some(rule_id) = args.get("rule_id").and_then(|v| v.as_i64()) else {
                return tool_error("缺少整数参数 rule_id");
            };
            match toggle_rule_internal(state, rule_id).await {
                Ok(rule) => tool_text(&json!({ "rule": rule })),
                Err(e) => tool_error(e.message),
            }
        }
        "create_rule" => match serde_json::from_value::<CreateRuleRequest>(args) {
            Ok(req) => match create_rule_internal(state, req).await {
                Ok(rule) => tool_text(&json!({ "created": rule })),
                Err(e) => tool_error(e.message),
            },
            Err(e) => tool_error(format!("参数格式错误: {e}")),
        },
        "update_rule" => {
            let Some(rule_id) = args.get("rule_id").and_then(|v| v.as_i64()) else {
                return tool_error("缺少整数参数 rule_id");
            };
            match serde_json::from_value::<UpdateRuleRequest>(args) {
                Ok(req) => match update_rule_internal(state, rule_id, req).await {
                    Ok(rule) => tool_text(&json!({ "updated": rule })),
                    Err(e) => tool_error(e.message),
                },
                Err(e) => tool_error(format!("参数格式错误: {e}")),
            }
        }
        "list_ix_pairs" => match state.db.list_ix_pairs().await {
            Ok(pairs) => tool_text(&json!({ "pairs": pairs })),
            Err(e) => tool_error(format!("数据库查询失败: {e}")),
        },
        "set_ix_pairs" => {
            let pairs_val = args.get("pairs").cloned().unwrap_or_else(|| json!([]));
            match serde_json::from_value::<Vec<IxNodePair>>(pairs_val) {
                Ok(pairs) => match replace_ix_pairs_internal(state, &pairs).await {
                    Ok(saved) => tool_text(&json!({ "pairs": saved })),
                    Err(e) => tool_error(e.message),
                },
                Err(e) => tool_error(format!("参数格式错误: {e}")),
            }
        }
        "delete_rule" => {
            let Some(rule_id) = args.get("rule_id").and_then(|v| v.as_i64()) else {
                return tool_error("缺少整数参数 rule_id");
            };
            match delete_rule_internal(state, rule_id).await {
                Ok(()) => tool_text(&json!({ "deleted_rule_id": rule_id })),
                Err(e) => tool_error(e.message),
            }
        }
        _ => tool_error(format!("未知工具: {name}")),
    }
}

pub async fn handle_mcp_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<McpQuery>,
    Json(req): Json<JsonRpcRequest>,
) -> Response {
    let cfg = match authorize_mcp(&state, &headers, &query).await {
        Ok(c) => c,
        Err(resp) => return resp,
    };

    if req.jsonrpc.as_deref().is_some_and(|v| v != "2.0") {
        let id = req.id.unwrap_or(Value::Null);
        return rpc_err(id, -32600, "Unsupported JSON-RPC version");
    }

    let Some(id) = req.id else {
        // JSON-RPC notifications (such as notifications/initialized) do not expect a result body
        return cors_response(StatusCode::ACCEPTED.into_response());
    };

    match req.method.as_str() {
        "initialize" => {
            let requested_version = req
                .params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .filter(|v| matches!(*v, "2024-11-05" | "2025-03-26"))
                .unwrap_or("2025-03-26");
            rpc_ok(
                id,
                json!({
                    "protocolVersion": requested_version,
                    "capabilities": {
                        "tools": {
                            "listChanged": false
                        }
                    },
                    "serverInfo": {
                        "name": "conduit-deck-mcp",
                        "version": env!("CARGO_PKG_VERSION")
                    }
                }),
            )
        }
        "ping" => rpc_ok(id, json!({})),
        "tools/list" => rpc_ok(id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let Some(tool_name) = req.params.get("name").and_then(|v| v.as_str()) else {
                return rpc_err(id, -32602, "Missing tool name");
            };
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let res = execute_tool(&state, &cfg, tool_name, args).await;
            rpc_ok(id, res)
        }
        _ => rpc_err(id, -32601, format!("Method not found: {}", req.method)),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::Arc;

    use axum::body::to_bytes;
    use conduit_deck_shared::models::{IpStack, NodeRole, Protocol, RuleMode, RuleTarget};
    use conduit_deck_shared::protocol::CreateNodeRequest;

    use super::*;
    use crate::api::LoginThrottle;
    use crate::db::Db;
    use crate::hub::WsHub;
    use crate::notifier::TelegramNotifier;
    use crate::telemetry::TrafficTelemetry;

    async fn test_state() -> AppState {
        let db = Db::connect(":memory:").await.expect("in-memory db");
        let notifier = TelegramNotifier::new(db.clone());
        AppState {
            db,
            hub: WsHub::new(),
            jwt_secret: "secret".into(),
            revision: Arc::new(AtomicU64::new(1)),
            login_throttle: LoginThrottle::default(),
            install_script_path: PathBuf::from("install.sh"),
            ss_rust_script_path: PathBuf::from("scripts/ss-rust.sh"),
            telemetry: TrafficTelemetry::new(),
            notifier,
            landing_jobs: Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new())),
            landing_auto_deploying: Arc::new(tokio::sync::Mutex::new(std::collections::HashSet::new())),
        }
    }

    async fn json_body(resp: Response) -> Value {
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn mcp_enforces_disabled_bearer_auth_group_filter_and_read_only() {
        let state = test_state().await;

        let mut hdrs = HeaderMap::new();
        hdrs.insert(
            header::AUTHORIZATION,
            HeaderValue::from_static("Bearer rdm_test_token"),
        );

        // Disabled by default -> 403
        let disabled_resp = handle_mcp_post(
            State(state.clone()),
            hdrs.clone(),
            Query(McpQuery::default()),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(1)),
                method: "ping".into(),
                params: Value::Null,
            }),
        )
        .await;
        assert_eq!(disabled_resp.status(), StatusCode::FORBIDDEN);

        // Enable MCP in read-only mode
        state
            .db
            .upsert_mcp_settings(true, true, "rdm_test_token")
            .await
            .expect("enable mcp");

        // Wrong token -> 401
        let bad_resp = handle_mcp_post(
            State(state.clone()),
            HeaderMap::new(),
            Query(McpQuery {
                token: Some("wrong".into()),
            }),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(1)),
                method: "ping".into(),
                params: Value::Null,
            }),
        )
        .await;
        assert_eq!(bad_resp.status(), StatusCode::UNAUTHORIZED);

        // Create sample node & grouped rules
        let entry = state
            .db
            .create_node(
                &CreateNodeRequest {
                    name: "Entry-HK".into(),
                    role: NodeRole::Relay,
                    ip_stack: IpStack::Ipv4,
                    public_ip: "1.2.3.4".into(),
                    private_ip: String::new(),
                    region: "HK".into(),
                    country: Some("HK".into()),
                    line_tag: String::new(),
                    port_range: "20000-20010".into(),
                    remark: String::new(),
                    is_po_intranet: false,
                    proxy_protocol: String::new(),
                    proxy_host: String::new(),
                    proxy_port: None,
                    proxy_username: String::new(),
                    proxy_password: "secret-proxy-password".into(),
                    disable_terminal: false,
                    traffic_quota_cycle: Default::default(),
                    traffic_limit_bytes: None,
                    traffic_count_mode: Default::default(),
                    traffic_reset_day: 1,
                    traffic_reset_month: 1,
                    initial_used_bytes: None,
                    blocked_protocols: None,
                    landing_desired_protocols: Vec::new(),
                    paired_ix_node_ids: None,
                    tcp_tuning: None,
                    edge_enabled: false,
                    edge_region: None,
                    edge_http_port: 80,
                    edge_https_port: 443,
                },
                "node-secret-token",
            )
            .await
            .unwrap();

        let rule = create_rule_internal(
            &state,
            CreateRuleRequest {
                name: "DNS-HK".into(),
                enabled: true,
                mode: RuleMode::Direct,
                protocol: Protocol::Udp,
                entry_node_id: entry.id,
                listen_port: Some(20001),
                entry_outbound_ip: None,
                exit_node_id: None,
                ix_port: None,
                exit_outbound_ip: None,
                egress_node_id: None,
                egress_port: None,
                egress_outbound_ip: None,
                egress_proxy_protocol: false,
                entry_hops: Vec::new(),
                exit_hops: Vec::new(),
                ix_load_balance_strategy: Default::default(),
                egress_stages: Vec::new(),
                targets: vec![RuleTarget {
                    host: "1.1.1.1".into(),
                    port: 53,
                    enabled: true,
                    landing_node_id: None,
                    landing_protocol: None,
                }],
                load_balance_strategy: Default::default(),
                proxy_protocol_send: Default::default(),
                ix_proxy_protocol: false,
                rule_group: RuleGroup::DnsRelay,
                remark: String::new(),
            },
        )
        .await
        .unwrap();

        // list_nodes redacts node token and proxy password
        let nodes_resp = handle_mcp_post(
            State(state.clone()),
            hdrs.clone(),
            Query(McpQuery::default()),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(2)),
                method: "tools/call".into(),
                params: json!({ "name": "list_nodes", "arguments": {} }),
            }),
        )
        .await;
        let nodes_json = json_body(nodes_resp).await;
        let text = nodes_json["result"]["content"][0]["text"].as_str().unwrap();
        assert!(!text.contains("node-secret-token"));
        assert!(!text.contains("secret-proxy-password"));
        assert!(text.contains("\"blocked_protocols\""));

        // Create an overseas_direct node and an exit node with default blocked_protocols,
        // and verify role filtering in list_nodes.
        let mut exit_req = CreateNodeRequest {
            name: "Exit-IX-MCP".into(),
            role: NodeRole::Exit,
            ip_stack: IpStack::Ipv4,
            public_ip: "2.2.2.2".into(),
            private_ip: "10.0.0.2".into(),
            region: "HK".into(),
            country: Some("HK".into()),
            line_tag: "IX".into(),
            port_range: "20000-20010".into(),
            remark: String::new(),
            is_po_intranet: false,
            proxy_protocol: String::new(),
            proxy_host: String::new(),
            proxy_port: None,
            proxy_username: String::new(),
            proxy_password: String::new(),
            disable_terminal: false,
            traffic_quota_cycle: Default::default(),
            traffic_limit_bytes: None,
            traffic_count_mode: Default::default(),
            traffic_reset_day: 1,
            traffic_reset_month: 1,
            initial_used_bytes: None,
            blocked_protocols: None,
            landing_desired_protocols: Vec::new(),
            paired_ix_node_ids: None,
            tcp_tuning: None,
            edge_enabled: false,
            edge_region: None,
            edge_http_port: 80,
            edge_https_port: 443,
        };
        state.db.create_node(&exit_req, "tok-exit-mcp").await.unwrap();
        exit_req.name = "OD-GIA-MCP".into();
        exit_req.role = NodeRole::OverseasDirect;
        exit_req.private_ip = String::new();
        state.db.create_node(&exit_req, "tok-od-mcp").await.unwrap();

        let od_resp = handle_mcp_post(
            State(state.clone()),
            hdrs.clone(),
            Query(McpQuery::default()),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(20)),
                method: "tools/call".into(),
                params: json!({ "name": "list_nodes", "arguments": { "role": "overseas_direct" } }),
            }),
        )
        .await;
        let od_text = json_body(od_resp).await["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(od_text.contains("OD-GIA-MCP"));
        assert!(od_text.contains("overseas_direct"));
        assert!(!od_text.contains("Exit-IX-MCP"));

        let exit_resp = handle_mcp_post(
            State(state.clone()),
            hdrs.clone(),
            Query(McpQuery::default()),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(21)),
                method: "tools/call".into(),
                params: json!({ "name": "list_nodes", "arguments": { "role": "exit" } }),
            }),
        )
        .await;
        let exit_text = json_body(exit_resp).await["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(exit_text.contains("Exit-IX-MCP"));
        assert!(exit_text.contains("\"http\""));
        assert!(exit_text.contains("\"tls\""));
        assert!(!exit_text.contains("\"socks\""));
        assert!(!exit_text.contains("\"fet\""));

        // list_rules filters by rule_group
        let rules_resp = handle_mcp_post(
            State(state.clone()),
            hdrs.clone(),
            Query(McpQuery::default()),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(3)),
                method: "tools/call".into(),
                params: json!({ "name": "list_rules", "arguments": { "rule_group": "dns_relay" } }),
            }),
        )
        .await;
        let rules_json = json_body(rules_resp).await;
        let rules_text = rules_json["result"]["content"][0]["text"].as_str().unwrap();
        assert!(rules_text.contains("DNS-HK"));
        assert!(rules_text.contains("dns_relay"));

        // read_only blocks toggle_rule
        let write_resp = handle_mcp_post(
            State(state),
            hdrs,
            Query(McpQuery::default()),
            Json(JsonRpcRequest {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(4)),
                method: "tools/call".into(),
                params: json!({ "name": "toggle_rule", "arguments": { "rule_id": rule.id } }),
            }),
        )
        .await;
        let write_json = json_body(write_resp).await;
        assert_eq!(write_json["result"]["isError"], true);
    }
}
