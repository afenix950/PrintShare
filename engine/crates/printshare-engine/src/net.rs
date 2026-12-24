//! Network helpers: LAN address checks, interfaces, broadcast addresses.

use std::net::{IpAddr, Ipv4Addr};

/// `::ffff:192.168.1.5` -> `192.168.1.5`
pub fn normalize(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        v4 => v4,
    }
}

/// Addresses that belong to a local network (RFC 1918, loopback, link-local, CGNAT, IPv6 ULA).
pub fn is_private(ip: IpAddr) -> bool {
    match normalize(ip) {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 10
                || a == 127
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 169 && b == 254)
                || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback() || (s[0] & 0xffc0) == 0xfe80 || (s[0] & 0xfe00) == 0xfc00
        }
    }
}

#[derive(Debug, Clone)]
pub struct Iface {
    pub name: String,
    pub ip: Ipv4Addr,
    pub mask: Ipv4Addr,
    pub virtual_adapter: bool,
}

/// IPv4 addresses of active non-loopback interfaces, real adapters first.
pub fn interfaces() -> Vec<Iface> {
    let mut out: Vec<Iface> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| !i.is_loopback())
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) if !v4.ip.is_link_local() => {
                let lname = i.name.to_lowercase();
                let virtual_adapter = ["virtual", "vmware", "vbox", "hyper-v", "vethernet", "wsl", "docker", "tap", "tun"]
                    .iter()
                    .any(|k| lname.contains(k));
                Some(Iface { name: i.name.clone(), ip: v4.ip, mask: v4.netmask, virtual_adapter })
            }
            _ => None,
        })
        .collect();
    out.sort_by_key(|i| i.virtual_adapter);
    out
}

pub fn broadcast_addresses() -> Vec<Ipv4Addr> {
    let mut v = vec![Ipv4Addr::BROADCAST];
    for i in interfaces() {
        let b = Ipv4Addr::from(u32::from(i.ip) | !u32::from(i.mask));
        if !v.contains(&b) {
            v.push(b);
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_ranges() {
        for s in ["192.168.1.5", "10.0.0.1", "172.20.1.1", "127.0.0.1", "::1", "::ffff:192.168.0.7", "fe80::1", "fd00::5"] {
            assert!(is_private(s.parse().unwrap()), "{s}");
        }
        for s in ["8.8.8.8", "172.32.0.1", "::ffff:1.1.1.1", "2001:db8::1"] {
            assert!(!is_private(s.parse().unwrap()), "{s}");
        }
        assert!(broadcast_addresses().contains(&Ipv4Addr::BROADCAST));
    }
}
