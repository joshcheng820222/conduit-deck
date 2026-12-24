use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, Copy)]
pub struct IspMeta {
    pub key: &'static str,
    pub label: &'static str,
    pub subtitle: &'static str,
}

#[derive(Debug, Clone, Copy)]
pub struct EgressCategoryMeta {
    pub key: &'static str,
    pub label: &'static str,
    pub subtitle: &'static str,
    pub accent: &'static str,
}

pub const ISP_CT: IspMeta = IspMeta {
    key: "ct",
    label: "中国电信",
    subtitle: "163 / CN2",
};
pub const ISP_CU: IspMeta = IspMeta {
    key: "cu",
    label: "中国联通",
    subtitle: "4837 / 9929",
};
pub const ISP_CM: IspMeta = IspMeta {
    key: "cm",
    label: "中国移动",
    subtitle: "CMI / CMIN2",
};
pub const ISP_CN_OTHER: IspMeta = IspMeta {
    key: "cn_other",
    label: "国内云与多线",
    subtitle: "云厂商 · 教育 · 广电",
};
pub const ISP_OVERSEAS: IspMeta = IspMeta {
    key: "overseas",
    label: "海外公网",
    subtitle: "国际公网直连",
};

pub const EGRESS_GOOGLE: EgressCategoryMeta = EgressCategoryMeta {
    key: "google",
    label: "Google 生态",
    subtitle: "YouTube · 搜索 · GCP",
    accent: "#ef4444",
};
pub const EGRESS_CDN: EgressCategoryMeta = EgressCategoryMeta {
    key: "cdn",
    label: "全球 CDN 边缘",
    subtitle: "Cloudflare · Fastly · Akamai",
    accent: "#f97316",
};
pub const EGRESS_SOCIAL: EgressCategoryMeta = EgressCategoryMeta {
    key: "social",
    label: "社交与通讯",
    subtitle: "Telegram · Discord · Meta · X",
    accent: "#0ea5e9",
};
pub const EGRESS_AI: EgressCategoryMeta = EgressCategoryMeta {
    key: "ai",
    label: "AI 与开发生态",
    subtitle: "OpenAI · Anthropic · GitHub",
    accent: "#a855f7",
};
pub const EGRESS_APPLE: EgressCategoryMeta = EgressCategoryMeta {
    key: "apple",
    label: "苹果生态",
    subtitle: "iCloud · App Store",
    accent: "#64748b",
};
pub const EGRESS_STREAMING: EgressCategoryMeta = EgressCategoryMeta {
    key: "streaming",
    label: "国际流媒体",
    subtitle: "Netflix · 流媒体",
    accent: "#e11d48",
};
pub const EGRESS_CLOUD: EgressCategoryMeta = EgressCategoryMeta {
    key: "cloud",
    label: "国际公有云",
    subtitle: "AWS · Azure · Oracle · OVH",
    accent: "#14b8a6",
};
pub const EGRESS_CN_CLOUD: EgressCategoryMeta = EgressCategoryMeta {
    key: "cn_cloud",
    label: "国内云与三网",
    subtitle: "阿里云 · 腾讯云 · 国内运营商",
    accent: "#71717a",
};
pub const EGRESS_OTHER: EgressCategoryMeta = EgressCategoryMeta {
    key: "other",
    label: "独立站点与长尾",
    subtitle: "其他公网目的地",
    accent: "#94a3b8",
};

fn parse_prefix_ip(prefix: &str) -> Option<IpAddr> {
    let base = prefix.split('/').next()?.trim();
    base.parse::<IpAddr>().ok()
}

fn match_v4(ip: Ipv4Addr, net: [u8; 4], bits: u8) -> bool {
    if bits == 0 {
        return true;
    }
    let ip_u = u32::from(ip);
    let net_u = u32::from_be_bytes(net);
    let mask = if bits >= 32 {
        u32::MAX
    } else {
        !0u32 << (32 - bits)
    };
    (ip_u & mask) == (net_u & mask)
}

fn match_v6(ip: Ipv6Addr, prefix_segs: [u16; 4], bits: u8) -> bool {
    if bits == 0 {
        return true;
    }
    let ip_hi = u64::from_be_bytes(ip.octets()[0..8].try_into().unwrap());
    let net_hi = ((prefix_segs[0] as u64) << 48)
        | ((prefix_segs[1] as u64) << 32)
        | ((prefix_segs[2] as u64) << 16)
        | (prefix_segs[3] as u64);
    let mask = if bits >= 64 {
        u64::MAX
    } else {
        !0u64 << (64 - bits)
    };
    (ip_hi & mask) == (net_hi & mask)
}

const CT_V4: &[([u8; 4], u8)] = &[
    ([14, 16, 0, 0], 12),
    ([27, 16, 0, 0], 12),
    ([36, 32, 0, 0], 11),
    ([42, 200, 0, 0], 13),
    ([49, 64, 0, 0], 11),
    ([58, 32, 0, 0], 11),
    ([58, 208, 0, 0], 12),
    ([59, 32, 0, 0], 11),
    ([60, 160, 0, 0], 11),
    ([61, 128, 0, 0], 10),
    ([101, 64, 0, 0], 10),
    ([110, 80, 0, 0], 12),
    ([111, 160, 0, 0], 11),
    ([112, 80, 0, 0], 12),
    ([113, 64, 0, 0], 10),
    ([114, 216, 0, 0], 13),
    ([115, 192, 0, 0], 10),
    ([116, 16, 0, 0], 12),
    ([117, 64, 0, 0], 10),
    ([118, 112, 0, 0], 12),
    ([119, 120, 0, 0], 13),
    ([121, 8, 0, 0], 13),
    ([121, 224, 0, 0], 11),
    ([122, 192, 0, 0], 11),
    ([124, 88, 0, 0], 13),
    ([125, 64, 0, 0], 10),
    ([171, 80, 0, 0], 12),
    ([175, 0, 0, 0], 11),
    ([180, 96, 0, 0], 11),
    ([182, 128, 0, 0], 10),
    ([183, 128, 0, 0], 10),
    ([202, 96, 0, 0], 11),
    ([218, 0, 0, 0], 10),
    ([219, 128, 0, 0], 11),
    ([220, 160, 0, 0], 11),
    ([221, 224, 0, 0], 11),
    ([222, 64, 0, 0], 10),
];

const CU_V4: &[([u8; 4], u8)] = &[
    ([27, 184, 0, 0], 13),
    ([42, 80, 0, 0], 12),
    ([58, 16, 0, 0], 12),
    ([58, 240, 0, 0], 12),
    ([60, 0, 0, 0], 11),
    ([61, 48, 0, 0], 12),
    ([61, 135, 0, 0], 16),
    ([106, 112, 0, 0], 12),
    ([110, 240, 0, 0], 12),
    ([111, 192, 0, 0], 11),
    ([112, 224, 0, 0], 11),
    ([113, 128, 0, 0], 10),
    ([114, 240, 0, 0], 12),
    ([115, 48, 0, 0], 12),
    ([116, 128, 0, 0], 10),
    ([119, 160, 0, 0], 11),
    ([121, 16, 0, 0], 12),
    ([122, 96, 0, 0], 12),
    ([123, 112, 0, 0], 12),
    ([123, 128, 0, 0], 10),
    ([124, 64, 0, 0], 12),
    ([124, 128, 0, 0], 10),
    ([125, 32, 0, 0], 11),
    ([153, 32, 0, 0], 12),
    ([171, 8, 0, 0], 13),
    ([210, 21, 0, 0], 16),
    ([218, 56, 0, 0], 13),
    ([221, 0, 0, 0], 11),
    ([221, 192, 0, 0], 11),
    ([222, 128, 0, 0], 11),
];

const CM_V4: &[([u8; 4], u8)] = &[
    ([36, 128, 0, 0], 10),
    ([39, 128, 0, 0], 10),
    ([111, 0, 0, 0], 10),
    ([112, 0, 0, 0], 11),
    ([112, 32, 0, 0], 12),
    ([117, 128, 0, 0], 10),
    ([120, 192, 0, 0], 10),
    ([183, 192, 0, 0], 10),
    ([211, 136, 0, 0], 13),
    ([218, 200, 0, 0], 13),
    ([221, 176, 0, 0], 12),
    ([223, 64, 0, 0], 10),
];

const CN_CLOUD_V4: &[([u8; 4], u8)] = &[
    // Aliyun
    ([39, 96, 0, 0], 12),
    ([47, 92, 0, 0], 14),
    ([47, 96, 0, 0], 12),
    ([47, 112, 0, 0], 12),
    ([101, 200, 0, 0], 15),
    ([106, 14, 0, 0], 15),
    ([118, 31, 0, 0], 16),
    ([120, 24, 0, 0], 14),
    ([121, 40, 0, 0], 14),
    ([121, 196, 0, 0], 14),
    ([139, 196, 0, 0], 16),
    ([139, 224, 0, 0], 16),
    // Tencent Cloud
    ([43, 128, 0, 0], 13),
    ([49, 232, 0, 0], 14),
    ([81, 68, 0, 0], 14),
    ([101, 32, 0, 0], 14),
    ([106, 52, 0, 0], 14),
    ([111, 229, 0, 0], 16),
    ([118, 24, 0, 0], 14),
    ([119, 28, 0, 0], 15),
    ([119, 45, 0, 0], 16),
    ([121, 4, 0, 0], 14),
    ([124, 220, 0, 0], 14),
    ([129, 204, 0, 0], 14),
    ([150, 158, 0, 0], 16),
    ([159, 75, 0, 0], 16),
    ([175, 24, 0, 0], 14),
    ([182, 254, 0, 0], 16),
    ([203, 195, 0, 0], 16),
    // Huawei / Volc / CERNET
    ([114, 115, 0, 0], 16),
    ([114, 116, 0, 0], 16),
    ([121, 36, 0, 0], 15),
    ([124, 70, 0, 0], 15),
    ([166, 111, 0, 0], 16),
    ([202, 112, 0, 0], 12),
];

const GOOGLE_V4: &[([u8; 4], u8)] = &[
    ([8, 8, 4, 0], 24),
    ([8, 8, 8, 0], 24),
    ([34, 0, 0, 0], 9),
    ([35, 184, 0, 0], 13),
    ([35, 192, 0, 0], 12),
    ([35, 208, 0, 0], 12),
    ([35, 224, 0, 0], 12),
    ([35, 240, 0, 0], 13),
    ([64, 233, 160, 0], 19),
    ([66, 102, 0, 0], 20),
    ([66, 249, 64, 0], 19),
    ([72, 14, 192, 0], 18),
    ([74, 125, 0, 0], 16),
    ([108, 177, 0, 0], 17),
    ([142, 250, 0, 0], 15),
    ([172, 217, 0, 0], 16),
    ([172, 253, 0, 0], 16),
    ([173, 194, 0, 0], 16),
    ([209, 85, 128, 0], 17),
    ([216, 58, 192, 0], 19),
    ([216, 239, 32, 0], 19),
];

const CDN_V4: &[([u8; 4], u8)] = &[
    // Cloudflare
    ([1, 0, 0, 0], 24),
    ([1, 1, 1, 0], 24),
    ([104, 16, 0, 0], 12),
    ([108, 162, 192, 0], 18),
    ([131, 0, 72, 0], 22),
    ([141, 101, 64, 0], 18),
    ([162, 158, 0, 0], 15),
    ([172, 64, 0, 0], 13),
    ([173, 245, 48, 0], 20),
    ([188, 114, 96, 0], 20),
    ([190, 93, 240, 0], 20),
    ([197, 234, 240, 0], 22),
    ([198, 41, 128, 0], 17),
    // Fastly
    ([151, 101, 0, 0], 16),
    ([199, 232, 0, 0], 16),
    // Akamai
    ([23, 0, 0, 0], 12),
    ([23, 32, 0, 0], 11),
    ([23, 64, 0, 0], 14),
    ([23, 192, 0, 0], 11),
    ([104, 64, 0, 0], 10),
    ([184, 24, 0, 0], 13),
    ([184, 50, 0, 0], 15),
    ([184, 84, 0, 0], 14),
];

const SOCIAL_V4: &[([u8; 4], u8)] = &[
    // Telegram
    ([91, 108, 4, 0], 22),
    ([91, 108, 8, 0], 21),
    ([91, 108, 16, 0], 21),
    ([91, 108, 56, 0], 22),
    ([95, 161, 64, 0], 20),
    ([149, 154, 160, 0], 20),
    // Meta
    ([31, 13, 24, 0], 21),
    ([31, 13, 64, 0], 18),
    ([66, 220, 144, 0], 20),
    ([69, 63, 176, 0], 20),
    ([157, 240, 0, 0], 16),
    ([179, 60, 192, 0], 22),
    // X / Twitter
    ([104, 244, 40, 0], 21),
    ([199, 16, 156, 0], 22),
    ([199, 59, 148, 0], 22),
    // Discord
    ([162, 159, 128, 0], 20),
];

const AI_DEV_V4: &[([u8; 4], u8)] = &[
    // GitHub
    ([140, 82, 112, 0], 20),
    ([185, 199, 108, 0], 22),
    ([192, 30, 252, 0], 22),
    ([20, 205, 243, 0], 24),
    // Anthropic / OpenAI dedicated blocks
    ([160, 79, 104, 0], 21),
    ([23, 98, 142, 0], 24),
    ([13, 107, 237, 0], 24),
];

const STREAMING_V4: &[([u8; 4], u8)] = &[
    ([23, 246, 0, 0], 18),
    ([37, 77, 184, 0], 21),
    ([45, 57, 0, 0], 17),
    ([64, 120, 128, 0], 17),
    ([66, 197, 128, 0], 17),
    ([108, 175, 32, 0], 20),
    ([192, 173, 64, 0], 18),
    ([198, 38, 96, 0], 19),
    ([198, 45, 48, 0], 20),
];

const CLOUD_V4: &[([u8; 4], u8)] = &[
    // AWS
    ([3, 0, 0, 0], 9),
    ([13, 32, 0, 0], 11),
    ([13, 112, 0, 0], 12),
    ([13, 224, 0, 0], 12),
    ([15, 160, 0, 0], 11),
    ([18, 32, 0, 0], 11),
    ([18, 128, 0, 0], 9),
    ([34, 192, 0, 0], 10),
    ([35, 152, 0, 0], 13),
    ([35, 160, 0, 0], 11),
    ([44, 192, 0, 0], 10),
    ([52, 0, 0, 0], 10),
    ([54, 64, 0, 0], 10),
    ([54, 144, 0, 0], 12),
    ([54, 160, 0, 0], 11),
    ([54, 192, 0, 0], 10),
    ([99, 80, 0, 0], 12),
    // Azure
    ([13, 64, 0, 0], 11),
    ([20, 0, 0, 0], 8),
    ([40, 64, 0, 0], 10),
    ([51, 104, 0, 0], 13),
    ([52, 160, 0, 0], 11),
    ([52, 224, 0, 0], 11),
    ([104, 40, 0, 0], 13),
    // Oracle Cloud
    ([129, 146, 0, 0], 15),
    ([132, 145, 0, 0], 16),
    ([138, 2, 0, 0], 15),
    ([140, 238, 0, 0], 16),
    ([150, 230, 0, 0], 16),
    ([152, 67, 0, 0], 16),
    // DigitalOcean
    ([104, 131, 0, 0], 16),
    ([134, 209, 0, 0], 16),
    ([137, 184, 0, 0], 16),
    ([143, 198, 0, 0], 16),
    ([159, 65, 0, 0], 16),
    ([164, 90, 0, 0], 15),
    ([167, 71, 0, 0], 16),
    ([167, 99, 0, 0], 16),
    // OVH
    ([51, 38, 0, 0], 16),
    ([51, 68, 0, 0], 16),
    ([51, 75, 0, 0], 16),
    ([51, 77, 0, 0], 16),
    ([51, 83, 0, 0], 16),
    ([51, 89, 0, 0], 16),
    ([51, 91, 0, 0], 16),
    ([54, 36, 0, 0], 15),
    ([137, 74, 0, 0], 16),
    ([145, 239, 0, 0], 16),
];

fn in_v4_list(ip: Ipv4Addr, list: &[([u8; 4], u8)]) -> bool {
    list.iter().any(|&(net, bits)| match_v4(ip, net, bits))
}

pub fn classify_inbound_isp(prefix: &str) -> IspMeta {
    let Some(ip) = parse_prefix_ip(prefix) else {
        return ISP_OVERSEAS;
    };
    match ip {
        IpAddr::V4(v4) => {
            if in_v4_list(v4, CN_CLOUD_V4) {
                ISP_CN_OTHER
            } else if in_v4_list(v4, CT_V4) {
                ISP_CT
            } else if in_v4_list(v4, CU_V4) {
                ISP_CU
            } else if in_v4_list(v4, CM_V4) {
                ISP_CM
            } else {
                ISP_OVERSEAS
            }
        }
        IpAddr::V6(v6) => {
            if match_v6(v6, [0x240e, 0, 0, 0], 16) {
                ISP_CT
            } else if match_v6(v6, [0x2408, 0, 0, 0], 16) {
                ISP_CU
            } else if match_v6(v6, [0x2409, 0, 0, 0], 16) {
                ISP_CM
            } else if match_v6(v6, [0x2400, 0x3200, 0, 0], 32)
                || match_v6(v6, [0x2402, 0x4e00, 0, 0], 32)
            {
                ISP_CN_OTHER
            } else {
                ISP_OVERSEAS
            }
        }
    }
}

pub fn classify_egress_category(prefix: &str, _dest_port: u16) -> EgressCategoryMeta {
    if prefix == "other" {
        return EGRESS_OTHER;
    }
    let Some(ip) = parse_prefix_ip(prefix) else {
        return EGRESS_OTHER;
    };
    match ip {
        IpAddr::V4(v4) => {
            if in_v4_list(v4, AI_DEV_V4) {
                EGRESS_AI
            } else if in_v4_list(v4, SOCIAL_V4) {
                EGRESS_SOCIAL
            } else if in_v4_list(v4, STREAMING_V4) {
                EGRESS_STREAMING
            } else if match_v4(v4, [17, 0, 0, 0], 8) {
                EGRESS_APPLE
            } else if in_v4_list(v4, GOOGLE_V4) {
                EGRESS_GOOGLE
            } else if in_v4_list(v4, CDN_V4) {
                EGRESS_CDN
            } else if in_v4_list(v4, CLOUD_V4) {
                EGRESS_CLOUD
            } else if classify_inbound_isp(prefix).key != "overseas" {
                EGRESS_CN_CLOUD
            } else {
                EGRESS_OTHER
            }
        }
        IpAddr::V6(v6) => {
            if match_v6(v6, [0x2001, 0x0b28, 0xf23d, 0], 48)
                || match_v6(v6, [0x2001, 0x067c, 0x04e8, 0], 48)
                || match_v6(v6, [0x2a03, 0x2880, 0, 0], 32)
            {
                EGRESS_SOCIAL
            } else if match_v6(v6, [0x2a00, 0x86c0, 0, 0], 32) {
                EGRESS_STREAMING
            } else if match_v6(v6, [0x2620, 0x0149, 0, 0], 32)
                || match_v6(v6, [0x2403, 0x0300, 0, 0], 32)
            {
                EGRESS_APPLE
            } else if match_v6(v6, [0x2607, 0xf8b0, 0, 0], 32)
                || match_v6(v6, [0x2a00, 0x1450, 0, 0], 32)
                || match_v6(v6, [0x2404, 0x6800, 0, 0], 32)
            {
                EGRESS_GOOGLE
            } else if match_v6(v6, [0x2606, 0x4700, 0, 0], 32)
                || match_v6(v6, [0x2400, 0xcb00, 0, 0], 32)
                || match_v6(v6, [0x2a04, 0x4e40, 0, 0], 32)
            {
                EGRESS_CDN
            } else if match_v6(v6, [0x2600, 0x1f00, 0, 0], 24)
                || match_v6(v6, [0x2406, 0xda00, 0, 0], 24)
            {
                EGRESS_CLOUD
            } else if classify_inbound_isp(prefix).key != "overseas" {
                EGRESS_CN_CLOUD
            } else {
                EGRESS_OTHER
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_chinese_isps_and_overseas_prefixes() {
        assert_eq!(classify_inbound_isp("58.32.10.0/24").key, "ct");
        assert_eq!(classify_inbound_isp("240e:390:1234::/48").key, "ct");
        assert_eq!(classify_inbound_isp("123.125.10.0/24").key, "cu");
        assert_eq!(classify_inbound_isp("2408:8207:100::/48").key, "cu");
        assert_eq!(classify_inbound_isp("120.232.10.0/24").key, "cm");
        assert_eq!(classify_inbound_isp("2409:8a55:100::/48").key, "cm");
        assert_eq!(classify_inbound_isp("47.100.12.0/24").key, "cn_other");
        assert_eq!(classify_inbound_isp("198.51.100.0/24").key, "overseas");
    }

    #[test]
    fn classifies_major_egress_ecosystems() {
        assert_eq!(classify_egress_category("142.250.72.0/24", 443).key, "google");
        assert_eq!(classify_egress_category("2607:f8b0:4005::/48", 443).key, "google");
        assert_eq!(classify_egress_category("104.21.44.0/24", 443).key, "cdn");
        assert_eq!(classify_egress_category("149.154.167.0/24", 443).key, "social");
        assert_eq!(classify_egress_category("140.82.121.0/24", 443).key, "ai");
        assert_eq!(classify_egress_category("17.253.144.0/24", 443).key, "apple");
        assert_eq!(classify_egress_category("45.57.10.0/24", 443).key, "streaming");
        assert_eq!(classify_egress_category("54.239.28.0/24", 443).key, "cloud");
        assert_eq!(classify_egress_category("47.100.12.0/24", 443).key, "cn_cloud");
        assert_eq!(classify_egress_category("other", 0).key, "other");
    }
}
