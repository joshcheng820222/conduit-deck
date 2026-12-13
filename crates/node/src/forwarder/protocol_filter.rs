use conduit_deck_shared::models::BlockedProtocol;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SniffDecision {
    Allow,
    NeedMore(BlockedProtocol),
    Block(BlockedProtocol),
}

pub const SNIFF_MAX_BYTES: usize = 2048;

const HTTP_METHODS: &[&[u8]] = &[
    b"GET ",
    b"POST ",
    b"PUT ",
    b"DELETE ",
    b"HEAD ",
    b"OPTIONS ",
    b"PATCH ",
    b"CONNECT ",
    b"TRACE ",
    b"PROPFIND ",
    b"MKCOL ",
    b"COPY ",
    b"MOVE ",
    b"LOCK ",
    b"UNLOCK ",
];

const H2_PREFACE: &[u8] = b"PRI * HTTP/2.0\r\n";
const MAX_TLS_RECORD_LEN: usize = 18432;
const MIN_FET_BYTES: usize = 16;

fn is_printable_ascii(b: u8) -> bool {
    (0x20..=0x7e).contains(&b)
}

fn is_valid_socks5_method(m: u8) -> bool {
    matches!(m, 0x00..=0x09 | 0x80..=0xfe)
}

pub fn is_socks(buf: &[u8]) -> bool {
    // SOCKS5 greeting: VER=0x05, NMETHODS (1..=16), distinct valid methods
    if buf.len() >= 3 && buf[0] == 0x05 {
        let nmethods = buf[1] as usize;
        if (1..=16).contains(&nmethods) && buf.len() == 2 + nmethods {
            let methods = &buf[2..];
            for (i, &m) in methods.iter().enumerate() {
                if !is_valid_socks5_method(m) || methods[..i].contains(&m) {
                    return false;
                }
            }
            return true;
        }
        return false;
    }

    // SOCKS4 / SOCKS4a: VER=0x04, CD=0x01|0x02, DSTPORT!=0, DSTIP, USERID\0 [, DOMAIN\0]
    if buf.len() >= 9 && buf[0] == 0x04 && matches!(buf[1], 0x01 | 0x02) {
        if u16::from_be_bytes([buf[2], buf[3]]) == 0 {
            return false;
        }
        let Some(rel1) = buf[8..].iter().position(|&b| b == 0) else {
            return false;
        };
        let nul1 = 8 + rel1;
        if !buf[8..nul1].iter().copied().all(is_printable_ascii) {
            return false;
        }
        let is_socks4a = buf[4..7] == [0, 0, 0] && buf[7] != 0;
        if is_socks4a {
            let rest_start = nul1 + 1;
            if rest_start >= buf.len() {
                return false;
            }
            let Some(rel2) = buf[rest_start..].iter().position(|&b| b == 0) else {
                return false;
            };
            let nul2 = rest_start + rel2;
            if nul2 == rest_start {
                return false;
            }
            if !buf[rest_start..nul2]
                .iter()
                .all(|&b| (0x21..=0x7e).contains(&b))
            {
                return false;
            }
            return buf.len() == nul2 + 1;
        }
        return buf.len() == nul1 + 1;
    }

    false
}

fn could_be_partial_socks(buf: &[u8]) -> bool {
    if buf.is_empty() {
        return true;
    }
    if buf[0] == 0x05 {
        if buf.len() == 1 {
            return true;
        }
        let nmethods = buf[1] as usize;
        if !(1..=16).contains(&nmethods) || buf.len() >= 2 + nmethods {
            return false;
        }
        let methods = &buf[2..];
        for (i, &m) in methods.iter().enumerate() {
            if !is_valid_socks5_method(m) || methods[..i].contains(&m) {
                return false;
            }
        }
        return true;
    }
    if buf[0] == 0x04 {
        if buf.len() == 1 {
            return true;
        }
        if !matches!(buf[1], 0x01 | 0x02) {
            return false;
        }
        if buf.len() >= 4 && u16::from_be_bytes([buf[2], buf[3]]) == 0 {
            return false;
        }
        if buf.len() < 9 {
            return true;
        }
        if buf.len() > 512 {
            return false;
        }
        let is_socks4a = buf[4..7] == [0, 0, 0] && buf[7] != 0;
        if let Some(rel1) = buf[8..].iter().position(|&b| b == 0) {
            let nul1 = 8 + rel1;
            if !buf[8..nul1].iter().copied().all(is_printable_ascii) {
                return false;
            }
            if is_socks4a {
                let rest = &buf[nul1 + 1..];
                if rest.iter().any(|&b| b == 0) {
                    return false;
                }
                return rest.iter().all(|&b| (0x21..=0x7e).contains(&b));
            }
            return false;
        }
        return buf[8..].iter().copied().all(is_printable_ascii);
    }
    false
}

pub fn is_http(buf: &[u8]) -> bool {
    if buf.starts_with(H2_PREFACE) {
        return true;
    }
    let Some(&method) = HTTP_METHODS.iter().find(|m| buf.starts_with(m)) else {
        return false;
    };

    let line_end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
    let mut first_line = &buf[..line_end];
    if first_line.last() == Some(&b'\r') {
        first_line = &first_line[..first_line.len() - 1];
    }
    if !first_line.iter().copied().all(is_printable_ascii) {
        return false;
    }

    let after_method = &first_line[method.len()..];
    if after_method.is_empty() {
        return false;
    }

    if let Some(pos) = after_method.windows(6).position(|w| w == b" HTTP/") {
        let target = &after_method[..pos];
        let version_rest = &after_method[pos + 6..];
        return !target.is_empty()
            && !target.contains(&b' ')
            && !version_rest.is_empty()
            && version_rest[0].is_ascii_digit();
    }

    false
}

fn could_be_partial_http(buf: &[u8]) -> bool {
    if buf.is_empty() {
        return true;
    }
    if H2_PREFACE.starts_with(buf) {
        return true;
    }
    if HTTP_METHODS.iter().any(|m| m.starts_with(buf)) {
        return true;
    }
    if let Some(&method) = HTTP_METHODS.iter().find(|m| buf.starts_with(m)) {
        if buf.contains(&b'\n') || buf.len() > SNIFF_MAX_BYTES {
            return false;
        }
        let check = if buf.last() == Some(&b'\r') {
            &buf[..buf.len() - 1]
        } else {
            buf
        };
        if !check.iter().copied().all(is_printable_ascii) {
            return false;
        }
        let after_method = &check[method.len()..];
        if let Some(sp) = after_method.iter().position(|&b| b == b' ') {
            return sp > 0 && b"HTTP/".starts_with(&after_method[sp + 1..]);
        }
        return true;
    }
    false
}

pub fn is_tls(buf: &[u8]) -> bool {
    // TLS Record Layer ClientHello
    if buf.len() >= 6
        && buf[0] == 0x16
        && buf[1] == 0x03
        && buf[2] <= 0x04
        && buf[5] == 0x01
    {
        let record_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
        if (1..=MAX_TLS_RECORD_LEN).contains(&record_len) {
            if record_len >= 6 {
                return buf.len() >= 11 && buf[9] == 0x03 && buf[10] <= 0x04;
            }
            // Fragmented ClientHello across multiple TLS records
            let next = 5 + record_len;
            return buf.len() >= next + 3
                && buf[next] == 0x16
                && buf[next + 1] == 0x03
                && buf[next + 2] <= 0x04;
        }
    }

    // SSLv2-compatible ClientHello
    if buf.len() >= 11 && (buf[0] & 0x80) != 0 {
        let msg_len = (((buf[0] & 0x7f) as usize) << 8) | (buf[1] as usize);
        if msg_len >= 9
            && buf[2] == 0x01
            && ((buf[3] == 0x03 && buf[4] <= 0x04) || (buf[3] == 0x00 && buf[4] == 0x02))
        {
            return true;
        }
    }

    false
}

fn could_be_partial_tls(buf: &[u8]) -> bool {
    if buf.is_empty() {
        return true;
    }
    if buf[0] == 0x16 {
        if buf.len() == 1 {
            return true;
        }
        if buf[1] != 0x03 {
            return false;
        }
        if buf.len() == 2 {
            return true;
        }
        if buf[2] > 0x04 {
            return false;
        }
        if buf.len() < 6 {
            return true;
        }
        let record_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
        if !(1..=MAX_TLS_RECORD_LEN).contains(&record_len) || buf[5] != 0x01 {
            return false;
        }
        if record_len >= 6 {
            return buf.len() < 11;
        }
        return buf.len() < 5 + record_len + 3;
    }

    if (buf[0] & 0x80) != 0 && buf.len() < 11 {
        if buf.len() >= 2 {
            let msg_len = (((buf[0] & 0x7f) as usize) << 8) | (buf[1] as usize);
            if msg_len < 9 {
                return false;
            }
        }
        if buf.len() >= 3 && buf[2] != 0x01 {
            return false;
        }
        if buf.len() >= 5
            && !((buf[3] == 0x03 && buf[4] <= 0x04) || (buf[3] == 0x00 && buf[4] == 0x02))
        {
            return false;
        }
        return true;
    }

    false
}

/// Detects Fully Encrypted Traffic (FET, e.g. Shadowsocks / VMess) using the
/// USENIX Security '23 GFW exemption heuristics (Ex1-Ex5), with a 16-byte minimum.
pub fn is_fet(buf: &[u8]) -> bool {
    if buf.len() < MIN_FET_BYTES {
        return false;
    }

    // Ex1: Popcount per byte outside (3.4, 4.6) is exempted
    let total_ones: usize = buf.iter().map(|b| b.count_ones() as usize).sum();
    if total_ones * 10 <= buf.len() * 34 || total_ones * 10 >= buf.len() * 46 {
        return false;
    }

    // Ex2: First >= 6 bytes are printable ASCII
    if buf[..6].iter().copied().all(is_printable_ascii) {
        return false;
    }

    // Ex3: > 50% printable ASCII across packet
    let printable_count = buf.iter().copied().filter(|&b| is_printable_ascii(b)).count();
    if printable_count * 2 > buf.len() {
        return false;
    }

    // Ex4: Any contiguous printable ASCII run > 20 bytes
    let mut run = 0usize;
    for &b in buf {
        if is_printable_ascii(b) {
            run += 1;
            if run > 20 {
                return false;
            }
        } else {
            run = 0;
        }
    }

    // Ex5: Recognized structured/plaintext protocols (TLS, HTTP, SOCKS)
    if is_tls(buf) || is_http(buf) || is_socks(buf) {
        return false;
    }

    true
}

fn could_be_partial_ex5(buf: &[u8]) -> bool {
    could_be_partial_socks(buf) || could_be_partial_tls(buf) || could_be_partial_http(buf)
}

fn could_be_partial_fet(buf: &[u8]) -> bool {
    if is_tls(buf) || is_http(buf) || is_socks(buf) {
        return false;
    }
    if could_be_partial_ex5(buf) {
        if buf.len() >= MIN_FET_BYTES && buf[..6].iter().copied().all(is_printable_ascii) {
            return false;
        }
        return true;
    }
    if buf.len() >= MIN_FET_BYTES {
        return false;
    }
    if buf.len() >= 6 && buf[..6].iter().copied().all(is_printable_ascii) {
        return false;
    }
    true
}

fn matches_protocol(proto: BlockedProtocol, buf: &[u8]) -> bool {
    match proto {
        BlockedProtocol::Socks => is_socks(buf),
        BlockedProtocol::Fet => is_fet(buf),
        BlockedProtocol::Http => is_http(buf),
        BlockedProtocol::Tls => is_tls(buf),
    }
}

pub fn classify_final(buf: &[u8], blocked: &[BlockedProtocol]) -> Option<BlockedProtocol> {
    blocked
        .iter()
        .copied()
        .find(|&proto| matches_protocol(proto, buf))
}

pub fn classify_partial(buf: &[u8], blocked: &[BlockedProtocol]) -> SniffDecision {
    // 1. Check structured protocols before FET so orthogonal rules remain independent.
    for &proto in blocked {
        if proto != BlockedProtocol::Fet && matches_protocol(proto, buf) {
            return SniffDecision::Block(proto);
        }
    }

    // 2. Only classify FET once the buffer cannot still complete into an Ex5 protocol.
    if blocked.contains(&BlockedProtocol::Fet) && !could_be_partial_ex5(buf) && is_fet(buf) {
        return SniffDecision::Block(BlockedProtocol::Fet);
    }

    for &proto in blocked {
        let need_more = match proto {
            BlockedProtocol::Socks => could_be_partial_socks(buf),
            BlockedProtocol::Fet => could_be_partial_fet(buf),
            BlockedProtocol::Http => could_be_partial_http(buf),
            BlockedProtocol::Tls => could_be_partial_tls(buf),
        };
        if need_more {
            return SniffDecision::NeedMore(proto);
        }
    }
    SniffDecision::Allow
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_tls_client_hello() -> Vec<u8> {
        let mut p = vec![
            0x16, 0x03, 0x01, 0x00, 0x30, // TLS 1.0 record, len=48
            0x01, 0x00, 0x00, 0x2c, // Handshake ClientHello, len=44
            0x03, 0x03, // Client version TLS 1.2
        ];
        p.extend_from_slice(&[0xaa; 42]);
        p
    }

    fn sample_fet_payload(len: usize) -> Vec<u8> {
        // Deterministic uniformly distributed bytes with popcount ~ 4.0 and < 40% printable ASCII.
        (0..len)
            .map(|i| {
                let raw = ((i * 73 + 19) & 0xff) as u8;
                // Keep popcount balanced around 4 bits (alternating complement pairs)
                if i % 2 == 0 {
                    raw & 0x1f | 0x80
                } else {
                    (!raw) & 0x1f | 0x80
                }
            })
            .collect()
    }

    #[test]
    fn detects_socks5_socks4_and_socks4a_strictly() {
        assert!(is_socks(&[0x05, 0x01, 0x00]));
        assert!(is_socks(&[0x05, 0x02, 0x00, 0x02]));
        // Duplicate method or wrong length must not match
        assert!(!is_socks(&[0x05, 0x02, 0x00, 0x00]));
        assert!(!is_socks(&[0x05, 0x02, 0x00]));
        assert_eq!(
            classify_partial(&[0x05, 0x02, 0x00], &[BlockedProtocol::Socks]),
            SniffDecision::NeedMore(BlockedProtocol::Socks)
        );

        // SOCKS4 CONNECT 1.2.3.4:443 userid="u"
        let socks4 = [0x04, 0x01, 0x01, 0xbb, 1, 2, 3, 4, b'u', 0x00];
        assert!(is_socks(&socks4));

        // SOCKS4a CONNECT example.com:443
        let mut socks4a = vec![0x04, 0x01, 0x01, 0xbb, 0, 0, 0, 1, 0x00];
        socks4a.extend_from_slice(b"example.com\0");
        assert!(is_socks(&socks4a));
    }

    #[test]
    fn detects_http1_connect_fakehttp_and_h2_preface() {
        assert!(is_http(b"GET /index.html HTTP/1.1\r\nHost: a.com\r\n\r\n"));
        assert!(is_http(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n"));
        assert!(is_http(b"GET / HTTP/1.5\r\n\r\n"));
        assert!(is_http(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"));
        assert!(!is_http(b"SSH-2.0-OpenSSH_8.9\r\n"));

        assert_eq!(
            classify_partial(b"GET /index", &[BlockedProtocol::Http]),
            SniffDecision::NeedMore(BlockedProtocol::Http)
        );
        assert_eq!(
            classify_partial(b"PRI * HTTP/", &[BlockedProtocol::Http]),
            SniffDecision::NeedMore(BlockedProtocol::Http)
        );

        // Long (> 512 bytes) HTTP request target split across chunks still returns NeedMore -> Block
        let mut long_req = b"GET /".to_vec();
        long_req.extend(std::iter::repeat_n(b'a', 650));
        assert_eq!(
            classify_partial(&long_req, &[BlockedProtocol::Http]),
            SniffDecision::NeedMore(BlockedProtocol::Http)
        );
        long_req.extend_from_slice(b" HTTP/1.1\r\nHost: example.com\r\n\r\n");
        assert_eq!(
            classify_partial(&long_req, &[BlockedProtocol::Http]),
            SniffDecision::Block(BlockedProtocol::Http)
        );

        // Non-HTTP command with second token not starting with "HTTP/" allows immediately
        assert_eq!(
            classify_partial(b"GET key value", &[BlockedProtocol::Http]),
            SniffDecision::Allow
        );
    }

    #[test]
    fn detects_tls_client_hello_fragmented_tls_and_sslv2() {
        let hello = sample_tls_client_hello();
        assert!(is_tls(&hello));

        // Fragmented TLS record (3-byte first record followed by second 0x16 0x03 0x03 record)
        let frag = [
            0x16, 0x03, 0x01, 0x00, 0x03, 0x01, 0x00, 0x00, 0x16, 0x03, 0x03, 0x00, 0x10,
        ];
        assert!(is_tls(&frag));

        // SSLv2 ClientHello advertising TLS 1.2
        let sslv2 = [0x80, 0x20, 0x01, 0x03, 0x03, 0, 1, 0, 0, 0, 0];
        assert!(is_tls(&sslv2));

        assert_eq!(
            classify_partial(&hello[..4], &[BlockedProtocol::Tls]),
            SniffDecision::NeedMore(BlockedProtocol::Tls)
        );
    }

    #[test]
    fn fet_respects_ex1_to_ex5_and_is_orthogonal_to_other_protocols() {
        let fet = sample_fet_payload(48);
        assert!(is_fet(&fet));
        assert_eq!(
            classify_final(&fet, &[BlockedProtocol::Fet]),
            Some(BlockedProtocol::Fet)
        );

        // Ex1: skewed popcount (all 0x00 or all 0xff) is exempted
        assert!(!is_fet(&[0x00; 32]));
        assert!(!is_fet(&[0xff; 32]));

        // Ex2: >= 6 printable ASCII prefix (SSH banner) is exempted
        assert!(!is_fet(b"SSH-2.0-OpenSSH_8.9\r\n\x00\x01\x02"));

        // Ex3: > 50% printable ASCII even without 6-byte printable prefix
        let mut mostly_ascii = vec![0x01, 0x02, 0x03];
        mostly_ascii.extend_from_slice(b"abc");
        mostly_ascii.extend_from_slice(&[0x04, 0x05]);
        mostly_ascii.extend_from_slice(b"hello world! 123456");
        assert!(!is_fet(&mostly_ascii));

        // Ex4: contiguous printable run > 20 bytes
        let mut long_run = vec![0x80, 0x81, 0x82, 0x83, 0x84];
        long_run.extend_from_slice(b"abcdefghijklmnopqrstu"); // 21 bytes
        long_run.extend_from_slice(&[0x85; 40]);
        assert!(!is_fet(&long_run));

        // Ex5 orthogonality: checking only `fet` must NOT block TLS, HTTP, or SOCKS
        let tls = sample_tls_client_hello();
        assert!(!is_fet(&tls));
        assert_eq!(classify_final(&tls, &[BlockedProtocol::Fet]), None);
        assert_eq!(
            classify_partial(&tls, &[BlockedProtocol::Fet]),
            SniffDecision::Allow
        );

        assert!(!is_fet(b"GET / HTTP/1.1\r\nHost: example.com\r\n\r\n"));
        assert_eq!(
            classify_partial(&[0x05, 0x01, 0x00], &[BlockedProtocol::Fet]),
            SniffDecision::Allow
        );
    }

    #[test]
    fn small_non_fet_probes_need_more_when_fet_enabled_then_allow_on_final() {
        let short_bin = [0x80, 0x91, 0xa2, 0xb3];
        assert_eq!(
            classify_partial(&short_bin, &[BlockedProtocol::Fet]),
            SniffDecision::NeedMore(BlockedProtocol::Fet)
        );
        assert_eq!(classify_final(&short_bin, &[BlockedProtocol::Fet]), None);

        // Fragmented >= 16 byte SOCKS4a prefix must return NeedMore (not Block(Fet)) when only FET is blocked
        let mut socks4a = vec![0x04, 0x01, 0x01, 0xbb, 0, 0, 0, 1, 0x00];
        socks4a.extend_from_slice(b"example.com\0");
        let partial_socks4a = &socks4a[..18];
        assert_eq!(
            classify_partial(partial_socks4a, &[BlockedProtocol::Fet]),
            SniffDecision::NeedMore(BlockedProtocol::Fet)
        );
        assert_eq!(
            classify_partial(&socks4a, &[BlockedProtocol::Fet]),
            SniffDecision::Allow
        );

        // SSH banner immediately allowed even with all 4 protocols blocked
        assert_eq!(
            classify_partial(b"SSH-2.0-OpenSSH_9.0\r\n", &BlockedProtocol::ALL),
            SniffDecision::Allow
        );
    }
}
