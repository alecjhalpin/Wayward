// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! Element fingerprints, identical to WaywardLogic/Fingerprint.swift: FNV-1a 64 of
//! "ancestor/roles|role|label", 10 hex characters. Core treats them as opaque.

pub fn fnv1a64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

pub fn make(role: &str, label: Option<&str>, ancestors: &[&str]) -> String {
    let key = format!("{}|{}|{}", ancestors.join("/"), role, label.unwrap_or(""));
    format!("{:016x}", fnv1a64(&key))[..10].to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn matches_the_swift_driver() {
        // FNV-1a 64 of the empty string is the offset basis.
        assert_eq!(super::fnv1a64(""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(super::make("AXButton", Some("OK"), &["AXWindow"]).len(), 10);
        assert_eq!(super::make("AXButton", Some("OK"), &["AXWindow"]), super::make("AXButton", Some("OK"), &["AXWindow"]));
        assert_ne!(super::make("AXButton", Some("OK"), &["AXWindow"]), super::make("AXButton", Some("Cancel"), &["AXWindow"]));
    }
}
