//! HTTP 动作目标校验。默认拒绝内网与重定向，避免把流程配置变成 SSRF 通道。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpTargetPolicy {
    pub allow_private_network: bool,
    pub allowed_hosts: Vec<String>,
    pub max_response_bytes: usize,
}

impl Default for HttpTargetPolicy {
    fn default() -> Self {
        Self {
            allow_private_network: false,
            allowed_hosts: vec![],
            max_response_bytes: 1024 * 1024,
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum HttpTargetError {
    #[error("仅允许 http/https URL")]
    UnsupportedScheme,
    #[error("URL 缺少主机")]
    MissingHost,
    #[error("主机不在允许列表: {0}")]
    HostNotAllowed(String),
    #[error("禁止访问内网/本机地址: {0}")]
    PrivateAddress(IpAddr),
    #[error("URL 不得包含用户信息")]
    UserInfoNotAllowed,
}

pub fn validate_url(raw: &str, policy: &HttpTargetPolicy) -> Result<(), HttpTargetError> {
    let url = reqwest::Url::parse(raw).map_err(|_| HttpTargetError::MissingHost)?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(HttpTargetError::UnsupportedScheme);
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(HttpTargetError::UserInfoNotAllowed);
    }
    let host = url.host_str().ok_or(HttpTargetError::MissingHost)?;
    let host = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    if !policy.allowed_hosts.is_empty()
        && !policy
            .allowed_hosts
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(host))
    {
        return Err(HttpTargetError::HostNotAllowed(host.into()));
    }
    if !policy.allow_private_network
        && let Some(host) = url.host()
        && let host = host.to_string()
        && let host = host
            .strip_prefix('[')
            .and_then(|h| h.strip_suffix(']'))
            .unwrap_or(&host)
        && let Ok(ip) = host.parse::<IpAddr>()
        && is_private(ip)
    {
        return Err(HttpTargetError::PrivateAddress(ip));
    }
    // 域名解析后的每个 A/AAAA 地址必须在真正连接前再次检查；执行器通过
    // 自定义 resolver/连接校验实现，不能只依赖这里的字面量检查。
    Ok(())
}

pub fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => is_private_v4(ip),
        IpAddr::V6(ip) => is_private_v6(ip),
    }
}

fn is_private_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // Explicit stable classification covers loopback, RFC1918, link-local,
    // documentation, benchmarking, multicast and reserved ranges.
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_documentation()
        || o[0] == 0
        || o[0] >= 224
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 0b0100_0000)
        || (o[0] == 192 && o[1] == 88 && o[2] == 99)
}

fn is_private_v6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_unique_local()
        || ip.is_unicast_link_local()
        || ip.is_multicast()
    {
        return true;
    }
    let segments = ip.segments();
    // IPv6 documentation, benchmarking, discard-only and 6to4/Teredo
    // transition ranges are not treated as ordinary public targets.
    if (segments[0] == 0x2001 && matches!(segments[1], 0x0db8 | 0x0000 | 0x0002))
        || (segments[0] == 0x0100 && segments[1] == 0)
    {
        return true;
    }
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_private_v4(v4);
    }
    // 6to4 2002::/16: bits 16..48 carry the embedded IPv4 address.
    if segments[0] == 0x2002 {
        let embedded = Ipv4Addr::new(
            (segments[1] >> 8) as u8,
            segments[1] as u8,
            (segments[2] >> 8) as u8,
            segments[2] as u8,
        );
        if is_private_v4(embedded) {
            return true;
        }
    }
    // Teredo 2001:0000::/32: server IPv4 at bits 32..64 and obfuscated
    // client IPv4 in the final 32 bits (client bits are complemented).
    if segments[0] == 0x2001 && segments[1] == 0 {
        let server = Ipv4Addr::new(
            (segments[2] >> 8) as u8,
            segments[2] as u8,
            (segments[3] >> 8) as u8,
            segments[3] as u8,
        );
        let client_bits = !(((segments[6] as u32) << 16) | segments[7] as u32);
        let client = Ipv4Addr::from(client_bits);
        if is_private_v4(server) || is_private_v4(client) {
            return true;
        }
    }
    // NAT64 well-known prefix 64:ff9b::/96 stores IPv4 in the low 32 bits.
    if segments[0] == 0x0064
        && segments[1] == 0xff9b
        && segments[2..6].iter().all(|segment| *segment == 0)
    {
        let embedded = Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            segments[6] as u8,
            (segments[7] >> 8) as u8,
            segments[7] as u8,
        );
        if is_private_v4(embedded) {
            return true;
        }
    }
    false
}

/// Any non-public answer invalidates the whole name. Filtering and connecting
/// to the remaining answers would still permit a malicious DNS server to
/// return a mixed public/private record and rely on address fallback.
pub fn all_addresses_public<I>(addresses: I) -> Result<(), IpAddr>
where
    I: IntoIterator<Item = IpAddr>,
{
    for ip in addresses {
        if is_private(ip) {
            return Err(ip);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_local_and_non_http_targets() {
        let policy = HttpTargetPolicy::default();
        for url in [
            "http://127.0.0.1/admin",
            "http://10.0.0.1/admin",
            "http://169.254.169.254/latest/meta-data",
            "http://[::1]/admin",
            "http://[fd00::1]/admin",
            "http://0.0.0.0/admin",
            "http://100.64.0.1/admin",
        ] {
            assert!(
                matches!(
                    validate_url(url, &policy),
                    Err(HttpTargetError::PrivateAddress(_))
                ),
                "{url}"
            );
        }
        assert!(matches!(
            validate_url("file:///etc/passwd", &policy),
            Err(HttpTargetError::UnsupportedScheme)
        ));
        assert!(matches!(
            validate_url("http://user:pass@example.com/hook", &policy),
            Err(HttpTargetError::UserInfoNotAllowed)
        ));
        assert!(matches!(
            validate_url("http://user@example.com/hook", &policy),
            Err(HttpTargetError::UserInfoNotAllowed)
        ));
        assert!(validate_url("https://example.com/hook", &policy).is_ok());
        let allowed = HttpTargetPolicy {
            allowed_hosts: vec!["example.com".into()],
            ..Default::default()
        };
        assert!(validate_url("https://example.com/hook", &allowed).is_ok());
        assert!(matches!(
            validate_url("https://evil.example/hook", &allowed),
            Err(HttpTargetError::HostNotAllowed(_))
        ));
    }

    #[test]
    fn mixed_dns_answers_are_rejected_as_a_whole() {
        let public = IpAddr::V4(Ipv4Addr::new(93, 184, 21, 2));
        let private = IpAddr::V4(Ipv4Addr::LOCALHOST);
        assert!(all_addresses_public([public]).is_ok());
        assert_eq!(all_addresses_public([public, private]), Err(private));
    }

    #[tokio::test]
    async fn localhost_dns_answer_is_rejected_before_tcp_connect() {
        use reqwest::dns::Resolve;
        let resolver = crate::action_worker::PublicDnsResolver;
        let name = "localhost".parse().unwrap();
        let resolved = resolver.resolve(name).await;
        assert!(resolved.is_err(), "localhost 的每个回环答案都必须被拒绝");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let client = crate::action_worker::build_http_client(&HttpTargetPolicy::default()).unwrap();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            client
                .get(format!("http://localhost:{port}/metadata"))
                .send(),
        )
        .await;
        assert!(
            result.is_err() || result.unwrap().is_err(),
            "localhost HTTP 请求必须失败"
        );
    }

    #[tokio::test]
    async fn explicit_private_policy_allows_local_http_without_following_redirect() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut paths = Vec::new();
            for _ in 0..2 {
                let Ok(Ok((mut stream, _))) =
                    tokio::time::timeout(std::time::Duration::from_secs(2), listener.accept())
                        .await
                else {
                    break;
                };
                let mut buf = [0_u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]);
                let path = request
                    .lines()
                    .next()
                    .unwrap_or("")
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("")
                    .to_string();
                let response = if path == "/redirect" {
                    "HTTP/1.1 302 Found\r\nlocation: /final\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                } else {
                    "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"
                };
                stream.write_all(response.as_bytes()).await.unwrap();
                stream.shutdown().await.unwrap();
                paths.push(path);
            }
            paths
        });
        let policy = HttpTargetPolicy {
            allow_private_network: true,
            ..Default::default()
        };
        let client = crate::action_worker::build_http_client(&policy).unwrap();
        let ok = client
            .get(format!("http://{addr}/ok"))
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), 200);
        let redirect = client
            .get(format!("http://{addr}/redirect"))
            .send()
            .await
            .unwrap();
        assert_eq!(redirect.status(), 302, "必须由执行器逐跳校验，不能自动跟随");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let paths = server.await.unwrap();
        assert_eq!(paths, vec!["/ok", "/redirect"], "不得请求重定向目标 /final");
    }

    #[test]
    fn embedded_and_special_ipv6_ranges_are_not_trusted() {
        for ip in [
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "2002:7f00:0001::1",
            "64:ff9b::7f00:1",
            "2001:0000:7f00:0001:0:0:0:1",
            "ff02::1",
        ] {
            let ip: IpAddr = ip.parse().unwrap();
            assert!(is_private(ip), "必须拒绝 {ip}");
        }
        let public: IpAddr = "2606:4700:4700::1111".parse().unwrap();
        assert!(!is_private(public));
    }
}
