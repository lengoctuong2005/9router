use std::collections::HashMap;
use std::env;
use std::fmt::Write as _;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::json::{self, JsonValue};

pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

pub fn percent_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                let _ = write!(out, "%{:02X}", b);
            }
        }
    }
    out
}

const POOL_MAX_IDLE_PER_HOST: usize = 8;
const POOL_IDLE_TTL: Duration = Duration::from_secs(30);

fn http_pool() -> &'static Mutex<HashMap<(IpAddr, u16), Vec<(TcpStream, Instant)>>> {
    static POOL: OnceLock<Mutex<HashMap<(IpAddr, u16), Vec<(TcpStream, Instant)>>>> =
        OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

fn take_pooled_stream(key: (IpAddr, u16)) -> Option<TcpStream> {
    let mut guard = http_pool().lock().unwrap_or_else(|e| e.into_inner());
    let list = guard.get_mut(&key)?;
    let now = Instant::now();
    while let Some((stream, ts)) = list.pop() {
        if now.duration_since(ts) <= POOL_IDLE_TTL {
            return Some(stream);
        }
    }
    None
}

fn return_pooled_stream(key: (IpAddr, u16), stream: TcpStream) {
    let mut guard = http_pool().lock().unwrap_or_else(|e| e.into_inner());
    let list = guard.entry(key).or_default();
    let now = Instant::now();
    list.retain(|(_, ts)| now.duration_since(*ts) <= POOL_IDLE_TTL);
    if list.len() < POOL_MAX_IDLE_PER_HOST {
        list.push((stream, now));
    }
}

fn validate_and_build_request(
    method: &str,
    host: &str,
    port: u16,
    path_and_query: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&str>,
    keep_alive: bool,
) -> Result<(IpAddr, String), String> {
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(format!("unsupported method: {}", method));
    }
    if path_and_query.is_empty()
        || !path_and_query.starts_with('/')
        || path_and_query.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("invalid request path".to_string());
    }
    if port == 0 {
        return Err("invalid port".to_string());
    }
    let (ip, host_header) = match host {
        "127.0.0.1" => (IpAddr::V4(Ipv4Addr::LOCALHOST), format!("127.0.0.1:{}", port)),
        "localhost" => (IpAddr::V4(Ipv4Addr::LOCALHOST), format!("localhost:{}", port)),
        "::1" | "[::1]" => (IpAddr::V6(Ipv6Addr::LOCALHOST), format!("[::1]:{}", port)),
        _ => return Err("non-loopback host rejected".to_string()),
    };

    for &(k, v) in extra_headers {
        if k.is_empty()
            || k.contains(':')
            || k.bytes().any(|b| b < 0x20 || b == 0x7f)
            || v.bytes().any(|b| b < 0x20 || b == 0x7f)
        {
            return Err("invalid header".to_string());
        }
    }

    let body_len = body.map_or(0, |b| b.len());
    let mut req = String::with_capacity(256 + body_len);
    req.push_str(method);
    req.push(' ');
    req.push_str(path_and_query);
    req.push_str(" HTTP/1.1\r\n");
    let _ = write!(req, "Host: {}\r\n", host_header);
    req.push_str(if keep_alive {
        "Connection: keep-alive\r\n"
    } else {
        "Connection: close\r\n"
    });

    let mut has_content_length = false;
    for &(k, v) in extra_headers {
        if k.eq_ignore_ascii_case("host") || k.eq_ignore_ascii_case("connection") {
            continue;
        }
        if k.eq_ignore_ascii_case("content-length") {
            has_content_length = true;
        }
        let _ = write!(req, "{}: {}\r\n", k, v);
    }
    if body.is_some() && !has_content_length {
        let _ = write!(req, "Content-Length: {}\r\n", body_len);
    }
    req.push_str("\r\n");
    if let Some(b) = body {
        req.push_str(b);
    }
    Ok((ip, req))
}

pub fn request_loopback(
    method: &str,
    host: &str,
    port: u16,
    path_and_query: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&str>,
    timeout_ms: u64,
    max_bytes: usize,
) -> Result<HttpResponse, String> {
    let (ip, req) = validate_and_build_request(
        method,
        host,
        port,
        path_and_query,
        extra_headers,
        body,
        false,
    )?;

    let timeout = Duration::from_millis(timeout_ms.max(20));
    let deadline = Instant::now() + timeout;
    let addr = SocketAddr::new(ip, port);

    let mut stream =
        TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("connect failed: {}", e))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_write_timeout(Some(timeout));

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write failed: {}", e))?;

    let mut resp_bytes = Vec::with_capacity(16384);
    let mut buf = [0u8; 65536];
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err("request timed out".to_string());
        }
        let remaining = deadline.saturating_duration_since(now);
        let _ = stream.set_read_timeout(Some(remaining));
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if resp_bytes.len().saturating_add(n) > max_bytes {
                    return Err("response too large".to_string());
                }
                resp_bytes.extend_from_slice(&buf[..n]);
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("read failed: {}", e)),
        }
    }

    parse_http_response_parts(&resp_bytes)
}

enum PooledIoErr {
    StaleBeforeHeaders(String),
    Other(String),
}

fn read_once_with_deadline(
    stream: &mut TcpStream,
    buf: &mut [u8],
    deadline: Instant,
) -> Result<usize, PooledIoErr> {
    loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(PooledIoErr::Other("request timed out".to_string()));
        }
        let remaining = deadline.saturating_duration_since(now);
        let _ = stream.set_read_timeout(Some(remaining));
        match stream.read(buf) {
            Ok(n) => return Ok(n),
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(PooledIoErr::Other(format!("read failed: {}", e))),
        }
    }
}

fn send_and_read_pooled(
    stream: &mut TcpStream,
    req_bytes: &[u8],
    deadline: Instant,
    max_bytes: usize,
) -> Result<(HttpResponse, bool), PooledIoErr> {
    let now = Instant::now();
    if now >= deadline {
        return Err(PooledIoErr::Other("request timed out".to_string()));
    }
    let _ = stream.set_nodelay(true);
    let _ = stream.set_write_timeout(Some(deadline.saturating_duration_since(now)));
    if let Err(e) = stream.write_all(req_bytes) {
        return Err(PooledIoErr::StaleBeforeHeaders(format!("write failed: {}", e)));
    }

    let mut resp_bytes = Vec::with_capacity(16384);
    let mut buf = [0u8; 65536];
    let (header_end, sep_len) = loop {
        let now = Instant::now();
        if now >= deadline {
            return Err(PooledIoErr::Other("request timed out".to_string()));
        }
        let _ = stream.set_read_timeout(Some(deadline.saturating_duration_since(now)));
        match stream.read(&mut buf) {
            Ok(0) => {
                if resp_bytes.is_empty() {
                    return Err(PooledIoErr::StaleBeforeHeaders(
                        "connection closed before headers".to_string(),
                    ));
                }
                return Err(PooledIoErr::Other("malformed HTTP response".to_string()));
            }
            Ok(n) => {
                if resp_bytes.len().saturating_add(n) > max_bytes {
                    return Err(PooledIoErr::Other("response too large".to_string()));
                }
                resp_bytes.extend_from_slice(&buf[..n]);
                if let Some(found) = find_header_end(&resp_bytes) {
                    break found;
                }
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => {
                if resp_bytes.is_empty()
                    && matches!(
                        e.kind(),
                        ErrorKind::ConnectionReset
                            | ErrorKind::BrokenPipe
                            | ErrorKind::UnexpectedEof
                    )
                {
                    return Err(PooledIoErr::StaleBeforeHeaders(format!(
                        "read failed: {}",
                        e
                    )));
                }
                return Err(PooledIoErr::Other(format!("read failed: {}", e)));
            }
        }
    };

    let (status_code, is_chunked, content_length, conn_close, headers) =
        parse_headers_only(&resp_bytes[..header_end]).map_err(PooledIoErr::Other)?;
    let body_start = header_end + sep_len;

    let (decoded_body, reusable) = if is_chunked {
        let end_rel = loop {
            match chunked_body_end(&resp_bytes[body_start..]) {
                Ok(Some(end)) => break end,
                Ok(None) => {
                    let n = read_once_with_deadline(stream, &mut buf, deadline)?;
                    if n == 0 {
                        return Err(PooledIoErr::Other("truncated chunked body".to_string()));
                    }
                    if resp_bytes.len().saturating_add(n) > max_bytes {
                        return Err(PooledIoErr::Other("response too large".to_string()));
                    }
                    resp_bytes.extend_from_slice(&buf[..n]);
                }
                Err(()) => return Err(PooledIoErr::Other("invalid chunked body".to_string())),
            }
        };
        let decoded = decode_chunked(&resp_bytes[body_start..body_start + end_rel])
            .ok_or_else(|| PooledIoErr::Other("invalid chunked body".to_string()))?;
        (decoded, !conn_close)
    } else if let Some(len) = content_length {
        if body_start.saturating_add(len) > max_bytes {
            return Err(PooledIoErr::Other("response too large".to_string()));
        }
        while resp_bytes.len() < body_start + len {
            let n = read_once_with_deadline(stream, &mut buf, deadline)?;
            if n == 0 {
                return Err(PooledIoErr::Other("truncated HTTP body".to_string()));
            }
            if resp_bytes.len().saturating_add(n) > max_bytes {
                return Err(PooledIoErr::Other("response too large".to_string()));
            }
            resp_bytes.extend_from_slice(&buf[..n]);
        }
        (resp_bytes[body_start..body_start + len].to_vec(), !conn_close)
    } else {
        loop {
            let n = read_once_with_deadline(stream, &mut buf, deadline)?;
            if n == 0 {
                break;
            }
            if resp_bytes.len().saturating_add(n) > max_bytes {
                return Err(PooledIoErr::Other("response too large".to_string()));
            }
            resp_bytes.extend_from_slice(&buf[..n]);
        }
        (resp_bytes[body_start..].to_vec(), false)
    };

    let body_str = String::from_utf8(decoded_body)
        .map_err(|_| PooledIoErr::Other("non-utf8 response body".to_string()))?;
    Ok((
        HttpResponse {
            status: status_code,
            headers,
            body: body_str,
        },
        reusable,
    ))
}

pub fn request_loopback_pooled(
    method: &str,
    host: &str,
    port: u16,
    path_and_query: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&str>,
    timeout_ms: u64,
    max_bytes: usize,
) -> Result<HttpResponse, String> {
    let (ip, req) = validate_and_build_request(
        method,
        host,
        port,
        path_and_query,
        extra_headers,
        body,
        true,
    )?;

    let timeout = Duration::from_millis(timeout_ms.max(20));
    let deadline = Instant::now() + timeout;
    let key = (ip, port);

    if let Some(mut pooled) = take_pooled_stream(key) {
        match send_and_read_pooled(&mut pooled, req.as_bytes(), deadline, max_bytes) {
            Ok((resp, reusable)) => {
                if reusable {
                    return_pooled_stream(key, pooled);
                }
                return Ok(resp);
            }
            Err(PooledIoErr::Other(e)) => return Err(e),
            Err(PooledIoErr::StaleBeforeHeaders(_)) => {}
        }
    }

    let now = Instant::now();
    if now >= deadline {
        return Err("request timed out".to_string());
    }
    let addr = SocketAddr::new(ip, port);
    let mut stream = TcpStream::connect_timeout(&addr, deadline.saturating_duration_since(now))
        .map_err(|e| format!("connect failed: {}", e))?;

    match send_and_read_pooled(&mut stream, req.as_bytes(), deadline, max_bytes) {
        Ok((resp, reusable)) => {
            if reusable {
                return_pooled_stream(key, stream);
            }
            Ok(resp)
        }
        Err(PooledIoErr::StaleBeforeHeaders(e) | PooledIoErr::Other(e)) => Err(e),
    }
}

fn request_api_inner(
    method: &str,
    path_with_query: &str,
    body: Option<&JsonValue>,
    port: &str,
    timeout_ms: u64,
    pooled: bool,
) -> Result<(u16, String), String> {
    if !matches!(method, "GET" | "POST") {
        return Err(format!("unsupported method: {}", method));
    }
    if path_with_query.bytes().any(|b| b < 0x20) {
        return Err("invalid request path".to_string());
    }
    let port_num: u16 = port.parse().map_err(|_| "invalid port".to_string())?;
    let origin = format!("http://127.0.0.1:{}", port);
    let mut headers: Vec<(&str, &str)> = vec![("Origin", &origin)];

    let api_key = env::var("NINEROUTER_API_KEY").ok();
    let auth_header = match api_key {
        Some(ref k) if !k.trim().is_empty() => {
            let trimmed = k.trim();
            if trimmed.bytes().any(|b| b < 0x20) {
                return Err("invalid NINEROUTER_API_KEY".to_string());
            }
            Some(format!("Bearer {}", trimmed))
        }
        _ => None,
    };
    if let Some(ref auth) = auth_header {
        headers.push(("Authorization", auth));
    }

    let admin_token = env::var("NINEROUTER_ADMIN_TOKEN").ok();
    let admin_trimmed = match admin_token {
        Some(ref t) if !t.trim().is_empty() => {
            let trimmed = t.trim();
            if trimmed.bytes().any(|b| b < 0x20) {
                return Err("invalid NINEROUTER_ADMIN_TOKEN".to_string());
            }
            Some(trimmed.to_string())
        }
        _ => None,
    };
    if let Some(ref adm) = admin_trimmed {
        headers.push(("X-Admin-Token", adm));
    }

    let cookie_env = env::var("NINEROUTER_DASHBOARD_COOKIE")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            env::var("NINEROUTER_AUTH_TOKEN")
                .ok()
                .filter(|v| !v.trim().is_empty())
        });
    let cookie_header = match cookie_env {
        Some(ref raw) => {
            let trimmed = raw.trim();
            if trimmed.bytes().any(|b| b < 0x20) {
                return Err("invalid NINEROUTER_DASHBOARD_COOKIE".to_string());
            }
            if trimmed.contains('=') {
                Some(trimmed.to_string())
            } else {
                Some(format!("auth_token={}", trimmed))
            }
        }
        None => None,
    };
    if let Some(ref cookie) = cookie_header {
        headers.push(("Cookie", cookie));
    }

    let serialized_body = body.map(|b| b.serialize());
    if serialized_body.is_some() {
        headers.push(("Content-Type", "application/json"));
    }

    let resp = if pooled {
        request_loopback_pooled(
            method,
            "127.0.0.1",
            port_num,
            path_with_query,
            &headers,
            serialized_body.as_deref(),
            timeout_ms,
            2 * 1024 * 1024,
        )?
    } else {
        request_loopback(
            method,
            "127.0.0.1",
            port_num,
            path_with_query,
            &headers,
            serialized_body.as_deref(),
            timeout_ms,
            2 * 1024 * 1024,
        )?
    };
    Ok((resp.status, resp.body))
}

pub fn request_api(
    method: &str,
    path_with_query: &str,
    body: Option<&JsonValue>,
    port: &str,
    timeout_ms: u64,
) -> Result<(u16, String), String> {
    request_api_inner(method, path_with_query, body, port, timeout_ms, false)
}

pub fn request_api_pooled(
    method: &str,
    path_with_query: &str,
    body: Option<&JsonValue>,
    port: &str,
    timeout_ms: u64,
) -> Result<(u16, String), String> {
    request_api_inner(method, path_with_query, body, port, timeout_ms, true)
}

pub fn post_api(payload: &JsonValue, port: &str, deadline: Instant) -> Option<JsonValue> {
    let now = Instant::now();
    if deadline <= now {
        return None;
    }
    let remaining = deadline - now;
    if remaining <= Duration::from_millis(20) {
        return None;
    }
    let timeout_ms = remaining.min(Duration::from_millis(350)).as_millis() as u64;
    let (status, body) =
        request_api("POST", "/api/native-agents", Some(payload), port, timeout_ms).ok()?;
    if !(200..300).contains(&status) {
        return None;
    }
    if body.trim().is_empty() {
        return Some(JsonValue::Object(Vec::new()));
    }
    json::parse(&body).ok()
}

fn parse_headers_only(
    header_bytes: &[u8],
) -> Result<(u16, bool, Option<usize>, bool, Vec<(String, String)>), String> {
    let header_str =
        std::str::from_utf8(header_bytes).map_err(|_| "non-utf8 HTTP headers".to_string())?;
    let mut lines = header_str.split('\n').map(|l| l.trim_end_matches('\r'));
    let status_line = lines.next().ok_or_else(|| "missing status line".to_string())?;
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "invalid HTTP status".to_string())?;

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    let mut conn_close = false;
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            let name_lower = name.trim().to_ascii_lowercase();
            let val_trimmed = val.trim().to_string();
            if name_lower == "transfer-encoding"
                && val_trimmed.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            } else if name_lower == "content-length" {
                content_length = val_trimmed.parse().ok();
            } else if name_lower == "connection"
                && val_trimmed
                    .split(',')
                    .any(|t| t.trim().eq_ignore_ascii_case("close"))
            {
                conn_close = true;
            }
            headers.push((name_lower, val_trimmed));
        }
    }
    Ok((status_code, is_chunked, content_length, conn_close, headers))
}

fn parse_http_response_parts(resp_bytes: &[u8]) -> Result<HttpResponse, String> {
    let (header_end, sep_len) =
        find_header_end(resp_bytes).ok_or_else(|| "malformed HTTP response".to_string())?;
    let (status_code, is_chunked, content_length, _, headers) =
        parse_headers_only(&resp_bytes[..header_end])?;

    let raw_body = &resp_bytes[header_end + sep_len..];
    let decoded_body = if is_chunked {
        decode_chunked(raw_body).ok_or_else(|| "invalid chunked body".to_string())?
    } else if let Some(len) = content_length {
        if raw_body.len() < len {
            return Err("truncated HTTP body".to_string());
        }
        raw_body[..len].to_vec()
    } else {
        raw_body.to_vec()
    };

    let body_str =
        String::from_utf8(decoded_body).map_err(|_| "non-utf8 response body".to_string())?;
    Ok(HttpResponse {
        status: status_code,
        headers,
        body: body_str,
    })
}

pub fn parse_http_raw_response(resp_bytes: &[u8]) -> Result<(u16, String), String> {
    let resp = parse_http_response_parts(resp_bytes)?;
    Ok((resp.status, resp.body))
}

pub fn parse_http_json_response(resp_bytes: &[u8]) -> Option<JsonValue> {
    let (status_code, body_str) = parse_http_raw_response(resp_bytes).ok()?;
    if !(200..300).contains(&status_code) {
        return None;
    }
    if body_str.trim().is_empty() {
        return Some(JsonValue::Object(Vec::new()));
    }
    json::parse(&body_str).ok()
}

fn find_header_end(bytes: &[u8]) -> Option<(usize, usize)> {
    if let Some(pos) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
        return Some((pos, 4));
    }
    if let Some(pos) = bytes.windows(2).position(|w| w == b"\n\n") {
        return Some((pos, 2));
    }
    None
}

fn chunked_body_end(data: &[u8]) -> Result<Option<usize>, ()> {
    let mut pos = 0;
    loop {
        let Some(rel) = data[pos..].windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let line_end = pos + rel;
        let size_line = std::str::from_utf8(&data[pos..line_end]).map_err(|_| ())?;
        let hex_part = size_line.split(';').next().ok_or(())?.trim();
        if hex_part.is_empty() {
            return Err(());
        }
        let size = usize::from_str_radix(hex_part, 16).map_err(|_| ())?;
        pos = line_end + 2;
        if size == 0 {
            if data[pos..].starts_with(b"\r\n") {
                return Ok(Some(pos + 2));
            }
            if let Some(t_rel) = data[pos..].windows(4).position(|w| w == b"\r\n\r\n") {
                return Ok(Some(pos + t_rel + 4));
            }
            return Ok(None);
        }
        let Some(after_data) = pos.checked_add(size).and_then(|v| v.checked_add(2)) else {
            return Err(());
        };
        if data.len() < after_data {
            return Ok(None);
        }
        if &data[pos + size..pos + size + 2] != b"\r\n" {
            return Err(());
        }
        pos = after_data;
    }
}

fn decode_chunked(mut data: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    loop {
        let line_end = data.windows(2).position(|w| w == b"\r\n")?;
        let size_line = std::str::from_utf8(&data[..line_end]).ok()?;
        let hex_part = size_line.split(';').next()?.trim();
        let size = usize::from_str_radix(hex_part, 16).ok()?;
        data = &data[line_end + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size {
            return None;
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        } else {
            return None;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;

    fn read_http_request(stream: &mut TcpStream) -> Option<String> {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        loop {
            match stream.read(&mut tmp) {
                Ok(0) => return None,
                Ok(n) => {
                    buf.extend_from_slice(&tmp[..n]);
                    if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        return Some(String::from_utf8_lossy(&buf).into_owned());
                    }
                }
                Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return None,
            }
        }
    }

    #[test]
    fn test_pooled_keep_alive_reuse() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_srv = Arc::clone(&accepts);

        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            accepts_srv.fetch_add(1, Ordering::SeqCst);

            let req1 = read_http_request(&mut stream).unwrap();
            assert!(req1.contains("GET /one"));
            let b1 = r#"{"n":1}"#;
            let r1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\n\r\n{}",
                b1.len(),
                b1
            );
            stream.write_all(r1.as_bytes()).unwrap();

            let req2 = read_http_request(&mut stream).unwrap();
            assert!(req2.contains("GET /two"));
            let b2 = r#"{"n":2}"#;
            let c2 = format!("{:x}\r\n{}\r\n0\r\nX-Trail: ok\r\n\r\n", b2.len(), b2);
            let r2 = format!(
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\n{}",
                c2
            );
            stream.write_all(r2.as_bytes()).unwrap();
        });

        let res1 = request_loopback_pooled("GET", "127.0.0.1", port, "/one", &[], None, 2000, 65536).unwrap();
        assert_eq!(res1.status, 200);
        assert_eq!(res1.body, r#"{"n":1}"#);

        let res2 = request_loopback_pooled("GET", "127.0.0.1", port, "/two", &[], None, 2000, 65536).unwrap();
        assert_eq!(res2.status, 200);
        assert_eq!(res2.body, r#"{"n":2}"#);

        handle.join().unwrap();
        assert_eq!(accepts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn test_pooled_stale_socket_reconnect() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_srv = Arc::clone(&accepts);

        let handle = thread::spawn(move || {
            let (mut s1, _) = listener.accept().unwrap();
            accepts_srv.fetch_add(1, Ordering::SeqCst);
            let _ = read_http_request(&mut s1).unwrap();
            let b1 = r#"{"ok":1}"#;
            let r1 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                b1.len(),
                b1
            );
            s1.write_all(r1.as_bytes()).unwrap();
            drop(s1);

            let (mut s2, _) = listener.accept().unwrap();
            accepts_srv.fetch_add(1, Ordering::SeqCst);
            let _ = read_http_request(&mut s2).unwrap();
            let b2 = r#"{"ok":2}"#;
            let r2 = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                b2.len(),
                b2
            );
            s2.write_all(r2.as_bytes()).unwrap();
        });

        let res1 = request_loopback_pooled("GET", "127.0.0.1", port, "/a", &[], None, 2000, 65536).unwrap();
        assert_eq!(res1.body, r#"{"ok":1}"#);

        thread::sleep(Duration::from_millis(30));

        let res2 = request_loopback_pooled("GET", "127.0.0.1", port, "/b", &[], None, 2000, 65536).unwrap();
        assert_eq!(res2.body, r#"{"ok":2}"#);

        handle.join().unwrap();
        assert_eq!(accepts.load(Ordering::SeqCst), 2);
    }
}
