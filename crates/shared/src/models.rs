use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum NodeRole {
    #[default]
    Entry,
    Exit,
    Relay,
    Egress,
    OverseasDirect,
    Landing,
}

impl NodeRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Entry => "entry",
            Self::Exit => "exit",
            Self::Relay => "relay",
            Self::Egress => "egress",
            Self::OverseasDirect => "overseas_direct",
            Self::Landing => "landing",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "exit" => Self::Exit,
            "relay" => Self::Relay,
            "egress" => Self::Egress,
            "overseas_direct" => Self::OverseasDirect,
            "landing" => Self::Landing,
            _ => Self::Entry,
        }
    }

    pub fn supports_blocked_protocols(self) -> bool {
        matches!(self, Self::Exit | Self::Egress)
    }

    pub fn supports_landing_protocols(self) -> bool {
        matches!(self, Self::Landing | Self::OverseasDirect)
    }

    pub fn is_exit_category(self) -> bool {
        matches!(self, Self::Exit | Self::Egress | Self::Landing)
    }
}

pub fn normalize_country_code(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(code) = match_flag_emoji_country(trimmed) {
        return code.to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    let mapped = match lower.as_str() {
        "cn" | "chn" | "prc" | "china" => Some("CN"),
        "hk" | "hkg" | "hong kong" | "hongkong" => Some("HK"),
        "jp" | "jpn" | "japan" => Some("JP"),
        "sg" | "sgp" | "singapore" => Some("SG"),
        "us" | "usa" | "united states" | "america" => Some("US"),
        "de" | "deu" | "germany" => Some("DE"),
        "tw" | "twn" | "taiwan" => Some("TW"),
        "kr" | "kor" | "korea" | "south korea" => Some("KR"),
        "gb" | "uk" | "gbr" | "united kingdom" => Some("GB"),
        "nl" | "nld" | "netherlands" => Some("NL"),
        "fr" | "fra" | "france" => Some("FR"),
        "it" | "ita" | "italy" => Some("IT"),
        "au" | "aus" | "australia" => Some("AU"),
        "ca" | "can" | "canada" => Some("CA"),
        "mo" | "mac" | "macau" | "macao" => Some("MO"),
        "my" | "mys" | "malaysia" => Some("MY"),
        "th" | "tha" | "thailand" => Some("TH"),
        "vn" | "vnm" | "vietnam" => Some("VN"),
        "ph" | "phl" | "philippines" => Some("PH"),
        "id" | "idn" | "indonesia" => Some("ID"),
        "in" | "ind" | "india" => Some("IN"),
        "tr" | "tur" | "turkey" => Some("TR"),
        "ch" | "che" | "switzerland" => Some("CH"),
        "se" | "swe" | "sweden" => Some("SE"),
        "pl" | "pol" | "poland" => Some("PL"),
        "at" | "aut" | "austria" => Some("AT"),
        "ae" | "are" | "uae" => Some("AE"),
        "br" | "bra" | "brazil" => Some("BR"),
        "nz" | "nzl" | "new zealand" => Some("NZ"),
        "ru" | "rus" | "russia" => Some("RU"),
        _ => match trimmed {
            "中国" | "中国大陆" | "内地" => Some("CN"),
            "香港" | "中国香港" => Some("HK"),
            "日本" => Some("JP"),
            "新加坡" | "狮城" => Some("SG"),
            "美国" => Some("US"),
            "德国" => Some("DE"),
            "台湾" | "台灣" | "中国台湾" => Some("TW"),
            "韩国" | "南韩" => Some("KR"),
            "英国" => Some("GB"),
            "荷兰" => Some("NL"),
            "法国" => Some("FR"),
            "意大利" => Some("IT"),
            "澳大利亚" | "澳洲" => Some("AU"),
            "加拿大" => Some("CA"),
            "澳门" | "中国澳门" => Some("MO"),
            "马来西亚" => Some("MY"),
            "泰国" => Some("TH"),
            "越南" => Some("VN"),
            "菲律宾" => Some("PH"),
            "印度尼西亚" | "印尼" => Some("ID"),
            "印度" => Some("IN"),
            "土耳其" => Some("TR"),
            "瑞士" => Some("CH"),
            "瑞典" => Some("SE"),
            "波兰" => Some("PL"),
            "奥地利" => Some("AT"),
            "阿联酋" => Some("AE"),
            "巴西" => Some("BR"),
            "新西兰" => Some("NZ"),
            "俄罗斯" => Some("RU"),
            _ => None,
        },
    };
    if let Some(code) = mapped {
        return code.to_string();
    }
    if trimmed.len() == 2 && trimmed.bytes().all(|b| b.is_ascii_alphabetic()) {
        return trimmed.to_ascii_uppercase();
    }
    String::new()
}

pub fn normalize_node_country(role: NodeRole, raw: Option<&str>) -> String {
    match raw {
        None => {
            if role == NodeRole::Entry {
                "CN".to_string()
            } else {
                String::new()
            }
        }
        Some(s) => normalize_country_code(s),
    }
}

fn match_flag_emoji_country(text: &str) -> Option<&'static str> {
    let mut chars = text.chars();
    while let Some(c0) = chars.next() {
        if ('\u{1F1E6}'..='\u{1F1FF}').contains(&c0) {
            if let Some(c1) = chars.clone().next() {
                if ('\u{1F1E6}'..='\u{1F1FF}').contains(&c1) {
                    let b0 = ((c0 as u32 - 0x1F1E6) as u8) + b'A';
                    let b1 = ((c1 as u32 - 0x1F1E6) as u8) + b'A';
                    let pair = [b0, b1];
                    return match &pair {
                        b"CN" => Some("CN"),
                        b"HK" => Some("HK"),
                        b"JP" => Some("JP"),
                        b"SG" => Some("SG"),
                        b"US" => Some("US"),
                        b"DE" => Some("DE"),
                        b"TW" => Some("TW"),
                        b"KR" => Some("KR"),
                        b"GB" => Some("GB"),
                        b"NL" => Some("NL"),
                        b"FR" => Some("FR"),
                        b"IT" => Some("IT"),
                        b"AU" => Some("AU"),
                        b"CA" => Some("CA"),
                        b"MO" => Some("MO"),
                        b"MY" => Some("MY"),
                        b"TH" => Some("TH"),
                        b"VN" => Some("VN"),
                        b"PH" => Some("PH"),
                        b"ID" => Some("ID"),
                        b"IN" => Some("IN"),
                        b"TR" => Some("TR"),
                        b"CH" => Some("CH"),
                        b"SE" => Some("SE"),
                        b"PL" => Some("PL"),
                        b"AT" => Some("AT"),
                        b"AE" => Some("AE"),
                        b"BR" => Some("BR"),
                        b"NZ" => Some("NZ"),
                        b"RU" => Some("RU"),
                        _ => None,
                    };
                }
            }
        }
    }
    None
}

pub fn infer_country_from_text(text: &str) -> Option<&'static str> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(code) = match_flag_emoji_country(trimmed) {
        return Some(code);
    }
    let exact = normalize_country_code(trimmed);
    if !exact.is_empty() {
        return match exact.as_str() {
            "CN" => Some("CN"),
            "HK" => Some("HK"),
            "JP" => Some("JP"),
            "SG" => Some("SG"),
            "US" => Some("US"),
            "DE" => Some("DE"),
            "TW" => Some("TW"),
            "KR" => Some("KR"),
            "GB" => Some("GB"),
            "NL" => Some("NL"),
            "FR" => Some("FR"),
            "IT" => Some("IT"),
            "AU" => Some("AU"),
            "CA" => Some("CA"),
            "MO" => Some("MO"),
            "MY" => Some("MY"),
            "TH" => Some("TH"),
            "VN" => Some("VN"),
            "PH" => Some("PH"),
            "ID" => Some("ID"),
            "IN" => Some("IN"),
            "TR" => Some("TR"),
            "CH" => Some("CH"),
            "SE" => Some("SE"),
            "PL" => Some("PL"),
            "AT" => Some("AT"),
            "AE" => Some("AE"),
            "BR" => Some("BR"),
            "NZ" => Some("NZ"),
            "RU" => Some("RU"),
            _ => None,
        };
    }

    const CJK_HINTS: &[(&str, &str)] = &[
        ("香港", "HK"),
        ("日本", "JP"),
        ("东京", "JP"),
        ("大阪", "JP"),
        ("新加坡", "SG"),
        ("狮城", "SG"),
        ("美国", "US"),
        ("洛杉矶", "US"),
        ("圣何塞", "US"),
        ("西雅图", "US"),
        ("纽约", "US"),
        ("芝加哥", "US"),
        ("达拉斯", "US"),
        ("德国", "DE"),
        ("法兰克福", "DE"),
        ("柏林", "DE"),
        ("慕尼黑", "DE"),
        ("中国", "CN"),
        ("深圳", "CN"),
        ("广州", "CN"),
        ("东莞", "CN"),
        ("佛山", "CN"),
        ("上海", "CN"),
        ("北京", "CN"),
        ("杭州", "CN"),
        ("南京", "CN"),
        ("成都", "CN"),
        ("厦门", "CN"),
        ("武汉", "CN"),
        ("天津", "CN"),
        ("青岛", "CN"),
        ("江苏", "CN"),
        ("浙江", "CN"),
        ("台湾", "TW"),
        ("台北", "TW"),
        ("韩国", "KR"),
        ("首尔", "KR"),
        ("英国", "GB"),
        ("伦敦", "GB"),
        ("荷兰", "NL"),
        ("阿姆斯特丹", "NL"),
        ("法国", "FR"),
        ("巴黎", "FR"),
        ("意大利", "IT"),
        ("都灵", "IT"),
        ("米兰", "IT"),
        ("澳大利亚", "AU"),
        ("悉尼", "AU"),
        ("墨尔本", "AU"),
        ("加拿大", "CA"),
        ("多伦多", "CA"),
        ("温哥华", "CA"),
        ("澳门", "MO"),
        ("马来西亚", "MY"),
        ("吉隆坡", "MY"),
        ("泰国", "TH"),
        ("曼谷", "TH"),
        ("越南", "VN"),
        ("菲律宾", "PH"),
        ("雅加达", "ID"),
        ("印度", "IN"),
        ("土耳其", "TR"),
        ("瑞士", "CH"),
        ("瑞典", "SE"),
        ("波兰", "PL"),
        ("奥地利", "AT"),
        ("迪拜", "AE"),
        ("阿联酋", "AE"),
        ("巴西", "BR"),
        ("新西兰", "NZ"),
        ("俄罗斯", "RU"),
    ];
    for (kw, code) in CJK_HINTS {
        if trimmed.contains(kw) {
            return Some(code);
        }
    }

    let lower = trimmed.to_ascii_lowercase();
    for token in lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
    {
        let matched = match token {
            "hk" | "hkg" | "hongkong" | "hkix" => Some("HK"),
            "jp" | "jpn" | "japan" | "tokyo" | "tyo" | "nrt" | "hnd" | "osaka" | "kix" => {
                Some("JP")
            }
            "sg" | "sgp" | "singapore" | "sin" => Some("SG"),
            "us" | "usa" | "america" | "lax" | "sjc" | "sea" | "nyc" | "jfk" | "ewr" | "ord"
            | "dfw" | "mia" => Some("US"),
            "de" | "deu" | "germany" | "fra" | "frankfurt" | "berlin" | "ber" | "muc" => {
                Some("DE")
            }
            "cn" | "chn" | "china" | "sz" | "szx" | "gz" | "can" | "sh" | "sha" | "pvg" | "bj"
            | "pek" | "pkx" | "cnix" => Some("CN"),
            "tw" | "twn" | "taiwan" | "taipei" | "tpe" => Some("TW"),
            "kr" | "kor" | "korea" | "seoul" | "icn" => Some("KR"),
            "gb" | "uk" | "london" | "lhr" | "lon" => Some("GB"),
            "nl" | "netherlands" | "amsterdam" | "ams" => Some("NL"),
            "fr" | "france" | "paris" | "cdg" => Some("FR"),
            "it" | "italy" | "turin" | "trn" | "torino" | "milan" | "mxp" | "rome" | "fco" => {
                Some("IT")
            }
            "au" | "australia" | "sydney" | "syd" | "melbourne" | "mel" => Some("AU"),
            "ca" | "canada" | "toronto" | "yyz" | "vancouver" | "yvr" => Some("CA"),
            "mo" | "macau" | "macao" | "mfm" => Some("MO"),
            "my" | "malaysia" | "kul" => Some("MY"),
            "th" | "thailand" | "bangkok" | "bkk" => Some("TH"),
            "vn" | "vietnam" | "sgn" | "han" => Some("VN"),
            "ph" | "manila" | "mnl" => Some("PH"),
            "id" | "indonesia" | "jakarta" | "cgk" => Some("ID"),
            "in" | "india" | "mumbai" | "bom" => Some("IN"),
            "tr" | "turkey" | "istanbul" | "ist" => Some("TR"),
            "ch" | "zurich" | "zrh" => Some("CH"),
            "se" | "stockholm" | "arn" => Some("SE"),
            "pl" | "warsaw" | "waw" => Some("PL"),
            "at" | "vienna" | "vie" => Some("AT"),
            "ae" | "dubai" | "dxb" | "uae" => Some("AE"),
            "br" | "brazil" | "gru" => Some("BR"),
            "nz" | "auckland" | "akl" => Some("NZ"),
            "ru" | "russia" | "moscow" | "svo" => Some("RU"),
            _ => None,
        };
        if matched.is_some() {
            return matched;
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LandingProtocolKind {
    Ss,
    Socks,
    Snell,
    Anytls,
    Wg,
}

impl LandingProtocolKind {
    pub const ALL: [Self; 5] = [
        Self::Ss,
        Self::Socks,
        Self::Snell,
        Self::Anytls,
        Self::Wg,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ss => "ss",
            Self::Socks => "socks",
            Self::Snell => "snell",
            Self::Anytls => "anytls",
            Self::Wg => "wg",
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "ss" | "shadowsocks" => Some(Self::Ss),
            "socks" | "socks5" => Some(Self::Socks),
            "snell" => Some(Self::Snell),
            "anytls" => Some(Self::Anytls),
            "wg" | "wireguard" => Some(Self::Wg),
            _ => None,
        }
    }

    pub fn default_transport(self) -> Protocol {
        match self {
            Self::Ss | Self::Socks | Self::Snell => Protocol::TcpUdp,
            Self::Anytls => Protocol::Tcp,
            Self::Wg => Protocol::Udp,
        }
    }

    pub fn default_port(self) -> u16 {
        match self {
            Self::Ss => 2525,
            Self::Socks => 10808,
            Self::Snell => 6160,
            Self::Anytls => 8443,
            Self::Wg => 51820,
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Ss => "Shadowsocks / SS2022",
            Self::Socks => "SOCKS5",
            Self::Snell => "Snell",
            Self::Anytls => "AnyTLS",
            Self::Wg => "WireGuard",
        }
    }
}

pub const SS_CIPHERS: [&str; 6] = [
    "aes-128-gcm",
    "aes-256-gcm",
    "chacha20-ietf-poly1305",
    "2022-blake3-aes-128-gcm",
    "2022-blake3-aes-256-gcm",
    "2022-blake3-chacha20-poly1305",
];

pub const ACME_DNS_PROVIDERS: &[&str] = &[
    "dns_cf",
    "dns_ali",
    "dns_tencent",
    "dns_dp",
    "dns_huaweicloud",
    "dns_aws",
    "dns_porkbun",
    "dns_gd",
    "dns_dgon",
    "dns_namesilo",
    "dns_hetzner",
    "dns_vultr",
];

pub fn is_supported_acme_dns_provider(provider: &str) -> bool {
    ACME_DNS_PROVIDERS.contains(&provider)
}

pub fn acme_provider_env_keys(provider: &str) -> &'static [&'static str] {
    match provider {
        "dns_cf" => &["CF_Token", "CF_Zone_ID", "CF_Account_ID"],
        "dns_ali" => &["Ali_Key", "Ali_Secret"],
        "dns_tencent" => &["Tencent_SecretId", "Tencent_SecretKey"],
        "dns_dp" => &["DP_Id", "DP_Key"],
        "dns_huaweicloud" => &["HUAWEICLOUD_ACCESS_KEY", "HUAWEICLOUD_SECRET_KEY"],
        "dns_aws" => &["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
        "dns_porkbun" => &["PORKBUN_API_KEY", "PORKBUN_SECRET_API_KEY"],
        "dns_gd" => &["GD_Key", "GD_Secret"],
        "dns_dgon" => &["DO_API_KEY"],
        "dns_namesilo" => &["Namesilo_Key"],
        "dns_hetzner" => &["HETZNER_Token"],
        "dns_vultr" => &["VULTR_API_KEY"],
        _ => &[],
    }
}

pub fn acme_provider_required_keys(provider: &str) -> &'static [&'static str] {
    match provider {
        "dns_cf" => &["CF_Token"],
        "dns_ali" => &["Ali_Key", "Ali_Secret"],
        "dns_tencent" => &["Tencent_SecretId", "Tencent_SecretKey"],
        "dns_dp" => &["DP_Id", "DP_Key"],
        "dns_huaweicloud" => &["HUAWEICLOUD_ACCESS_KEY", "HUAWEICLOUD_SECRET_KEY"],
        "dns_aws" => &["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
        "dns_porkbun" => &["PORKBUN_API_KEY", "PORKBUN_SECRET_API_KEY"],
        "dns_gd" => &["GD_Key", "GD_Secret"],
        "dns_dgon" => &["DO_API_KEY"],
        "dns_namesilo" => &["Namesilo_Key"],
        "dns_hetzner" => &["HETZNER_Token"],
        "dns_vultr" => &["VULTR_API_KEY"],
        _ => &[],
    }
}

pub fn is_acme_cert_mode(mode: &str) -> bool {
    matches!(mode, "acme" | "acme-cf" | "acme-dns")
}

pub const TCP_QDISC_OPTIONS: [&str; 5] = ["keep", "fq", "fq_codel", "cake", "pfifo_fast"];
pub const TCP_BUFFER_PROFILES: [&str; 4] = ["keep", "balanced", "high_bdp", "ultra"];

fn default_tcp_qdisc() -> String {
    "fq".to_string()
}

fn default_tcp_cc() -> String {
    "bbr".to_string()
}

fn default_tcp_buffer_profile() -> String {
    "balanced".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TcpTuningConfig {
    #[serde(default = "default_tcp_qdisc")]
    pub qdisc: String,
    #[serde(default = "default_tcp_cc")]
    pub congestion_control: String,
    #[serde(default = "default_tcp_buffer_profile")]
    pub buffer_profile: String,
}

impl Default for TcpTuningConfig {
    fn default() -> Self {
        Self {
            qdisc: default_tcp_qdisc(),
            congestion_control: default_tcp_cc(),
            buffer_profile: default_tcp_buffer_profile(),
        }
    }
}

impl TcpTuningConfig {
    pub fn recommended_buffer_profile_for_role(role: NodeRole) -> &'static str {
        match role {
            NodeRole::OverseasDirect | NodeRole::Egress | NodeRole::Landing => "high_bdp",
            NodeRole::Entry | NodeRole::Exit | NodeRole::Relay => "balanced",
        }
    }

    pub fn default_for_role(role: NodeRole) -> Self {
        Self {
            qdisc: "fq".to_string(),
            congestion_control: "bbr".to_string(),
            buffer_profile: Self::recommended_buffer_profile_for_role(role).to_string(),
        }
    }

    pub fn keep() -> Self {
        Self {
            qdisc: "keep".to_string(),
            congestion_control: "keep".to_string(),
            buffer_profile: "keep".to_string(),
        }
    }

    pub fn normalized(&self) -> Self {
        let norm = |s: &str, fallback: &str| {
            let t = s.trim().to_ascii_lowercase();
            if t.is_empty() {
                fallback.to_string()
            } else {
                t
            }
        };
        Self {
            qdisc: norm(&self.qdisc, "keep"),
            congestion_control: norm(&self.congestion_control, "keep"),
            buffer_profile: norm(&self.buffer_profile, "keep"),
        }
    }

    pub fn is_keep(&self) -> bool {
        let n = self.normalized();
        n.qdisc == "keep" && n.congestion_control == "keep" && n.buffer_profile == "keep"
    }

    pub fn expected_buffer_max_bytes(&self) -> Option<u64> {
        match self.buffer_profile.trim().to_ascii_lowercase().as_str() {
            "balanced" => Some(16_777_216),
            "high_bdp" => Some(33_554_432),
            "ultra" => Some(67_108_864),
            _ => None,
        }
    }
}

pub fn validate_tcp_tuning(cfg: &TcpTuningConfig) -> Result<TcpTuningConfig, String> {
    let n = cfg.normalized();
    if !TCP_QDISC_OPTIONS.contains(&n.qdisc.as_str()) {
        return Err(format!(
            "不支持的队列调度器 (qdisc): '{}'，可选: {}",
            n.qdisc,
            TCP_QDISC_OPTIONS.join(", ")
        ));
    }
    if n.congestion_control != "keep" {
        let bytes = n.congestion_control.as_bytes();
        if bytes.is_empty()
            || bytes.len() > 32
            || !bytes[0].is_ascii_lowercase()
            || !bytes
                .iter()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
        {
            return Err(format!(
                "无效的 TCP 拥塞控制算法名: '{}'（仅允许小写字母开头，1–32 位字母/数字/下划线/短横线）",
                n.congestion_control
            ));
        }
    }
    if !TCP_BUFFER_PROFILES.contains(&n.buffer_profile.as_str()) {
        return Err(format!(
            "不支持的 TCP 缓冲预设: '{}'，可选: {}",
            n.buffer_profile,
            TCP_BUFFER_PROFILES.join(", ")
        ));
    }
    Ok(n)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct NodeTcpState {
    #[serde(default)]
    pub qdisc: String,
    #[serde(default)]
    pub congestion_control: String,
    #[serde(default)]
    pub available_cc: Vec<String>,
    #[serde(default)]
    pub kernel_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rmem_max: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wmem_max: Option<u64>,
    #[serde(default)]
    pub bbr_v3: bool,
}

impl NodeTcpState {
    pub fn matches_config(&self, cfg: &TcpTuningConfig) -> bool {
        let n = cfg.normalized();
        if n.qdisc != "keep" && self.qdisc.trim() != n.qdisc {
            return false;
        }
        if n.congestion_control != "keep" && self.congestion_control.trim() != n.congestion_control {
            return false;
        }
        if let Some(expected_max) = n.expected_buffer_max_bytes() {
            if self.rmem_max != Some(expected_max) || self.wmem_max != Some(expected_max) {
                return false;
            }
        }
        true
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TcpTuningResult {
    pub ok: bool,
    #[serde(default)]
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp_state: Option<NodeTcpState>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct InboundPrefixFlow {
    pub prefix: String,
    pub connections: u32,
    pub rx_bps: u64,
    pub tx_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct PeerLinkFlow {
    pub peer_ip: String,
    pub connections: u32,
    #[serde(default)]
    pub tcp_conns: u32,
    #[serde(default)]
    pub udp_conns: u32,
    pub rx_bps: u64,
    pub tx_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    #[serde(default)]
    pub retrans_pct: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct EgressBucketFlow {
    pub prefix: String,
    pub dest_port: u16,
    #[serde(default)]
    pub proto: String,
    pub connections: u32,
    pub rx_bps: u64,
    pub tx_bps: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_rtt_ms: Option<f32>,
    #[serde(default)]
    pub retrans_pct: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct NodeFlowSnapshot {
    pub kernel_diag_ready: bool,
    pub tcp_established: u32,
    pub udp_active: u32,
    #[serde(default)]
    pub retrans_pct: f32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub host_ips: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inbound_buckets: Vec<InboundPrefixFlow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub peer_links: Vec<PeerLinkFlow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub egress_buckets: Vec<EgressBucketFlow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LandingProtocolDeploySpec {
    pub protocol: LandingProtocolKind,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub ss_cipher: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub psk: Option<String>,
    #[serde(default)]
    pub snell_version: Option<u8>,
    #[serde(default)]
    pub sni: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anytls_cert_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anytls_acme_dns: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anytls_acme_wildcard: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anytls_acme_env: Option<HashMap<String, String>>,
    #[serde(default)]
    pub wg_peer_name: Option<String>,
    #[serde(default)]
    pub wg_mtu: Option<u16>,
}

pub fn validate_safe_credential(val: &str, label: &str) -> Result<(), String> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Err(format!("{label}不能为空或仅包含空白字符"));
    }
    if trimmed.len() != val.len() {
        return Err(format!("{label}首尾不能包含空白字符"));
    }
    if val.contains('"') || val.contains('\\') {
        return Err(format!("{label}不能包含双引号 (\") 或反斜杠 (\\)"));
    }
    if val.chars().any(|c| c.is_control()) {
        return Err(format!("{label}不能包含控制字符"));
    }
    Ok(())
}

pub fn validate_sni(sni: &str) -> Result<(), String> {
    if sni.is_empty() || sni.len() > 253 {
        return Err("AnyTLS SNI 域名长度必须为 1–253 字符".to_string());
    }
    let bytes = sni.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return Err(format!("无效的 AnyTLS SNI 域名: '{sni}'"));
    }
    if !sni
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return Err(format!("无效的 AnyTLS SNI 域名: '{sni}'"));
    }
    Ok(())
}

pub fn validate_wg_peer_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.len() > 32
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(format!(
            "无效的 WireGuard Peer 名称: '{name}'（仅允许 1–32 位字母、数字、下划线或短横线）"
        ));
    }
    Ok(())
}

pub fn validate_landing_deploy_spec(spec: &LandingProtocolDeploySpec) -> Result<(), String> {
    if let Some(port) = spec.port {
        if port == 0 {
            return Err("端口必须在 1–65535 之间".to_string());
        }
    }
    match spec.protocol {
        LandingProtocolKind::Ss => {
            let cipher = spec
                .ss_cipher
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("aes-256-gcm");
            if !SS_CIPHERS.contains(&cipher) {
                return Err(format!("不支持的 Shadowsocks 加密方式: '{cipher}'"));
            }
            if let Some(pass) = spec.password.as_deref().filter(|s| !s.is_empty()) {
                if let Some(req_bytes) = match cipher {
                    "2022-blake3-aes-128-gcm" => Some(16usize),
                    "2022-blake3-aes-256-gcm" | "2022-blake3-chacha20-poly1305" => Some(32usize),
                    _ => None,
                } {
                    if pass.chars().any(char::is_whitespace) {
                        return Err("SS2022 密钥不能包含空白字符".to_string());
                    }
                    let decoded = crate::base64::decode(pass).map_err(|_| {
                        format!(
                            "SS2022 密钥必须为标准 Base64 编码（保留 '=' 填充，{cipher} 需要 {req_bytes} 字节）"
                        )
                    })?;
                    if decoded.len() != req_bytes {
                        return Err(format!(
                            "SS2022 密钥长度不匹配：{cipher} 需要 {req_bytes} 字节密钥，当前解码为 {} 字节",
                            decoded.len()
                        ));
                    }
                } else {
                    validate_safe_credential(pass, "Shadowsocks 密码")?;
                }
            }
        }
        LandingProtocolKind::Socks => {
            if let Some(user) = spec.username.as_deref().filter(|s| !s.is_empty()) {
                validate_safe_credential(user, "SOCKS5 用户名")?;
                if user.len() > 255 {
                    return Err("SOCKS5 用户名长度不能超过 255 字节".to_string());
                }
            }
            if let Some(pass) = spec.password.as_deref().filter(|s| !s.is_empty()) {
                validate_safe_credential(pass, "SOCKS5 密码")?;
                if pass.len() > 255 {
                    return Err("SOCKS5 密码长度不能超过 255 字节".to_string());
                }
            }
        }
        LandingProtocolKind::Snell => {
            if let Some(ver) = spec.snell_version {
                if ver != 5 && ver != 6 {
                    return Err(format!("Snell 版本仅支持 v5 或 v6（当前: {ver}）"));
                }
            }
            if let Some(psk) = spec.psk.as_deref().filter(|s| !s.is_empty()) {
                validate_safe_credential(psk, "Snell PSK")?;
                if psk.contains(char::is_whitespace) || psk.contains(',') {
                    return Err("Snell PSK 不能包含空白字符或逗号".to_string());
                }
                if !(12..=255).contains(&psk.len()) {
                    return Err("Snell PSK 长度必须为 12–255 字符".to_string());
                }
            }
        }
        LandingProtocolKind::Anytls => {
            if let Some(pass) = spec.password.as_deref().filter(|s| !s.is_empty()) {
                validate_safe_credential(pass, "AnyTLS 密码")?;
            }
            if let Some(sni) = spec.sni.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                validate_sni(sni)?;
            }
            if let Some(mode) = spec
                .anytls_cert_mode
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if mode != "self-signed" && !is_acme_cert_mode(mode) {
                    return Err(format!("不支持的 AnyTLS 证书模式: '{mode}'"));
                }
            }
            if let Some(dns) = spec
                .anytls_acme_dns
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !is_supported_acme_dns_provider(dns) {
                    return Err(format!("不支持的 ACME DNS 托管商: '{dns}'"));
                }
            }
            if let Some(env_map) = spec.anytls_acme_env.as_ref() {
                let dns_provider = spec
                    .anytls_acme_dns
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("dns_cf");
                let allowed_keys = acme_provider_env_keys(dns_provider);
                for (k, v) in env_map {
                    if !allowed_keys.contains(&k.as_str()) {
                        return Err(format!(
                            "托管商 {dns_provider} 不支持凭据字段 '{k}'"
                        ));
                    }
                    if !v.is_empty() {
                        if v.chars().any(char::is_whitespace) || v.chars().any(char::is_control) {
                            return Err(format!("凭据字段 '{k}' 不能包含空白或控制字符"));
                        }
                    }
                }
            }
        }
        LandingProtocolKind::Wg => {
            if let Some(peer) = spec
                .wg_peer_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                validate_wg_peer_name(peer)?;
            }
            if let Some(mtu) = spec.wg_mtu {
                if !(1280..=1500).contains(&mtu) {
                    return Err(format!(
                        "WireGuard MTU 必须在 1280–1500 之间（当前: {mtu}）"
                    ));
                }
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LandingProtocolSummary {
    pub protocol: LandingProtocolKind,
    pub installed: bool,
    pub running: bool,
    pub port: u16,
    pub transport: Protocol,
    #[serde(default)]
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LandingWgPeerInfo {
    pub name: String,
    pub ipv4: String,
    #[serde(default)]
    pub ipv6: String,
    pub public_key: String,
    pub private_key: String,
    pub preshared_key: String,
    pub client_conf: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LandingProtocolDetail {
    pub protocol: LandingProtocolKind,
    pub installed: bool,
    pub running: bool,
    pub port: u16,
    pub transport: Protocol,
    #[serde(default)]
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ss_cipher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ss_tfo: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub psk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snell_version: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sni: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acme_dns: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acme_wildcard: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_expires_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acme_renew_timer_active: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wg_backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wg_mtu: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wg_server_pub: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub wg_peers: Vec<LandingWgPeerInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockedProtocol {
    Socks,
    Fet,
    Http,
    Tls,
}

impl BlockedProtocol {
    pub const ALL: [Self; 4] = [Self::Socks, Self::Fet, Self::Http, Self::Tls];
    pub const DEFAULT_BLOCKED: [Self; 2] = [Self::Http, Self::Tls];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Socks => "socks",
            Self::Fet => "fet",
            Self::Http => "http",
            Self::Tls => "tls",
        }
    }

    pub fn default_blocked() -> Vec<Self> {
        Self::DEFAULT_BLOCKED.to_vec()
    }

    pub fn normalize_for_role(role: NodeRole, raw: Option<&[Self]>) -> Vec<Self> {
        if !role.supports_blocked_protocols() {
            return Vec::new();
        }
        match raw {
            None => Self::default_blocked(),
            Some(items) => Self::ALL
                .into_iter()
                .filter(|p| items.contains(p))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum IpStack {
    #[default]
    Ipv4,
    Ipv6,
    Dual,
}

impl IpStack {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ipv4 => "ipv4",
            Self::Ipv6 => "ipv6",
            Self::Dual => "dual",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "ipv6" => Self::Ipv6,
            "dual" => Self::Dual,
            _ => Self::Ipv4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TrafficQuotaCycle {
    #[default]
    Unlimited,
    Monthly,
    Yearly,
}

impl TrafficQuotaCycle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unlimited => "unlimited",
            Self::Monthly => "monthly",
            Self::Yearly => "yearly",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "monthly" => Self::Monthly,
            "yearly" => Self::Yearly,
            _ => Self::Unlimited,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TrafficCountMode {
    #[default]
    Bidirectional,
    Outbound,
    Inbound,
}

impl TrafficCountMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bidirectional => "bidirectional",
            Self::Outbound => "outbound",
            Self::Inbound => "inbound",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "outbound" => Self::Outbound,
            "inbound" => Self::Inbound,
            _ => Self::Bidirectional,
        }
    }
}

fn default_reset_day() -> u8 {
    1
}

fn default_reset_month() -> u8 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EdgeRegion {
    Jp,
    Hk,
    Sg,
    Us,
    Eu,
}

impl EdgeRegion {
    pub const ALL: [EdgeRegion; 5] = [Self::Jp, Self::Hk, Self::Sg, Self::Us, Self::Eu];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jp => "jp",
            Self::Hk => "hk",
            Self::Sg => "sg",
            Self::Us => "us",
            Self::Eu => "eu",
        }
    }

    pub fn from_db_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "jp" | "japan" | "日本" => Some(Self::Jp),
            "hk" | "hong_kong" | "hongkong" | "香港" => Some(Self::Hk),
            "sg" | "sgp" | "singapore" | "新加坡" | "狮城" => Some(Self::Sg),
            "us" | "usa" | "america" | "美国" => Some(Self::Us),
            "eu" | "europe" | "欧洲" => Some(Self::Eu),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Jp => "日本",
            Self::Hk => "香港",
            Self::Sg => "新加坡",
            Self::Us => "美国",
            Self::Eu => "欧洲",
        }
    }

    pub fn infer_from_country(code: &str) -> Option<Self> {
        match normalize_country_code(code).as_str() {
            "JP" => Some(Self::Jp),
            "HK" => Some(Self::Hk),
            "SG" => Some(Self::Sg),
            "US" | "CA" => Some(Self::Us),
            "DE" | "GB" | "NL" | "FR" | "IT" | "CH" | "SE" | "PL" | "AT" => Some(Self::Eu),
            _ => None,
        }
    }
}

pub fn default_edge_http_port() -> u16 {
    80
}

pub fn default_edge_https_port() -> u16 {
    443
}

pub fn normalize_edge_domain(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return None;
    }
    let (is_wildcard, rest) = if let Some(r) = trimmed.strip_prefix("*.") {
        (true, r)
    } else {
        (false, trimmed.as_str())
    };
    if rest.is_empty() || !rest.contains('.') || rest.contains('*') {
        return None;
    }
    for label in rest.split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        if label.starts_with('-') || label.ends_with('-') {
            return None;
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return None;
        }
    }
    if is_wildcard {
        Some(format!("*.{rest}"))
    } else {
        Some(rest.to_string())
    }
}

pub fn cert_matches_domain(cert_domain: &str, host: &str) -> bool {
    let Some(cd) = normalize_edge_domain(cert_domain) else {
        return false;
    };
    let Some(h) = normalize_edge_domain(host) else {
        return false;
    };
    if cd == h {
        return true;
    }
    if let Some(base) = cd.strip_prefix("*.") {
        if let Some(prefix) = h.strip_suffix(&format!(".{base}")) {
            return !prefix.is_empty() && !prefix.contains('.');
        }
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeTlsCert {
    pub id: i64,
    pub domain: String,
    pub dns_provider: String,
    pub cert_pem: String,
    pub key_pem: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_after: Option<String>,
    pub status: String,
    #[serde(default)]
    pub last_error: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeTlsCertView {
    pub id: i64,
    pub domain: String,
    pub dns_provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub days_remaining: Option<i64>,
    pub status: String,
    #[serde(default)]
    pub last_error: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeSite {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub domains: Vec<String>,
    pub regions: Vec<EdgeRegion>,
    pub origin_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_node_id: Option<i64>,
    #[serde(default)]
    pub origin_host_header: String,
    #[serde(default)]
    pub preserve_host: bool,
    #[serde(default)]
    pub origin_insecure_tls: bool,
    #[serde(default = "default_true_bool")]
    pub enable_https: bool,
    #[serde(default = "default_true_bool")]
    pub force_https: bool,
    #[serde(default = "default_true_bool")]
    pub enable_websocket: bool,
    #[serde(default)]
    pub basic_auth_enabled: bool,
    #[serde(default)]
    pub basic_auth_user: String,
    #[serde(default)]
    pub basic_auth_pass: String,
    #[serde(default)]
    pub dns_sync_enabled: bool,
    #[serde(default)]
    pub dns_sync_status: String,
    #[serde(default)]
    pub dns_last_error: String,
    #[serde(default)]
    pub dns_synced_ips: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_id: Option<i64>,
    #[serde(default)]
    pub requests_total: u64,
    #[serde(default)]
    pub bytes_in_total: u64,
    #[serde(default)]
    pub bytes_out_total: u64,
    #[serde(default)]
    pub status_2xx_total: u64,
    #[serde(default)]
    pub status_4xx_total: u64,
    #[serde(default)]
    pub status_5xx_total: u64,
    #[serde(default)]
    pub waf_config: EdgeWafConfig,
    #[serde(default)]
    pub waf_blocked_total: u64,
    #[serde(default)]
    pub waf_challenged_total: u64,
    #[serde(default)]
    pub waf_observed_total: u64,
    #[serde(default)]
    pub remark: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeSiteView {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub domains: Vec<String>,
    pub regions: Vec<EdgeRegion>,
    pub origin_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_node_id: Option<i64>,
    #[serde(default)]
    pub origin_host_header: String,
    #[serde(default)]
    pub preserve_host: bool,
    #[serde(default)]
    pub origin_insecure_tls: bool,
    pub enable_https: bool,
    pub force_https: bool,
    pub enable_websocket: bool,
    pub basic_auth_enabled: bool,
    pub basic_auth_user: String,
    pub basic_auth_configured: bool,
    pub dns_sync_enabled: bool,
    pub dns_sync_status: String,
    pub dns_last_error: String,
    pub dns_synced_ips: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_id: Option<i64>,
    pub cert_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cert_not_after: Option<String>,
    pub requests_total: u64,
    pub bytes_in_total: u64,
    pub bytes_out_total: u64,
    pub status_2xx_total: u64,
    pub status_4xx_total: u64,
    pub status_5xx_total: u64,
    #[serde(default)]
    pub waf_config: EdgeWafConfig,
    #[serde(default)]
    pub waf_blocked_total: u64,
    #[serde(default)]
    pub waf_challenged_total: u64,
    #[serde(default)]
    pub waf_observed_total: u64,
    pub remark: String,
    pub created_at: String,
    pub updated_at: String,
}

fn default_true_bool() -> bool {
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum EdgeWafMode {
    #[default]
    Block,
    Observe,
}

impl EdgeWafMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Block => "block",
            Self::Observe => "observe",
        }
    }
}

fn default_waf_rps() -> u32 {
    20
}

fn default_waf_burst() -> u32 {
    40
}

fn default_waf_ban_secs() -> u32 {
    60
}

fn default_waf_pow_difficulty() -> u8 {
    4
}

fn default_waf_pow_ttl_secs() -> u32 {
    3600
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeWafConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub mode: EdgeWafMode,
    #[serde(default)]
    pub rate_limit_enabled: bool,
    #[serde(default = "default_waf_rps")]
    pub rate_limit_rps: u32,
    #[serde(default = "default_waf_burst")]
    pub rate_limit_burst: u32,
    #[serde(default = "default_waf_ban_secs")]
    pub rate_limit_ban_secs: u32,
    #[serde(default)]
    pub ip_whitelist: Vec<String>,
    #[serde(default)]
    pub ip_blacklist: Vec<String>,
    #[serde(default)]
    pub max_body_bytes: u64,
    #[serde(default)]
    pub block_sensitive_paths: bool,
    #[serde(default)]
    pub block_sqli_xss_traversal: bool,
    #[serde(default)]
    pub block_bad_ua: bool,
    #[serde(default)]
    pub custom_blocked_paths: Vec<String>,
    #[serde(default)]
    pub custom_blocked_uas: Vec<String>,
    #[serde(default)]
    pub pow_enabled: bool,
    #[serde(default = "default_waf_pow_difficulty")]
    pub pow_difficulty: u8,
    #[serde(default = "default_waf_pow_ttl_secs")]
    pub pow_ttl_secs: u32,
}

impl Default for EdgeWafConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: EdgeWafMode::Block,
            rate_limit_enabled: false,
            rate_limit_rps: default_waf_rps(),
            rate_limit_burst: default_waf_burst(),
            rate_limit_ban_secs: default_waf_ban_secs(),
            ip_whitelist: Vec::new(),
            ip_blacklist: Vec::new(),
            max_body_bytes: 0,
            block_sensitive_paths: false,
            block_sqli_xss_traversal: false,
            block_bad_ua: false,
            custom_blocked_paths: Vec::new(),
            custom_blocked_uas: Vec::new(),
            pow_enabled: false,
            pow_difficulty: default_waf_pow_difficulty(),
            pow_ttl_secs: default_waf_pow_ttl_secs(),
        }
    }
}

fn validate_ip_or_cidr(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("IP/CIDR 不能为空".to_string());
    }
    if let Some((ip_part, prefix_part)) = trimmed.split_once('/') {
        let ip: std::net::IpAddr = ip_part
            .trim()
            .parse()
            .map_err(|_| format!("无效 IP/CIDR: '{trimmed}'"))?;
        let prefix: u8 = prefix_part
            .trim()
            .parse()
            .map_err(|_| format!("无效 CIDR 前缀长度: '{trimmed}'"))?;
        let max_prefix = match ip {
            std::net::IpAddr::V4(_) => 32,
            std::net::IpAddr::V6(_) => 128,
        };
        if prefix > max_prefix {
            return Err(format!("CIDR 前缀长度超出范围: '{trimmed}'"));
        }
        Ok(format!("{ip}/{prefix}"))
    } else {
        let ip: std::net::IpAddr = trimmed
            .parse()
            .map_err(|_| format!("无效 IP 地址: '{trimmed}'"))?;
        Ok(ip.to_string())
    }
}

pub fn validate_edge_waf_config(cfg: &EdgeWafConfig) -> Result<EdgeWafConfig, String> {
    let mut out = cfg.clone();

    if out.rate_limit_enabled {
        if !(1..=100_000).contains(&out.rate_limit_rps) {
            return Err("限流速率 (RPS) 必须在 1–100000 之间".to_string());
        }
        if !(1..=200_000).contains(&out.rate_limit_burst) {
            return Err("突发请求上限 (Burst) 必须在 1–200000 之间".to_string());
        }
    }
    if out.rate_limit_ban_secs > 86_400 {
        return Err("自动封禁时长不能超过 86400 秒 (24 小时)".to_string());
    }
    if out.max_body_bytes > 2 * 1024 * 1024 * 1024 {
        return Err("最大请求体上限不能超过 2GB".to_string());
    }
    if !(1..=6).contains(&out.pow_difficulty) {
        return Err("PoW 挑战难度必须在 1–6 之间（推荐 4）".to_string());
    }
    if !(60..=604_800).contains(&out.pow_ttl_secs) {
        return Err("PoW Cookie 有效期必须在 60–604800 秒之间".to_string());
    }

    let mut clean_wl = Vec::new();
    for raw in &out.ip_whitelist {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        let norm = validate_ip_or_cidr(t)?;
        if !clean_wl.contains(&norm) {
            clean_wl.push(norm);
        }
    }
    if clean_wl.len() > 200 {
        return Err("IP 白名单最多支持 200 条".to_string());
    }
    out.ip_whitelist = clean_wl;

    let mut clean_bl = Vec::new();
    for raw in &out.ip_blacklist {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        let norm = validate_ip_or_cidr(t)?;
        if !clean_bl.contains(&norm) {
            clean_bl.push(norm);
        }
    }
    if clean_bl.len() > 200 {
        return Err("IP 黑名单最多支持 200 条".to_string());
    }
    out.ip_blacklist = clean_bl;

    let mut clean_paths = Vec::new();
    for raw in &out.custom_blocked_paths {
        let t = raw.trim().to_ascii_lowercase();
        if t.is_empty() {
            continue;
        }
        if t.len() > 200 {
            return Err("自定义拦截路径单条长度不能超过 200 字符".to_string());
        }
        if !clean_paths.contains(&t) {
            clean_paths.push(t);
        }
    }
    if clean_paths.len() > 200 {
        return Err("自定义拦截路径最多支持 200 条".to_string());
    }
    out.custom_blocked_paths = clean_paths;

    let mut clean_uas = Vec::new();
    for raw in &out.custom_blocked_uas {
        let t = raw.trim().to_ascii_lowercase();
        if t.is_empty() {
            continue;
        }
        if t.len() > 200 {
            return Err("自定义拦截 User-Agent 单条长度不能超过 200 字符".to_string());
        }
        if !clean_uas.contains(&t) {
            clean_uas.push(t);
        }
    }
    if clean_uas.len() > 200 {
        return Err("自定义拦截 User-Agent 最多支持 200 条".to_string());
    }
    out.custom_blocked_uas = clean_uas;

    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EdgeWafEvent {
    #[serde(default)]
    pub id: i64,
    pub site_id: i64,
    #[serde(default)]
    pub site_name: String,
    #[serde(default)]
    pub node_id: i64,
    #[serde(default)]
    pub node_name: String,
    pub client_ip: String,
    pub host: String,
    pub method: String,
    pub path: String,
    pub rule: String,
    pub action: String,
    pub status: u16,
    #[serde(default)]
    pub user_agent: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Node {
    pub id: i64,
    pub name: String,
    pub role: NodeRole,
    #[serde(default)]
    pub ip_stack: IpStack,
    pub token: String,
    pub public_ip: String,
    /// Private / dedicated-line / IX LAN IP used for Entry -> Exit hops.
    pub private_ip: String,
    pub region: String,
    #[serde(default)]
    pub country: String,
    pub line_tag: String,
    pub port_range: String,
    pub remark: String,
    #[serde(default)]
    pub is_po_intranet: bool,
    #[serde(default)]
    pub proxy_protocol: String,
    #[serde(default)]
    pub proxy_host: String,
    #[serde(default)]
    pub proxy_port: Option<u16>,
    #[serde(default)]
    pub proxy_username: String,
    #[serde(default)]
    pub proxy_password: String,
    #[serde(default)]
    pub disable_terminal: bool,
    #[serde(default)]
    pub traffic_quota_cycle: TrafficQuotaCycle,
    #[serde(default)]
    pub traffic_limit_bytes: Option<i64>,
    #[serde(default)]
    pub traffic_count_mode: TrafficCountMode,
    #[serde(default = "default_reset_day")]
    pub traffic_reset_day: u8,
    #[serde(default = "default_reset_month")]
    pub traffic_reset_month: u8,
    #[serde(default)]
    pub blocked_protocols: Vec<BlockedProtocol>,
    #[serde(default)]
    pub landing_desired_protocols: Vec<LandingProtocolDeploySpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tcp_tuning: Option<TcpTuningConfig>,
    #[serde(default)]
    pub edge_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edge_region: Option<EdgeRegion>,
    #[serde(default = "default_edge_http_port")]
    pub edge_http_port: u16,
    #[serde(default = "default_edge_https_port")]
    pub edge_https_port: u16,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct IxNodePair {
    pub entry_node_id: i64,
    pub exit_node_id: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeInterfaceInfo {
    pub name: String,
    pub ipv4: String,
}

/// Returns true for loopback, container/Docker/CNI/LXC bridges and veths,
/// hypervisor virtual NAT/TAP devices, and pseudo/tunnel interfaces that
/// should be excluded from node address display and host NIC quota billing.
///
/// Matches `"br-"` (Docker custom bridges like `br-35c1af5f8d90`) while
/// intentionally keeping host bridges such as `br0` and `vmbr0`.
pub fn is_virtual_or_ignored_interface_name(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "lo" || lower.starts_with("lo:") {
        return true;
    }
    const IGNORED_PREFIXES: &[&str] = &[
        // Container / Docker / Podman / K8s / CNI / LXC bridges & veths
        // Note: "br-" matches Docker custom bridges (br-35c1af5f8d90) while
        // preserving real host bridges like br0 / vmbr0.
        "docker",
        "br-",
        "veth",
        "podman",
        "nerdctl",
        "cni",
        "flannel",
        "cali",
        "cilium",
        "kube",
        "weave",
        "lxc",
        "lxdbr",
        "incusbr",
        "nodelocaldns",
        // Hypervisor / VM virtual NAT bridges & TAPs
        "virbr",
        "vboxnet",
        "vmnet",
        "vnet",
        "tap",
        // Kernel pseudo / dummy / overlay / tunnel devices
        "dummy",
        "ifb",
        "teql",
        "tun",
        "utun",
        "wg",
        "tailscale",
        "zt",
        "sit",
        "gre",
        "ip6tnl",
        "ip6gre",
        "ip_vti",
        "erspan",
        "vxlan",
        "geneve",
        "ipip",
    ];
    IGNORED_PREFIXES.iter().any(|p| lower.starts_with(p))
}

/// Returns true for non-routable / local / benchmark (Fake-IP) IPv4 addresses
/// that have no meaning as forwarding bind or inspection addresses.
///
/// Preserves RFC1918 (`10/8`, `172.16/12`, `192.168/16`) and CGNAT (`100.64/10`)
/// because cloud VPC and IX nodes legitimately bind those on physical NICs.
pub fn is_ignored_interface_ipv4(ipv4: &str) -> bool {
    let Ok(ip) = ipv4.trim().parse::<std::net::Ipv4Addr>() else {
        return true;
    };
    let octets = ip.octets();
    let is_this_network = octets[0] == 0;
    let is_reserved_class_e = octets[0] >= 240;
    let is_benchmark_or_fake_ip = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19);
    is_this_network
        || is_reserved_class_e
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_multicast()
        || is_benchmark_or_fake_ip
}

impl NodeInterfaceInfo {
    /// Returns true if both the interface name and IPv4 address are meaningful to display.
    pub fn is_displayable(&self) -> bool {
        !is_virtual_or_ignored_interface_name(&self.name) && !is_ignored_interface_ipv4(&self.ipv4)
    }
}

/// Trims, filters out meaningless virtual/non-routable interfaces, deduplicates,
/// and sorts deterministically by `(name, ipv4)`.
pub fn filter_displayable_interfaces(
    interfaces: impl IntoIterator<Item = NodeInterfaceInfo>,
) -> Vec<NodeInterfaceInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for iface in interfaces {
        let cleaned = NodeInterfaceInfo {
            name: iface.name.trim().to_string(),
            ipv4: iface.ipv4.trim().to_string(),
        };
        if !cleaned.is_displayable() {
            continue;
        }
        let key = (cleaned.name.clone(), cleaned.ipv4.clone());
        if seen.insert(key) {
            out.push(cleaned);
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name).then(a.ipv4.cmp(&b.ipv4)));
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListenerError {
    pub port: u16,
    pub protocol: String,
    pub error: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RuleMode {
    #[default]
    Direct,
    IxChain,
}

impl RuleMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => "direct",
            Self::IxChain => "ix_chain",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "ix_chain" => Self::IxChain,
            _ => Self::Direct,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    #[default]
    Tcp,
    Udp,
    TcpUdp,
}

impl Protocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tcp => "tcp",
            Self::Udp => "udp",
            Self::TcpUdp => "tcp_udp",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "udp" => Self::Udp,
            "tcp_udp" => Self::TcpUdp,
            _ => Self::Tcp,
        }
    }

    pub fn expand(self) -> Vec<Self> {
        match self {
            Self::Tcp => vec![Self::Tcp],
            Self::Udp => vec![Self::Udp],
            Self::TcpUdp => vec![Self::Tcp, Self::Udp],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum LoadBalanceStrategy {
    #[default]
    First,
    Failover,
    RoundRobin,
    Smart,
}

impl LoadBalanceStrategy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::First => "first",
            Self::Failover => "failover",
            Self::RoundRobin => "round_robin",
            Self::Smart => "smart",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "failover" => Self::Failover,
            "round_robin" => Self::RoundRobin,
            "smart" => Self::Smart,
            _ => Self::First,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ProxyProtocolVersion {
    #[default]
    Off,
    V1,
    V2,
}

impl ProxyProtocolVersion {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::V1 => "v1",
            Self::V2 => "v2",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "v1" => Self::V1,
            "v2" => Self::V2,
            _ => Self::Off,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RuleGroup {
    DedicatedOnly,
    WithLanding,
    DnsRelay,
    TelegramRelay,
    #[default]
    Other,
}

impl RuleGroup {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DedicatedOnly => "dedicated_only",
            Self::WithLanding => "with_landing",
            Self::DnsRelay => "dns_relay",
            Self::TelegramRelay => "telegram_relay",
            Self::Other => "other",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "dedicated_only" => Self::DedicatedOnly,
            "with_landing" => Self::WithLanding,
            "dns_relay" => Self::DnsRelay,
            "telegram_relay" => Self::TelegramRelay,
            _ => Self::Other,
        }
    }
}

pub const MAX_EXTRA_EGRESS_STAGES: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleTarget {
    pub host: String,
    pub port: u16,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landing_node_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landing_protocol: Option<LandingProtocolKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleHopEndpoint {
    pub node_id: i64,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub outbound_ip: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleHopStage {
    #[serde(default)]
    pub nodes: Vec<RuleHopEndpoint>,
    #[serde(default)]
    pub load_balance_strategy: LoadBalanceStrategy,
    #[serde(default)]
    pub proxy_protocol: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForwardRule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub mode: RuleMode,
    pub protocol: Protocol,
    pub entry_node_id: i64,
    pub listen_port: u16,
    pub entry_outbound_ip: Option<String>,
    pub exit_node_id: Option<i64>,
    pub ix_port: Option<u16>,
    pub exit_outbound_ip: Option<String>,
    #[serde(default)]
    pub egress_node_id: Option<i64>,
    #[serde(default)]
    pub egress_port: Option<u16>,
    #[serde(default)]
    pub egress_outbound_ip: Option<String>,
    #[serde(default)]
    pub egress_proxy_protocol: bool,
    #[serde(default)]
    pub entry_hops: Vec<RuleHopEndpoint>,
    #[serde(default)]
    pub exit_hops: Vec<RuleHopEndpoint>,
    #[serde(default)]
    pub ix_load_balance_strategy: LoadBalanceStrategy,
    #[serde(default)]
    pub egress_stages: Vec<RuleHopStage>,
    pub targets: Vec<RuleTarget>,
    pub load_balance_strategy: LoadBalanceStrategy,
    pub proxy_protocol_send: ProxyProtocolVersion,
    pub ix_proxy_protocol: bool,
    pub upload_bytes: i64,
    pub download_bytes: i64,
    #[serde(default)]
    pub rule_group: RuleGroup,
    pub remark: String,
    pub created_at: String,
}

fn primary_hop_endpoint(eps: &[RuleHopEndpoint]) -> Option<&RuleHopEndpoint> {
    eps.iter().find(|e| e.enabled).or_else(|| eps.first())
}

impl ForwardRule {
    pub fn effective_entry_hops(&self) -> Vec<RuleHopEndpoint> {
        if !self.entry_hops.is_empty() {
            return self.entry_hops.clone();
        }
        vec![RuleHopEndpoint {
            node_id: self.entry_node_id,
            port: self.listen_port,
            outbound_ip: self.entry_outbound_ip.clone(),
            enabled: true,
        }]
    }

    pub fn effective_exit_hops(&self) -> Vec<RuleHopEndpoint> {
        if self.mode == RuleMode::Direct {
            return Vec::new();
        }
        if !self.exit_hops.is_empty() {
            return self.exit_hops.clone();
        }
        if let Some(exit_id) = self.exit_node_id {
            vec![RuleHopEndpoint {
                node_id: exit_id,
                port: self.ix_port.unwrap_or(0),
                outbound_ip: self.exit_outbound_ip.clone(),
                enabled: true,
            }]
        } else {
            Vec::new()
        }
    }

    pub fn effective_egress_stages(&self) -> Vec<RuleHopStage> {
        if !self.egress_stages.is_empty() {
            return self.egress_stages.clone();
        }
        if let Some(eg_id) = self.egress_node_id {
            vec![RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: eg_id,
                    port: self.egress_port.unwrap_or(0),
                    outbound_ip: self.egress_outbound_ip.clone(),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: self.egress_proxy_protocol,
            }]
        } else {
            Vec::new()
        }
    }

    pub fn is_entry_node(&self, node_id: i64) -> bool {
        self.effective_entry_hops()
            .iter()
            .any(|ep| ep.node_id == node_id)
    }

    pub fn all_node_ids(&self) -> Vec<i64> {
        let mut ids = Vec::new();
        let mut push_unique = |nid: i64| {
            if !ids.contains(&nid) {
                ids.push(nid);
            }
        };
        for ep in self.effective_entry_hops() {
            push_unique(ep.node_id);
        }
        for ep in self.effective_exit_hops() {
            push_unique(ep.node_id);
        }
        for stage in self.effective_egress_stages() {
            for ep in stage.nodes {
                push_unique(ep.node_id);
            }
        }
        ids
    }

    pub fn referenced_node_ids(&self) -> Vec<i64> {
        let mut ids = self.all_node_ids();
        for t in &self.targets {
            if let Some(nid) = t.landing_node_id {
                if nid > 0 && !ids.contains(&nid) {
                    ids.push(nid);
                }
            }
        }
        ids
    }

    pub fn port_bindings(&self) -> Vec<(i64, u16)> {
        let mut out = Vec::new();
        for ep in self.effective_entry_hops() {
            if ep.port > 0 {
                out.push((ep.node_id, ep.port));
            }
        }
        for ep in self.effective_exit_hops() {
            if ep.port > 0 {
                out.push((ep.node_id, ep.port));
            }
        }
        for stage in self.effective_egress_stages() {
            for ep in stage.nodes {
                if ep.port > 0 {
                    out.push((ep.node_id, ep.port));
                }
            }
        }
        out
    }

    pub fn sync_legacy_fields(&mut self) {
        if let Some(ep) = primary_hop_endpoint(&self.entry_hops) {
            self.entry_node_id = ep.node_id;
            self.listen_port = ep.port;
            self.entry_outbound_ip = ep.outbound_ip.clone();
        }

        if self.mode == RuleMode::Direct {
            self.exit_hops.clear();
            self.exit_node_id = None;
            self.ix_port = None;
            self.exit_outbound_ip = None;
            self.ix_proxy_protocol = false;
            self.ix_load_balance_strategy = LoadBalanceStrategy::First;
        } else if let Some(ep) = primary_hop_endpoint(&self.exit_hops) {
            self.exit_node_id = Some(ep.node_id);
            self.ix_port = (ep.port > 0).then_some(ep.port);
            self.exit_outbound_ip = ep.outbound_ip.clone();
        } else {
            self.exit_node_id = None;
            self.ix_port = None;
            self.exit_outbound_ip = None;
        }

        if let Some(stage0) = self.egress_stages.first() {
            if let Some(ep) = primary_hop_endpoint(&stage0.nodes) {
                self.egress_node_id = Some(ep.node_id);
                self.egress_port = (ep.port > 0).then_some(ep.port);
                self.egress_outbound_ip = ep.outbound_ip.clone();
                self.egress_proxy_protocol = stage0.proxy_protocol;
            } else {
                self.egress_node_id = None;
                self.egress_port = None;
                self.egress_outbound_ip = None;
                self.egress_proxy_protocol = false;
            }
        } else {
            self.egress_node_id = None;
            self.egress_port = None;
            self.egress_outbound_ip = None;
            self.egress_proxy_protocol = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy_rule(mode: RuleMode) -> ForwardRule {
        ForwardRule {
            id: 1,
            name: "legacy".into(),
            enabled: true,
            mode,
            protocol: Protocol::Tcp,
            entry_node_id: 10,
            listen_port: 10001,
            entry_outbound_ip: Some("1.1.1.1".into()),
            exit_node_id: Some(20),
            ix_port: Some(20001),
            exit_outbound_ip: Some("2.2.2.2".into()),
            egress_node_id: Some(30),
            egress_port: Some(30001),
            egress_outbound_ip: Some("3.3.3.3".into()),
            egress_proxy_protocol: true,
            entry_hops: Vec::new(),
            exit_hops: Vec::new(),
            ix_load_balance_strategy: LoadBalanceStrategy::First,
            egress_stages: Vec::new(),
            targets: vec![RuleTarget {
                host: "9.9.9.9".into(),
                port: 443,
                enabled: true,
                landing_node_id: None,
                landing_protocol: None,
            }],
            load_balance_strategy: LoadBalanceStrategy::Failover,
            proxy_protocol_send: ProxyProtocolVersion::Off,
            ix_proxy_protocol: true,
            upload_bytes: 0,
            download_bytes: 0,
            rule_group: RuleGroup::Other,
            remark: String::new(),
            created_at: String::new(),
        }
    }

    #[test]
    fn effective_helpers_fall_back_to_legacy_scalars_and_respect_direct_mode() {
        let ix = legacy_rule(RuleMode::IxChain);
        assert_eq!(
            ix.effective_entry_hops(),
            vec![RuleHopEndpoint {
                node_id: 10,
                port: 10001,
                outbound_ip: Some("1.1.1.1".into()),
                enabled: true,
            }]
        );
        assert_eq!(
            ix.effective_exit_hops(),
            vec![RuleHopEndpoint {
                node_id: 20,
                port: 20001,
                outbound_ip: Some("2.2.2.2".into()),
                enabled: true,
            }]
        );
        assert_eq!(
            ix.effective_egress_stages(),
            vec![RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 30,
                    port: 30001,
                    outbound_ip: Some("3.3.3.3".into()),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::First,
                proxy_protocol: true,
            }]
        );
        assert!(ix.is_entry_node(10));
        assert!(!ix.is_entry_node(20));
        assert_eq!(ix.all_node_ids(), vec![10, 20, 30]);
        assert_eq!(
            ix.port_bindings(),
            vec![(10, 10001), (20, 20001), (30, 30001)]
        );

        let direct = legacy_rule(RuleMode::Direct);
        assert!(direct.effective_exit_hops().is_empty());
        assert_eq!(direct.all_node_ids(), vec![10, 30]);
    }

    #[test]
    fn sync_legacy_fields_mirrors_primary_enabled_and_clears_when_empty_or_direct() {
        let mut r = legacy_rule(RuleMode::IxChain);
        r.entry_hops = vec![
            RuleHopEndpoint {
                node_id: 11,
                port: 11001,
                outbound_ip: None,
                enabled: false,
            },
            RuleHopEndpoint {
                node_id: 12,
                port: 12001,
                outbound_ip: Some("10.0.0.12".into()),
                enabled: true,
            },
        ];
        r.exit_hops = vec![
            RuleHopEndpoint {
                node_id: 21,
                port: 21001,
                outbound_ip: None,
                enabled: false,
            },
            RuleHopEndpoint {
                node_id: 22,
                port: 22001,
                outbound_ip: Some("10.0.0.22".into()),
                enabled: false,
            },
        ];
        r.egress_stages = vec![
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 31,
                    port: 31001,
                    outbound_ip: Some("10.0.0.31".into()),
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::RoundRobin,
                proxy_protocol: false,
            },
            RuleHopStage {
                nodes: vec![RuleHopEndpoint {
                    node_id: 32,
                    port: 32001,
                    outbound_ip: None,
                    enabled: true,
                }],
                load_balance_strategy: LoadBalanceStrategy::Failover,
                proxy_protocol: true,
            },
        ];

        r.sync_legacy_fields();
        assert_eq!(r.entry_node_id, 12);
        assert_eq!(r.listen_port, 12001);
        assert_eq!(r.entry_outbound_ip.as_deref(), Some("10.0.0.12"));
        // All exit hops disabled -> falls back to index 0
        assert_eq!(r.exit_node_id, Some(21));
        assert_eq!(r.ix_port, Some(21001));
        assert_eq!(r.exit_outbound_ip, None);
        // Egress mirrors stage 0
        assert_eq!(r.egress_node_id, Some(31));
        assert_eq!(r.egress_port, Some(31001));
        assert_eq!(r.egress_outbound_ip.as_deref(), Some("10.0.0.31"));
        assert!(!r.egress_proxy_protocol);

        assert!(r.is_entry_node(11));
        assert!(r.is_entry_node(12));
        assert_eq!(r.all_node_ids(), vec![11, 12, 21, 22, 31, 32]);

        r.mode = RuleMode::Direct;
        r.egress_stages.clear();
        r.sync_legacy_fields();
        assert!(r.exit_hops.is_empty());
        assert_eq!(r.exit_node_id, None);
        assert_eq!(r.ix_port, None);
        assert_eq!(r.exit_outbound_ip, None);
        assert!(!r.ix_proxy_protocol);
        assert_eq!(r.ix_load_balance_strategy, LoadBalanceStrategy::First);
        assert_eq!(r.egress_node_id, None);
        assert_eq!(r.egress_port, None);
        assert_eq!(r.egress_outbound_ip, None);
        assert!(!r.egress_proxy_protocol);
    }

    #[test]
    fn forward_rule_deserializes_legacy_json_without_structured_fields() {
        let raw = r#"{
            "id": 7,
            "name": "legacy-json",
            "enabled": true,
            "mode": "direct",
            "protocol": "tcp",
            "entry_node_id": 1,
            "listen_port": 10000,
            "entry_outbound_ip": null,
            "exit_node_id": null,
            "ix_port": null,
            "exit_outbound_ip": null,
            "targets": [{"host": "1.1.1.1", "port": 443, "enabled": true}],
            "load_balance_strategy": "first",
            "proxy_protocol_send": "off",
            "ix_proxy_protocol": false,
            "upload_bytes": 0,
            "download_bytes": 0,
            "remark": "",
            "created_at": ""
        }"#;
        let parsed: ForwardRule = serde_json::from_str(raw).expect("legacy ForwardRule JSON");
        assert!(parsed.entry_hops.is_empty());
        assert!(parsed.exit_hops.is_empty());
        assert_eq!(parsed.ix_load_balance_strategy, LoadBalanceStrategy::First);
        assert!(parsed.egress_stages.is_empty());
        assert_eq!(parsed.effective_entry_hops().len(), 1);
    }

    #[test]
    fn smart_strategy_serde_db_roundtrip_and_six_stage_cap() {
        assert_eq!(MAX_EXTRA_EGRESS_STAGES, 6);
        assert_eq!(LoadBalanceStrategy::Smart.as_str(), "smart");
        assert_eq!(
            LoadBalanceStrategy::from_db_str("smart"),
            LoadBalanceStrategy::Smart
        );
        let serialized = serde_json::to_string(&LoadBalanceStrategy::Smart).unwrap();
        assert_eq!(serialized, "\"smart\"");
        let parsed: LoadBalanceStrategy = serde_json::from_str(&serialized).unwrap();
        assert_eq!(parsed, LoadBalanceStrategy::Smart);
    }

    #[test]
    fn overseas_direct_role_and_blocked_protocol_normalization() {
        assert_eq!(NodeRole::OverseasDirect.as_str(), "overseas_direct");
        assert_eq!(
            NodeRole::from_db_str("overseas_direct"),
            NodeRole::OverseasDirect
        );
        let role_json = serde_json::to_string(&NodeRole::OverseasDirect).unwrap();
        assert_eq!(role_json, "\"overseas_direct\"");
        assert_eq!(
            serde_json::from_str::<NodeRole>(&role_json).unwrap(),
            NodeRole::OverseasDirect
        );

        assert!(!NodeRole::Entry.supports_blocked_protocols());
        assert!(!NodeRole::Relay.supports_blocked_protocols());
        assert!(!NodeRole::OverseasDirect.supports_blocked_protocols());
        assert!(NodeRole::Exit.supports_blocked_protocols());
        assert!(NodeRole::Egress.supports_blocked_protocols());

        assert!(NodeRole::Landing.supports_landing_protocols());
        assert!(NodeRole::OverseasDirect.supports_landing_protocols());
        assert!(!NodeRole::Entry.supports_landing_protocols());
        assert!(!NodeRole::Exit.supports_landing_protocols());
        assert!(!NodeRole::Relay.supports_landing_protocols());
        assert!(!NodeRole::Egress.supports_landing_protocols());

        assert_eq!(
            BlockedProtocol::normalize_for_role(NodeRole::Exit, None),
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            BlockedProtocol::normalize_for_role(NodeRole::Egress, None),
            BlockedProtocol::DEFAULT_BLOCKED.to_vec()
        );
        assert_eq!(
            BlockedProtocol::normalize_for_role(NodeRole::Exit, Some(&BlockedProtocol::ALL)),
            BlockedProtocol::ALL.to_vec()
        );
        assert!(BlockedProtocol::normalize_for_role(
            NodeRole::OverseasDirect,
            Some(&BlockedProtocol::ALL)
        )
        .is_empty());
        assert!(BlockedProtocol::normalize_for_role(NodeRole::Exit, Some(&[])).is_empty());

        let deduped = BlockedProtocol::normalize_for_role(
            NodeRole::Egress,
            Some(&[
                BlockedProtocol::Tls,
                BlockedProtocol::Http,
                BlockedProtocol::Tls,
            ]),
        );
        assert_eq!(deduped, vec![BlockedProtocol::Http, BlockedProtocol::Tls]);

        let encoded = serde_json::to_string(&BlockedProtocol::ALL).unwrap();
        assert_eq!(encoded, r#"["socks","fet","http","tls"]"#);
        let decoded: Vec<BlockedProtocol> = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, BlockedProtocol::ALL.to_vec());
    }

    #[test]
    fn filter_displayable_interfaces_strips_docker_virtual_and_non_routable_ips() {
        let nic = |name: &str, ipv4: &str| NodeInterfaceInfo {
            name: name.to_string(),
            ipv4: ipv4.to_string(),
        };

        // Turin-like host: strip docker0 and br-*, keep eth0
        let turin = filter_displayable_interfaces(vec![
            nic("br-35c1af5f8d90", "172.19.0.1"),
            nic("docker0", "172.17.0.1"),
            nic("eth0", "216.236.61.26"),
        ]);
        assert_eq!(turin, vec![nic("eth0", "216.236.61.26")]);

        // [V5] CNIX HK-like host: preserve real host bridge br0 while stripping br-*, docker0, virbr0
        let v5_cnix = filter_displayable_interfaces(vec![
            nic("br-1d6cb359c316", "172.24.0.1"),
            nic("docker0", "172.17.0.1"),
            nic("virbr0", "192.168.122.1"),
            nic("br0", "138.252.162.111"),
            nic("br0", "193.227.109.112"),
        ]);
        assert_eq!(
            v5_cnix,
            vec![
                nic("br0", "138.252.162.111"),
                nic("br0", "193.227.109.112"),
            ]
        );

        // Preserve legitimate VPC/IX RFC1918 and host NICs
        let valid_vpc = vec![
            nic("bond0", "203.0.113.5"),
            nic("ens5", "10.0.16.10"),
            nic("eth0", "172.30.5.227"),
            nic("eth2", "192.168.80.143"),
            nic("venet0", "198.51.100.20"),
            nic("vmbr0", "198.51.100.10"),
        ];
        assert_eq!(filter_displayable_interfaces(valid_vpc.clone()), valid_vpc);

        // Filter all ignored virtual/container/hypervisor/tunnel interface prefixes
        let ignored_ifaces = [
            "lo",
            "lo:0",
            "docker_gwbridge",
            "veth12a",
            "podman0",
            "cni0",
            "flannel.1",
            "cali123",
            "cilium_host",
            "kube-ipvs0",
            "lxcbr0",
            "lxdbr0",
            "incusbr0",
            "vboxnet0",
            "vmnet8",
            "vnet0",
            "tap0",
            "dummy0",
            "tun0",
            "utun0",
            "wg0",
            "tailscale0",
            "zt1234",
            "sit0",
            "gre0",
            "ip6tnl0",
            "ip_vti0",
            "vxlan0",
            "geneve0",
            "ipip0",
        ]
        .into_iter()
        .map(|name| nic(name, "10.99.0.1"))
        .collect::<Vec<_>>();
        assert!(filter_displayable_interfaces(ignored_ifaces).is_empty());

        // Filter non-routable / Fake-IP / malformed IPv4s even on eth0
        let bad_ips = [
            "0.0.0.0",
            "0.1.2.3",
            "127.0.0.1",
            "169.254.169.254",
            "198.18.0.1",
            "198.19.255.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "not-an-ip",
        ]
        .into_iter()
        .map(|ip| nic("eth0", ip))
        .collect::<Vec<_>>();
        assert!(filter_displayable_interfaces(bad_ips).is_empty());

        // Deduplicates and sorts deterministically
        let dupes = filter_displayable_interfaces(vec![
            nic(" eth1 ", " 10.0.0.2 "),
            nic("eth0", "10.0.0.3"),
            nic("eth0", "10.0.0.1"),
            nic("eth1", "10.0.0.2"),
        ]);
        assert_eq!(
            dupes,
            vec![
                nic("eth0", "10.0.0.1"),
                nic("eth0", "10.0.0.3"),
                nic("eth1", "10.0.0.2"),
            ]
        );
    }

    #[test]
    fn landing_role_country_normalization_and_validation() {
        assert_eq!(NodeRole::Landing.as_str(), "landing");
        assert_eq!(NodeRole::from_db_str("landing"), NodeRole::Landing);
        assert!(NodeRole::Landing.is_exit_category());
        assert!(NodeRole::Exit.is_exit_category());
        assert!(NodeRole::Egress.is_exit_category());
        assert!(!NodeRole::Entry.is_exit_category());
        assert!(!NodeRole::Landing.supports_blocked_protocols());

        assert_eq!(normalize_node_country(NodeRole::Entry, None), "CN");
        assert_eq!(normalize_node_country(NodeRole::Exit, None), "");
        assert_eq!(normalize_node_country(NodeRole::Landing, None), "");
        assert_eq!(normalize_node_country(NodeRole::Landing, Some("香港")), "HK");
        assert_eq!(normalize_node_country(NodeRole::Landing, Some("🇯🇵")), "JP");
        assert_eq!(normalize_node_country(NodeRole::Landing, Some("us")), "US");
        assert_eq!(normalize_node_country(NodeRole::Entry, Some("hk")), "HK");
        assert_eq!(infer_country_from_text("Tokyo-JP-01"), Some("JP"));
        assert_eq!(infer_country_from_text("新加坡CNIX"), Some("SG"));
        assert_eq!(infer_country_from_text("🇭🇰 HK-Landing"), Some("HK"));

        let mut rule = legacy_rule(RuleMode::IxChain);
        rule.targets.push(RuleTarget {
            host: "203.0.113.10".into(),
            port: 2525,
            enabled: true,
            landing_node_id: Some(99),
            landing_protocol: Some(LandingProtocolKind::Ss),
        });
        assert_eq!(rule.all_node_ids(), vec![10, 20, 30]);
        assert_eq!(rule.referenced_node_ids(), vec![10, 20, 30, 99]);

        let valid_ss = LandingProtocolDeploySpec {
            protocol: LandingProtocolKind::Ss,
            port: Some(2525),
            ss_cipher: Some("2022-blake3-aes-256-gcm".into()),
            password: Some("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".into()),
            username: None,
            psk: None,
            snell_version: None,
            sni: None,
            anytls_cert_mode: None,
            anytls_acme_dns: None,
            anytls_acme_wildcard: None,
            anytls_acme_env: None,
            wg_peer_name: None,
            wg_mtu: None,
        };
        assert!(validate_landing_deploy_spec(&valid_ss).is_ok());

        let bad_ss = LandingProtocolDeploySpec {
            password: Some("not-base64".into()),
            ..valid_ss
        };
        assert!(validate_landing_deploy_spec(&bad_ss).is_err());

        let bad_wg = LandingProtocolDeploySpec {
            protocol: LandingProtocolKind::Wg,
            port: Some(51820),
            ss_cipher: None,
            password: None,
            username: None,
            psk: None,
            snell_version: None,
            sni: None,
            anytls_cert_mode: None,
            anytls_acme_dns: None,
            anytls_acme_wildcard: None,
            anytls_acme_env: None,
            wg_peer_name: Some("bad peer!".into()),
            wg_mtu: Some(1280),
        };
        assert!(validate_landing_deploy_spec(&bad_wg).is_err());
    }

    #[test]
    fn edge_region_inference_and_domain_matching_work() {
        assert_eq!(EdgeRegion::infer_from_country("JP"), Some(EdgeRegion::Jp));
        assert_eq!(EdgeRegion::infer_from_country("日本"), Some(EdgeRegion::Jp));
        assert_eq!(EdgeRegion::infer_from_country("HK"), Some(EdgeRegion::Hk));
        assert_eq!(EdgeRegion::infer_from_country("US"), Some(EdgeRegion::Us));
        assert_eq!(EdgeRegion::infer_from_country("CA"), Some(EdgeRegion::Us));
        assert_eq!(EdgeRegion::infer_from_country("DE"), Some(EdgeRegion::Eu));
        assert_eq!(EdgeRegion::infer_from_country("NL"), Some(EdgeRegion::Eu));
        assert_eq!(EdgeRegion::infer_from_country("CN"), None);
        assert_eq!(EdgeRegion::infer_from_country("SG"), Some(EdgeRegion::Sg));
        assert_eq!(EdgeRegion::infer_from_country("新加坡"), Some(EdgeRegion::Sg));
        assert_eq!(EdgeRegion::infer_from_country("KR"), None);

        assert_eq!(
            normalize_edge_domain(" APP.Example.COM. "),
            Some("app.example.com".to_string())
        );
        assert_eq!(
            normalize_edge_domain("*.example.com"),
            Some("*.example.com".to_string())
        );
        assert_eq!(normalize_edge_domain("*.*.example.com"), None);
        assert_eq!(normalize_edge_domain("localhost"), None);
        assert_eq!(normalize_edge_domain("-bad.example.com"), None);

        assert!(cert_matches_domain("app.example.com", "APP.example.com"));
        assert!(cert_matches_domain("*.example.com", "app.example.com"));
        assert!(!cert_matches_domain("*.example.com", "example.com"));
        assert!(!cert_matches_domain("*.example.com", "a.b.example.com"));
        assert!(!cert_matches_domain("app.example.com", "other.example.com"));
    }

    #[test]
    fn edge_waf_config_defaults_off_and_validates_cidrs() {
        let def = EdgeWafConfig::default();
        assert!(!def.enabled);
        assert_eq!(def.mode, EdgeWafMode::Block);
        assert!(!def.rate_limit_enabled);
        assert!(!def.block_sensitive_paths);
        assert!(!def.block_sqli_xss_traversal);
        assert!(!def.block_bad_ua);
        assert!(!def.pow_enabled);
        assert_eq!(def.max_body_bytes, 0);

        let mut ok_cfg = def.clone();
        ok_cfg.enabled = true;
        ok_cfg.ip_whitelist = vec!["1.2.3.4".into(), "10.0.0.0/8".into(), "2001:db8::/32".into()];
        ok_cfg.ip_blacklist = vec!["198.51.100.7".into()];
        ok_cfg.custom_blocked_paths = vec![" /Secret/ ".into()];
        ok_cfg.custom_blocked_uas = vec![" BadBot ".into()];
        let validated = validate_edge_waf_config(&ok_cfg).unwrap();
        assert_eq!(validated.custom_blocked_paths, vec!["/secret/"]);
        assert_eq!(validated.custom_blocked_uas, vec!["badbot"]);

        let mut bad_cidr = def.clone();
        bad_cidr.ip_blacklist = vec!["1.2.3.4/33".into()];
        assert!(validate_edge_waf_config(&bad_cidr).is_err());

        let mut bad_ip = def;
        bad_ip.ip_whitelist = vec!["not-an-ip".into()];
        assert!(validate_edge_waf_config(&bad_ip).is_err());
    }
}
