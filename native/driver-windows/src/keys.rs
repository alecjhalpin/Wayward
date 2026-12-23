//! Key combos ("cmd+shift+s", "return", "option+left") parsed and translated to Windows.
//!
//! The pilot is prompted with macOS conventions (one prompt for every platform keeps the
//! Compact tier's wording byte-identical), so `cmd` means the primary modifier: Ctrl on
//! Windows. A few combos have no Ctrl equivalent and are translated whole (cmd+q → alt+f4).
//! Pure, so it is tested on any OS.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Char(char),
    Return,
    Tab,
    Space,
    Escape,
    Backspace,
    Delete,
    Up,
    Down,
    Left,
    Right,
    Home,
    End,
    PageUp,
    PageDown,
    Insert,
    CapsLock,
    Menu,
    PrintScreen,
    F(u8),
    /// The Windows key on its own (Start).
    WinAlone,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Mods {
    pub ctrl: bool,
    pub shift: bool,
    pub alt: bool,
    pub win: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Combo {
    pub mods: Mods,
    pub key: Key,
}

fn key_named(name: &str) -> Option<Key> {
    Some(match name {
        "return" | "enter" | "↩" | "⏎" => Key::Return,
        "tab" | "⇥" => Key::Tab,
        "space" | "spacebar" | " " => Key::Space,
        "escape" | "esc" | "⎋" => Key::Escape,
        // On a Mac keyboard "delete" is backspace; the forward delete key is "forwarddelete".
        "delete" | "backspace" | "⌫" => Key::Backspace,
        "forwarddelete" | "forward_delete" | "del" | "⌦" => Key::Delete,
        "up" | "uparrow" | "arrowup" | "↑" => Key::Up,
        "down" | "downarrow" | "arrowdown" | "↓" => Key::Down,
        "left" | "leftarrow" | "arrowleft" | "←" => Key::Left,
        "right" | "rightarrow" | "arrowright" | "→" => Key::Right,
        "home" => Key::Home,
        "end" => Key::End,
        "pageup" | "page_up" | "pgup" => Key::PageUp,
        "pagedown" | "page_down" | "pgdn" => Key::PageDown,
        "insert" | "ins" => Key::Insert,
        "capslock" => Key::CapsLock,
        "menu" | "apps" | "contextmenu" => Key::Menu,
        "printscreen" | "prtsc" | "snapshot" => Key::PrintScreen,
        "plus" => Key::Char('+'),
        "minus" => Key::Char('-'),
        "comma" => Key::Char(','),
        "period" => Key::Char('.'),
        "slash" => Key::Char('/'),
        _ => {
            if let Some(n) = name.strip_prefix('f').and_then(|n| n.parse::<u8>().ok()) {
                if (1..=24).contains(&n) {
                    return Some(Key::F(n));
                }
            }
            let mut chars = name.chars();
            let c = chars.next()?;
            if chars.next().is_none() {
                return Some(Key::Char(c.to_ascii_lowercase()));
            }
            return None;
        }
    })
}

/// Parses a combo and translates macOS conventions to Windows.
pub fn parse(combo: &str) -> Result<Combo, String> {
    let raw = combo.trim();
    if raw.is_empty() {
        return Err("empty key combo".into());
    }
    // "cmd++" means cmd and the plus key.
    let mut tokens: Vec<String> = Vec::new();
    let mut rest = raw;
    while !rest.is_empty() {
        match rest.find('+') {
            Some(0) => {
                tokens.push("+".into());
                rest = &rest[1..];
                rest = rest.strip_prefix('+').unwrap_or(rest);
            }
            Some(i) => {
                tokens.push(rest[..i].to_string());
                rest = &rest[i + 1..];
            }
            None => {
                tokens.push(rest.to_string());
                rest = "";
            }
        }
    }
    let mut cmd = false;
    let mut mods = Mods::default();
    let mut key: Option<Key> = None;
    for t in tokens {
        let t = t.trim().to_lowercase();
        match t.as_str() {
            "cmd" | "command" | "⌘" | "meta" => cmd = true,
            "ctrl" | "control" | "⌃" => mods.ctrl = true,
            "alt" | "option" | "opt" | "⌥" => mods.alt = true,
            "shift" | "⇧" => mods.shift = true,
            "win" | "windows" | "super" | "start" => mods.win = true,
            "fn" => {}
            other => {
                if key.is_some() {
                    return Err(format!("“{combo}” names more than one key"));
                }
                key = Some(key_named(other).ok_or_else(|| format!("unknown key “{other}” in “{combo}”"))?);
            }
        }
    }
    let Some(key) = key else {
        if mods.win && !mods.ctrl && !mods.alt && !mods.shift && !cmd {
            return Ok(Combo { mods: Mods::default(), key: Key::WinAlone });
        }
        return Err(format!("“{combo}” has no key"));
    };
    Ok(translate(cmd, mods, key))
}

fn translate(cmd: bool, mut mods: Mods, key: Key) -> Combo {
    let plain = |m: Mods, k: Key| Combo { mods: m, key: k };
    if cmd {
        let shift = mods.shift;
        match key {
            Key::Char('q') => return plain(Mods { alt: true, ..Default::default() }, Key::F(4)),
            Key::Tab => return plain(Mods { alt: true, shift, ..Default::default() }, Key::Tab),
            Key::Space => return plain(Mods { win: true, ..Default::default() }, Key::Char('s')),
            Key::Left => return plain(Mods { shift, ..Default::default() }, Key::Home),
            Key::Right => return plain(Mods { shift, ..Default::default() }, Key::End),
            Key::Up => return plain(Mods { ctrl: true, shift, ..Default::default() }, Key::Home),
            Key::Down => return plain(Mods { ctrl: true, shift, ..Default::default() }, Key::End),
            Key::Char('m') if !shift && !mods.alt => return plain(Mods { win: true, ..Default::default() }, Key::Down),
            Key::Char('z') if shift => return plain(Mods { ctrl: true, ..Default::default() }, Key::Char('y')),
            _ => mods.ctrl = true,
        }
    } else if mods.alt && !mods.ctrl && !mods.win {
        // Option moves and deletes by word on a Mac; Ctrl does on Windows.
        if matches!(key, Key::Left | Key::Right | Key::Backspace | Key::Delete) {
            mods.alt = false;
            mods.ctrl = true;
        }
    }
    plain(mods, key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(ctrl: bool, shift: bool, alt: bool, win: bool, key: Key) -> Combo {
        Combo { mods: Mods { ctrl, shift, alt, win }, key }
    }

    #[test]
    fn cmd_becomes_ctrl() {
        assert_eq!(parse("cmd+s").unwrap(), c(true, false, false, false, Key::Char('s')));
        assert_eq!(parse("cmd+shift+N").unwrap(), c(true, true, false, false, Key::Char('n')));
        assert_eq!(parse("ctrl+alt+space").unwrap(), c(true, false, true, false, Key::Space));
    }

    #[test]
    fn mac_only_combos_are_translated() {
        assert_eq!(parse("cmd+q").unwrap(), c(false, false, true, false, Key::F(4)));
        assert_eq!(parse("cmd+tab").unwrap(), c(false, false, true, false, Key::Tab));
        assert_eq!(parse("cmd+shift+left").unwrap(), c(false, true, false, false, Key::Home));
        assert_eq!(parse("cmd+down").unwrap(), c(true, false, false, false, Key::End));
        assert_eq!(parse("option+left").unwrap(), c(true, false, false, false, Key::Left));
        assert_eq!(parse("cmd+shift+z").unwrap(), c(true, false, false, false, Key::Char('y')));
    }

    #[test]
    fn named_keys() {
        assert_eq!(parse("return").unwrap().key, Key::Return);
        assert_eq!(parse("delete").unwrap().key, Key::Backspace);
        assert_eq!(parse("forwarddelete").unwrap().key, Key::Delete);
        assert_eq!(parse("f5").unwrap().key, Key::F(5));
        assert_eq!(parse("cmd++").unwrap(), c(true, false, false, false, Key::Char('+')));
        assert_eq!(parse("win").unwrap().key, Key::WinAlone);
        assert_eq!(parse("win+r").unwrap(), c(false, false, false, true, Key::Char('r')));
    }

    #[test]
    fn errors() {
        assert!(parse("").is_err());
        assert!(parse("cmd+shift").is_err());
        assert!(parse("cmd+a+b").is_err());
        assert!(parse("hyper+x").is_err());
    }
}
