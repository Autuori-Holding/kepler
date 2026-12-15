//! External URL validation ported from `desktop/src/server/security.ts`
//! (`validateExternalUrl`, `validateAndResolveExternalUrl`,
//! `isPrivateOrLoopbackIp`, `isCloudMetadataAddress`), including the exact
//! Node error strings. The synchronous check runs on every stored endpoint
//! or webhook URL; the DNS-aware check additionally resolves the host and
//! rejects names that point at private, loopback or metadata addresses
//! (rebinding defense), and is what outbound probes use.

use std::net::IpAddr;

use reqwest::Url;

const CLOUD_METADATA_HOSTS: [&str; 6] = [
    "169.254.169.254",
    "169.254.170.2",
    "metadata.google.internal",
    "metadata.goog",
    "metadata",
    "fd00:ec2::254",
];

fn clean_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_lowercase()
}

pub fn is_cloud_metadata_address(host_or_ip: &str) -> bool {
    let clean = clean_host(host_or_ip);
    if CLOUD_METADATA_HOSTS.contains(&clean.as_str()) {
        return true;
    }
    if clean.starts_with("169.254.") {
        return true;
    }
    if let Some(rest) = clean.strip_prefix("::ffff:") {
        return is_cloud_metadata_address(rest);
    }
    false
}

pub fn is_private_or_loopback_ip(host: &str) -> bool {
    let clean = clean_host(host);
    if clean == "localhost"
        || clean.ends_with(".localhost")
        || clean.ends_with(".local")
        || clean.ends_with(".internal")
    {
        return true;
    }
    if matches!(
        clean.as_str(),
        "::1" | "::" | "0:0:0:0:0:0:0:1" | "0:0:0:0:0:0:0:0"
    ) {
        return true;
    }
    // IPv6 link-local fe80::/10, ULA fc00::/7, multicast ff00::/8 (textual,
    // as in Node).
    if clean.len() >= 5 {
        let bytes = clean.as_bytes();
        if bytes[0] == b'f' && bytes[1] == b'e' {
            // fe8/fe9/fea/feb followed by a hex digit and ':'
            if matches!(bytes[2], b'8'..=b'b') && bytes[3].is_ascii_hexdigit() && bytes[4] == b':' {
                return true;
            }
        }
        if bytes[0] == b'f'
            && matches!(bytes[1], b'c' | b'd')
            && bytes[2].is_ascii_hexdigit()
            && bytes[3].is_ascii_hexdigit()
            && bytes[4] == b':'
        {
            return true;
        }
    }
    if clean.starts_with("ff") {
        return true;
    }
    // IPv4-mapped IPv6, dotted and hex forms.
    if let Some(rest) = clean.strip_prefix("::ffff:") {
        if rest.contains('.') {
            return is_private_or_loopback_ip(rest);
        }
        let mapped: Option<IpAddr> = {
            let parts: Vec<&str> = rest.split(':').collect();
            if parts.len() == 2 {
                match (
                    u16::from_str_radix(parts[0], 16),
                    u16::from_str_radix(parts[1], 16),
                ) {
                    (Ok(hi), Ok(lo)) => Some(IpAddr::V4(std::net::Ipv4Addr::new(
                        (hi >> 8) as u8,
                        (hi & 0xff) as u8,
                        (lo >> 8) as u8,
                        (lo & 0xff) as u8,
                    ))),
                    _ => None,
                }
            } else {
                None
            }
        };
        return match mapped {
            Some(ip) => is_private_or_loopback_ip(&ip.to_string()),
            // Node returned true for an unrecognised mapped form.
            None => true,
        };
    }
    // Dotted IPv4 textual form.
    let octets: Vec<&str> = clean.split('.').collect();
    if octets.len() == 4
        && octets
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    {
        let parsed: Vec<i64> = octets
            .iter()
            .map(|part| part.parse().unwrap_or(999))
            .collect();
        if parsed.iter().any(|octet| *octet > 255) {
            return true;
        }
        let (a, b) = (parsed[0], parsed[1]);
        if a == 0 || a == 10 || a == 127 {
            return true;
        }
        if a == 169 && b == 254 {
            return true;
        }
        if a == 172 && (16..=31).contains(&b) {
            return true;
        }
        if a == 192 && b == 168 {
            return true;
        }
        if a == 100 && (64..=127).contains(&b) {
            return true;
        }
        if a >= 224 {
            return true;
        }
        return false;
    }
    // Numeric fallback for canonical forms the textual checks miss.
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return ip_is_private_or_loopback(ip);
    }
    false
}

fn ip_is_private_or_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 0
                || a == 10
                || a == 127
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (64..=127).contains(&b))
                || a >= 224
        }
        IpAddr::V6(v6) => {
            if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                return true;
            }
            let segments = v6.segments();
            // fe80::/10 link-local, fc00::/7 unique-local.
            (segments[0] & 0xffc0) == 0xfe80 || (segments[0] & 0xfe00) == 0xfc00
        }
    }
}

/// Synchronous check (Node `validateExternalUrl`): shape, scheme,
/// credentials, cloud metadata, and the HTTPS/private policy.
pub fn validate_external_url(raw_url: &str, allow_private: bool) -> Result<Url, String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "Invalid URL format".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("Only http:// and https:// endpoints are permitted".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Credentials embedded in URLs are not permitted".to_string());
    }
    let host = clean_host(parsed.host_str().unwrap_or_default());
    if is_cloud_metadata_address(&host) {
        return Err("Access to cloud metadata or link-local endpoints is blocked".to_string());
    }
    if !allow_private {
        if parsed.scheme() != "https" {
            return Err(
                "HTTPS is required for external endpoints (set AUTCIR_ALLOW_PRIVATE_URLS=true \
                 for local self-hosted development)"
                    .to_string(),
            );
        }
        if is_private_or_loopback_ip(&host) {
            return Err(
                "Private or loopback network endpoints are blocked by SSRF policy".to_string(),
            );
        }
    }
    Ok(parsed)
}

/// DNS-aware check (Node `validateAndResolveExternalUrl`): resolves A/AAAA
/// records and rejects any pointing at a blocked address.
pub async fn validate_and_resolve_external_url(
    raw_url: &str,
    allow_private: bool,
) -> Result<(Url, Vec<String>), String> {
    let checked = validate_external_url(raw_url, allow_private)?;
    let host = clean_host(checked.host_str().unwrap_or_default());
    if host.parse::<IpAddr>().is_ok() {
        return Ok((checked, vec![host]));
    }
    let port = checked
        .port()
        .unwrap_or(if checked.scheme() == "https" { 443 } else { 80 });
    let records = match tokio::net::lookup_host((host.as_str(), port)).await {
        Ok(records) => records,
        Err(error) => {
            return Err(format!("DNS resolution failed for {host}: {error}"));
        }
    };
    let records: Vec<std::net::SocketAddr> = records.collect();
    if records.is_empty() {
        return Err(format!("DNS lookup returned no addresses for {host}"));
    }
    let mut resolved_ips: Vec<String> = Vec::new();
    for record in records {
        let address = record.ip().to_string();
        if is_cloud_metadata_address(&address) {
            return Err(format!(
                "DNS resolution for {host} points to a blocked metadata address"
            ));
        }
        if !allow_private && is_private_or_loopback_ip(&address) {
            return Err(format!(
                "DNS resolution for {host} points to a private/loopback address ({address})"
            ));
        }
        resolved_ips.push(address);
    }
    Ok((checked, resolved_ips))
}

/// The env-driven private-URL switch both Node validators read.
pub fn allow_private_from_env() -> bool {
    std::env::var("AUTCIR_ALLOW_PRIVATE_URLS").is_ok_and(|value| value == "true")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_validation_table_matches_node() {
        // Valid public https endpoints pass without the private switch.
        assert!(validate_external_url("https://example.com/mcp", false).is_ok());
        assert!(validate_external_url("https://mcp.example.com:8443/path?q=1", false).is_ok());
        // Plain http needs the switch.
        assert_eq!(
            validate_external_url("http://example.com/mcp", false).unwrap_err(),
            "HTTPS is required for external endpoints (set AUTCIR_ALLOW_PRIVATE_URLS=true \
             for local self-hosted development)"
        );
        assert!(validate_external_url("http://example.com/mcp", true).is_ok());
        // Bad shape and scheme.
        assert_eq!(
            validate_external_url("not a url", false).unwrap_err(),
            "Invalid URL format"
        );
        assert_eq!(
            validate_external_url("ftp://example.com/mcp", true).unwrap_err(),
            "Only http:// and https:// endpoints are permitted"
        );
        // Embedded credentials are refused even for https.
        assert_eq!(
            validate_external_url("https://user:pass@example.com/mcp", true).unwrap_err(),
            "Credentials embedded in URLs are not permitted"
        );
        // Cloud metadata is blocked even with the private switch on.
        assert_eq!(
            validate_external_url("https://169.254.169.254/latest/meta-data", true).unwrap_err(),
            "Access to cloud metadata or link-local endpoints is blocked"
        );
        assert_eq!(
            validate_external_url("http://metadata.google.internal/", true).unwrap_err(),
            "Access to cloud metadata or link-local endpoints is blocked"
        );
        // Private/loopback https is blocked without the switch, allowed with.
        for url in [
            "https://127.0.0.1/mcp",
            "https://192.168.1.10/mcp",
            "https://10.0.0.5/mcp",
            "https://localhost/mcp",
            "https://[::1]/mcp",
        ] {
            assert_eq!(
                validate_external_url(url, false).unwrap_err(),
                "Private or loopback network endpoints are blocked by SSRF policy",
                "{url}"
            );
            assert!(validate_external_url(url, true).is_ok(), "{url}");
        }
    }

    #[test]
    fn private_ip_table_matches_node() {
        for host in [
            "127.0.0.1",
            "127.5.0.9",
            "10.255.255.1",
            "172.16.0.1",
            "172.31.255.1",
            "192.168.0.1",
            "169.254.1.1",
            "100.64.0.1",
            "100.127.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "localhost",
            "api.localhost",
            "printer.local",
            "db.internal",
            "::1",
            "::",
            "fe80::1",
            "fe9a::1",
            "fc00::1",
            "fd12::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:7f00:1",
            "::ffff:ac10:1",
        ] {
            assert!(is_private_or_loopback_ip(host), "{host}");
        }
        for host in [
            "8.8.8.8",
            "172.15.0.1",
            "172.32.0.1",
            "100.128.0.1",
            "192.169.0.1",
            "example.com",
            "2606:4700:4700::1111",
        ] {
            assert!(!is_private_or_loopback_ip(host), "{host}");
        }
    }

    #[test]
    fn cloud_metadata_table_matches_node() {
        for host in [
            "169.254.169.254",
            "169.254.170.2",
            "169.254.1.1",
            "metadata.google.internal",
            "metadata.goog",
            "metadata",
            "fd00:ec2::254",
            "::ffff:169.254.169.254",
            "[169.254.169.254]",
        ] {
            assert!(is_cloud_metadata_address(host), "{host}");
        }
        assert!(!is_cloud_metadata_address("8.8.8.8"));
        assert!(!is_cloud_metadata_address("example.com"));
    }
}
