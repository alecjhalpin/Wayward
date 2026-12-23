// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! `wayward-driver.exe --say [-r wpm] [-v voice] [-l language] -- text`: speaks text with
//! the system voice and exits, like macOS `say`, so packages/voice/src/speak.ts keeps one
//! process model (kill to stop). SAPI with SPF_IS_NOT_XML: the text is never read as markup.
//! `-l de` speaks with an installed SAPI voice for that language (the default voice when none is).

use super::util::wide;
use windows::core::{w, PCWSTR};
use windows::Win32::Globalization::LocaleNameToLCID;
use windows::Win32::Media::Speech::{IEnumSpObjectTokens, ISpObjectToken, ISpObjectTokenCategory, ISpVoice, SpObjectTokenCategory, SpVoice, SPCAT_VOICES, SPF_DEFAULT, SPF_IS_NOT_XML};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_APARTMENTTHREADED};

/// A SAPI voice for a BCP 47 language: the exact locale first, else any voice of the
/// same primary language (German (Austria) for "de"). Voices list their LCIDs in hex
/// under Attributes\Language ("407" or "409;9").
unsafe fn voice_for(lang: &str) -> Option<ISpObjectToken> {
    let name = wide(lang);
    let want = LocaleNameToLCID(PCWSTR(name.as_ptr()), 0);
    if want == 0 {
        return None;
    }
    let category: ISpObjectTokenCategory = CoCreateInstance(&SpObjectTokenCategory, None, CLSCTX_ALL).ok()?;
    category.SetId(SPCAT_VOICES, false).ok()?;
    let tokens: IEnumSpObjectTokens = category.EnumTokens(PCWSTR::null(), PCWSTR::null()).ok()?;
    let mut best: Option<(u8, ISpObjectToken)> = None;
    loop {
        let mut slot: [Option<ISpObjectToken>; 1] = [None];
        let mut fetched = 0u32;
        if tokens.Next(1, slot.as_mut_ptr(), Some(&mut fetched)).is_err() || fetched == 0 {
            break;
        }
        let Some(token) = slot[0].take() else { break };
        let Ok(attributes) = token.OpenKey(w!("Attributes")) else { continue };
        let Ok(value) = attributes.GetStringValue(w!("Language")) else { continue };
        let text = value.to_string().unwrap_or_default();
        CoTaskMemFree(Some(value.0 as *const _));
        let score = text
            .split(';')
            .filter_map(|part| u32::from_str_radix(part.trim(), 16).ok())
            .map(|lcid| if lcid == want { 0 } else if lcid & 0x3ff == want & 0x3ff { 1 } else { 2 })
            .min()
            .unwrap_or(2);
        if score < 2 && best.as_ref().map_or(true, |(s, _)| score < *s) {
            best = Some((score, token));
        }
    }
    best.map(|(_, token)| token)
}

pub fn run(args: &[String]) -> i32 {
    let mut rate: Option<f64> = None;
    let mut language: Option<String> = None;
    let mut text: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-r" => {
                rate = args.get(i + 1).and_then(|r| r.parse().ok());
                i += 2;
            }
            "-v" => i += 2, // voice names are macOS names; Windows uses its default voice
            "-l" => {
                language = args.get(i + 1).cloned();
                i += 2;
            }
            "--" => {
                text = Some(args[i + 1..].join(" "));
                break;
            }
            _ => i += 1,
        }
    }
    let Some(text) = text.filter(|t| !t.trim().is_empty()) else { return 0 };
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let voice: ISpVoice = match CoCreateInstance(&SpVoice, None, CLSCTX_ALL) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("no speech voice: {}", e.message());
                return 1;
            }
        };
        if let Some(token) = language.as_deref().and_then(|l| voice_for(l)) {
            let _ = voice.SetVoice(&token);
        }
        if let Some(wpm) = rate.filter(|r| *r > 0.0) {
            // SAPI rates run -10..10, about 10% per step around ~175 words a minute.
            let step = ((wpm / 175.0).ln() / 1.1f64.ln()).round().clamp(-10.0, 10.0) as i32;
            let _ = voice.SetRate(step);
        }
        let w = wide(&text);
        match voice.Speak(PCWSTR(w.as_ptr()), (SPF_DEFAULT.0 | SPF_IS_NOT_XML.0) as u32, None) {
            Ok(()) => 0,
            Err(e) => {
                eprintln!("speech failed: {}", e.message());
                1
            }
        }
    }
}
