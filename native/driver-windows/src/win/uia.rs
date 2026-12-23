// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! UI Automation: snapshots in Wayward's AX vocabulary, element registry and actions.
#![allow(non_upper_case_globals)]
//!
//! The pilot and core speak macOS AX roles (AXButton, AXTextField, …), so UIA control
//! types are mapped onto them here and the rest of Wayward runs unchanged
//! (docs/research/windows-port.md §1.4). Fingerprints use the same hash as the macOS driver.

use super::apps;
use super::input;
use super::util::*;
use super::{bad, err, failed, DResult, P};
use crate::fp;
use crate::keys::{Combo, Key, Mods};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use windows::core::{AgileReference, Interface, BSTR};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::{VariantClear, VariantToBooleanWithDefault, VariantToInt32, VariantToInt32ArrayAlloc, VariantToStringAlloc, VARIANT, VT_I4};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GetWindowLongW, GA_ROOT, GWL_STYLE};

const SKIPPED: &[&str] = &["AXScrollBar", "AXValueIndicator", "AXSplitter"];
const ROW_CONTAINERS: &[&str] = &["AXTable", "AXOutline", "AXList"];
const MAX_ROWS: usize = 25;
const INTERACTIVE: &[&str] = &[
    "AXButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton", "AXMenuButton",
    "AXSlider", "AXIncrementor", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXDisclosureTriangle", "AXDateField",
    "AXSecureTextField",
];
const STRUCTURAL: &[&str] = &["AXWindow", "AXSheet", "AXWebArea", "AXTable", "AXOutline", "AXList", "AXMenu", "AXMenuBar", "AXTabGroup", "AXDialog"];
const NO_ACTIONS: &[&str] = &["AXStaticText", "AXImage", "AXHeading"];

#[derive(Clone)]
struct Info {
    role: &'static str,
    subrole: Option<&'static str>,
    label: Option<String>,
    value: Option<String>,
    ident: Option<String>,
    enabled: bool,
    focused: bool,
    offscreen: bool,
    secure: bool,
    frame: RECT,
    checked: Option<i64>,
    selected: Option<bool>,
    actions: Vec<&'static str>,
    pid: u32,
    hwnd: isize,
    class: String,
    url: Option<String>,
    dialog: bool,
    has_invoke: bool,
    has_toggle: bool,
    has_value: bool,
    value_readonly: bool,
    has_expand: bool,
    expanded: bool,
    has_select: bool,
    has_range: bool,
    has_text: bool,
}

#[derive(Clone)]
struct Entry {
    el: IUIAutomationElement,
    fp: String,
    ancestors: Vec<&'static str>,
    top: isize,
}

#[derive(Default)]
struct Registry {
    by_key: HashMap<Vec<i32>, u32>,
    entries: HashMap<u32, Entry>,
    next: u32,
}

impl Registry {
    fn id_for(&mut self, key: Vec<i32>, entry: Entry) -> u32 {
        if self.entries.len() > 60_000 {
            // Bound memory over a long session; old ids then read as stale.
            self.by_key.clear();
            self.entries.clear();
        }
        let id = match self.by_key.get(&key) {
            Some(&id) => id,
            None => {
                self.next += 1;
                self.by_key.insert(key, self.next);
                self.next
            }
        };
        self.entries.insert(id, entry);
        id
    }
}

struct Walk {
    nodes: Vec<Map<String, Value>>,
    emitted: HashSet<u32>,
    max_nodes: usize,
    max_depth: usize,
    max_visited: usize,
    visited: usize,
    deadline: Instant,
    viewport: Option<RECT>,
    truncated: bool,
    top: isize,
    buttons: Vec<(u32, String, isize)>,
    focused: Option<u32>,
    skip_menubar: bool,
}

impl Walk {
    fn add_more(&mut self, n: usize, to: Option<usize>) {
        if n == 0 {
            return;
        }
        if let Some(i) = to {
            let cur = self.nodes[i].get("more").and_then(Value::as_u64).unwrap_or(0);
            self.nodes[i].insert("more".into(), json!(cur + n as u64));
        }
    }
}

pub struct Uia {
    a: IUIAutomation,
    cr: IUIAutomationCacheRequest,
    cond: IUIAutomationCondition,
    reg: Registry,
    snapshot_id: u64,
}

fn props() -> Vec<UIA_PROPERTY_ID> {
    vec![
        UIA_ControlTypePropertyId,
        UIA_NamePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_IsEnabledPropertyId,
        UIA_HasKeyboardFocusPropertyId,
        UIA_IsOffscreenPropertyId,
        UIA_IsPasswordPropertyId,
        UIA_ClassNamePropertyId,
        UIA_NativeWindowHandlePropertyId,
        UIA_ProcessIdPropertyId,
        UIA_RuntimeIdPropertyId,
        UIA_IsDialogPropertyId,
        UIA_IsInvokePatternAvailablePropertyId,
        UIA_IsTogglePatternAvailablePropertyId,
        UIA_IsValuePatternAvailablePropertyId,
        UIA_IsExpandCollapsePatternAvailablePropertyId,
        UIA_IsSelectionItemPatternAvailablePropertyId,
        UIA_IsRangeValuePatternAvailablePropertyId,
        UIA_IsTextPatternAvailablePropertyId,
        UIA_ValueValuePropertyId,
        UIA_ValueIsReadOnlyPropertyId,
        UIA_ToggleToggleStatePropertyId,
        UIA_SelectionItemIsSelectedPropertyId,
        UIA_ExpandCollapseExpandCollapseStatePropertyId,
    ]
}

/// Reads a cached property and clears the VARIANT (it may own a BSTR or SAFEARRAY).
fn cached<T>(el: &IUIAutomationElement, id: UIA_PROPERTY_ID, read: impl FnOnce(&VARIANT) -> Option<T>) -> Option<T> {
    unsafe {
        let mut v = el.GetCachedPropertyValue(id).ok()?;
        let out = read(&v);
        let _ = VariantClear(&mut v);
        out
    }
}
fn vbool(el: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> bool {
    cached(el, id, |v| Some(unsafe { VariantToBooleanWithDefault(v, false) }.as_bool())).unwrap_or(false)
}
fn vi32(el: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<i32> {
    cached(el, id, |v| unsafe { VariantToInt32(v) }.ok())
}
fn vstr(el: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<String> {
    cached(el, id, |v| unsafe {
        if v.Anonymous.Anonymous.vt.0 == 0 || v.Anonymous.Anonymous.vt.0 == 13 {
            // VT_EMPTY, or VT_UNKNOWN: UIA's "not supported" sentinel.
            return None;
        }
        let p = VariantToStringAlloc(v).ok()?;
        let s = p.to_string().ok();
        CoTaskMemFree(Some(p.0 as *const _));
        s
    })
}

fn int_variant(n: i32) -> VARIANT {
    let mut v = VARIANT::default();
    unsafe {
        (*v.Anonymous.Anonymous).vt = VT_I4;
        (*v.Anonymous.Anonymous).Anonymous.lVal = n;
    }
    v
}

fn clean(s: Option<String>, max: usize) -> Option<String> {
    let s = s?;
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    if t.chars().count() > max {
        Some(t.chars().take(max).collect::<String>() + "…")
    } else {
        Some(t.to_string())
    }
}

/// RuntimeId (an array of i32): unique while the element lives.
fn runtime_id(el: &IUIAutomationElement) -> Option<Vec<i32>> {
    cached(el, UIA_RuntimeIdPropertyId, |v| unsafe {
        let mut p: *mut i32 = std::ptr::null_mut();
        let mut n = 0u32;
        VariantToInt32ArrayAlloc(v, &mut p, &mut n).ok()?;
        if p.is_null() {
            return None;
        }
        let out = std::slice::from_raw_parts(p, n as usize).to_vec();
        CoTaskMemFree(Some(p as *const _));
        (!out.is_empty()).then_some(out)
    })
}

fn map_role(ct: UIA_CONTROLTYPE_ID, parent: Option<&str>, i: &Info) -> (&'static str, Option<&'static str>) {
    match ct {
        UIA_ButtonControlTypeId => match i.ident.as_deref() {
            Some("Close") => ("AXButton", Some("AXCloseButton")),
            Some("Minimize") => ("AXButton", Some("AXMinimizeButton")),
            _ => ("AXButton", None),
        },
        UIA_CheckBoxControlTypeId => ("AXCheckBox", None),
        UIA_ComboBoxControlTypeId => {
            if i.has_value && !i.value_readonly {
                ("AXComboBox", None)
            } else {
                ("AXPopUpButton", None)
            }
        }
        UIA_EditControlTypeId => {
            if i.secure {
                ("AXTextField", Some("AXSecureTextField"))
            } else if i.hwnd != 0 && unsafe { GetWindowLongW(HWND(i.hwnd as *mut _), GWL_STYLE) } & 0x0004 != 0 {
                // ES_MULTILINE
                ("AXTextArea", None)
            } else if i.label.as_deref().is_some_and(|l| l.to_lowercase().contains("search")) {
                ("AXTextField", Some("AXSearchField"))
            } else {
                ("AXTextField", None)
            }
        }
        UIA_DocumentControlTypeId => {
            let rich = i.class.to_lowercase().contains("richedit");
            if rich || (i.has_value && !i.value_readonly && !i.class.starts_with("Chrome")) {
                ("AXTextArea", None)
            } else {
                ("AXWebArea", None)
            }
        }
        UIA_HyperlinkControlTypeId => ("AXLink", None),
        UIA_ImageControlTypeId => ("AXImage", None),
        UIA_ListItemControlTypeId | UIA_DataItemControlTypeId => ("AXRow", None),
        UIA_ListControlTypeId => ("AXList", None),
        UIA_MenuControlTypeId => ("AXMenu", None),
        UIA_MenuBarControlTypeId => ("AXMenuBar", None),
        UIA_MenuItemControlTypeId => {
            if parent == Some("AXMenuBar") {
                ("AXMenuBarItem", None)
            } else {
                ("AXMenuItem", None)
            }
        }
        UIA_ProgressBarControlTypeId => ("AXProgressIndicator", None),
        UIA_RadioButtonControlTypeId => ("AXRadioButton", None),
        UIA_ScrollBarControlTypeId => ("AXScrollBar", None),
        UIA_SliderControlTypeId => ("AXSlider", None),
        UIA_SpinnerControlTypeId => ("AXIncrementor", None),
        UIA_TabControlTypeId => ("AXTabGroup", None),
        UIA_TabItemControlTypeId => ("AXRadioButton", Some("AXTabButton")),
        UIA_TextControlTypeId => ("AXStaticText", None),
        UIA_ToolBarControlTypeId | UIA_AppBarControlTypeId => ("AXToolbar", None),
        UIA_TreeControlTypeId => ("AXOutline", None),
        UIA_TreeItemControlTypeId => ("AXRow", Some("AXOutlineRow")),
        UIA_ThumbControlTypeId => ("AXValueIndicator", None),
        UIA_DataGridControlTypeId | UIA_TableControlTypeId => ("AXTable", None),
        UIA_SplitButtonControlTypeId => ("AXMenuButton", None),
        UIA_WindowControlTypeId => {
            if i.dialog || i.class == "#32770" {
                ("AXWindow", Some("AXDialog"))
            } else {
                ("AXWindow", None)
            }
        }
        UIA_HeaderItemControlTypeId => ("AXButton", Some("AXSortButton")),
        UIA_SeparatorControlTypeId => ("AXSplitter", None),
        UIA_PaneControlTypeId if i.dialog => ("AXSheet", None),
        _ => ("AXGroup", None),
    }
}

fn read_info(el: &IUIAutomationElement, parent: Option<&str>) -> Option<Info> {
    unsafe {
        let ct = el.CachedControlType().ok()?;
        let frame = el.CachedBoundingRectangle().unwrap_or_default();
        let mut i = Info {
            role: "AXGroup",
            subrole: None,
            label: clean(el.CachedName().ok().map(|b| b.to_string()), 300),
            value: None,
            ident: clean(el.CachedAutomationId().ok().map(|b| b.to_string()), 120),
            enabled: el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true),
            focused: el.CachedHasKeyboardFocus().map(|b| b.as_bool()).unwrap_or(false),
            offscreen: el.CachedIsOffscreen().map(|b| b.as_bool()).unwrap_or(false),
            secure: el.CachedIsPassword().map(|b| b.as_bool()).unwrap_or(false),
            frame,
            checked: None,
            selected: None,
            actions: Vec::new(),
            pid: el.CachedProcessId().unwrap_or(0) as u32,
            hwnd: el.CachedNativeWindowHandle().map(|h| h.0 as isize).unwrap_or(0),
            class: el.CachedClassName().map(|b| b.to_string()).unwrap_or_default(),
            url: None,
            dialog: vbool(el, UIA_IsDialogPropertyId),
            has_invoke: vbool(el, UIA_IsInvokePatternAvailablePropertyId),
            has_toggle: vbool(el, UIA_IsTogglePatternAvailablePropertyId),
            has_value: vbool(el, UIA_IsValuePatternAvailablePropertyId),
            value_readonly: vbool(el, UIA_ValueIsReadOnlyPropertyId),
            has_expand: vbool(el, UIA_IsExpandCollapsePatternAvailablePropertyId),
            expanded: false,
            has_select: vbool(el, UIA_IsSelectionItemPatternAvailablePropertyId),
            has_range: vbool(el, UIA_IsRangeValuePatternAvailablePropertyId),
            has_text: vbool(el, UIA_IsTextPatternAvailablePropertyId),
        };
        if i.has_expand {
            // ExpandCollapseState: 0 collapsed, 1 expanded, 2 partial, 3 leaf.
            i.expanded = matches!(vi32(el, UIA_ExpandCollapseExpandCollapseStatePropertyId), Some(1) | Some(2));
        }
        let (role, subrole) = map_role(ct, parent, &i);
        i.role = role;
        i.subrole = subrole;
        if i.has_value && !i.secure {
            let v = clean(vstr(el, UIA_ValueValuePropertyId), 200);
            if role == "AXLink" {
                i.url = v;
            } else if role != "AXStaticText" && v != i.label {
                i.value = v;
            }
        }
        if i.has_toggle {
            i.checked = vi32(el, UIA_ToggleToggleStatePropertyId).map(|s| s as i64);
        }
        if i.has_select {
            i.selected = Some(vbool(el, UIA_SelectionItemIsSelectedPropertyId));
        }
        if !NO_ACTIONS.contains(&role) {
            if i.has_invoke || i.has_toggle || i.has_select {
                i.actions.push("Press");
            }
            if i.has_expand {
                if !i.actions.contains(&"Press") {
                    i.actions.push("Press");
                }
                i.actions.push("ShowMenu");
            }
            if i.has_range {
                i.actions.push("Increment");
                i.actions.push("Decrement");
            }
        }
        Some(i)
    }
}

fn meaningful(i: &Info) -> bool {
    let r = i.role;
    if INTERACTIVE.contains(&r) || STRUCTURAL.contains(&r) || i.focused {
        return true;
    }
    match r {
        "AXStaticText" | "AXHeading" => return i.label.is_some() || i.value.is_some(),
        "AXRow" => return true,
        "AXImage" => return i.label.is_some(),
        _ => {}
    }
    if matches!(i.subrole, Some("AXTabButton") | Some("AXSearchField")) {
        return true;
    }
    if i.actions.contains(&"Press") {
        return true;
    }
    i.label.is_some()
}

fn intersects(a: &RECT, b: &RECT) -> bool {
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

fn node_json(id: u32, parent: Option<u32>, depth: usize, i: &Info, fp: &str) -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("id".into(), json!(id));
    m.insert("parent".into(), parent.map_or(Value::Null, |p| json!(p)));
    m.insert("depth".into(), json!(depth));
    m.insert("role".into(), json!(i.role));
    if let Some(s) = i.subrole {
        m.insert("subrole".into(), json!(s));
    }
    if let Some(l) = &i.label {
        m.insert("label".into(), json!(l));
    }
    if let Some(v) = &i.value {
        m.insert("value".into(), json!(v));
    }
    if let Some(a) = &i.ident {
        m.insert("ident".into(), json!(a));
    }
    m.insert("enabled".into(), json!(i.enabled));
    m.insert("focused".into(), json!(i.focused));
    if let Some(s) = i.selected {
        m.insert("selected".into(), json!(s));
    }
    if let Some(c) = i.checked {
        m.insert("checked".into(), json!(c));
    }
    m.insert("actions".into(), json!(i.actions));
    m.insert("frame".into(), rect_json(&i.frame));
    m.insert("fp".into(), json!(fp));
    if i.secure {
        m.insert("secure".into(), json!(true));
    }
    if let Some(u) = &i.url {
        m.insert("url".into(), json!(u));
    }
    m
}

fn normalize_menu(s: &str) -> String {
    let s = s.split('\t').next().unwrap_or(s).replace('&', "");
    s.trim().trim_end_matches('…').trim_end_matches("...").trim().to_lowercase()
}

impl Uia {
    pub fn new() -> DResult<Uia> {
        unsafe {
            let a: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER))?;
            if let Ok(a2) = a.cast::<IUIAutomation2>() {
                let _ = a2.SetConnectionTimeout(2000);
                let _ = a2.SetTransactionTimeout(3000);
            }
            let cr = a.CreateCacheRequest()?;
            for p in props() {
                cr.AddProperty(p)?;
            }
            let cond = a.ControlViewCondition()?;
            Ok(Uia { a, cr, cond, reg: Registry::default(), snapshot_id: 0 })
        }
    }

    fn children(&self, el: &IUIAutomationElement) -> Vec<IUIAutomationElement> {
        unsafe {
            let Ok(arr) = el.FindAllBuildCache(TreeScope_Children, &self.cond, &self.cr) else { return Vec::new() };
            let n = arr.Length().unwrap_or(0);
            (0..n).filter_map(|i| arr.GetElement(i).ok()).collect()
        }
    }

    fn register(&mut self, el: &IUIAutomationElement, i: &Info, ancestors: &[&'static str], top: isize) -> (u32, String) {
        let fpv = fp::make(i.role, i.label.as_deref(), ancestors);
        let key = runtime_id(el).unwrap_or_else(|| {
            let h = fp::fnv1a64(&format!("{fpv}|{}|{}|{}|{}", i.pid, i.frame.left, i.frame.top, i.ident.as_deref().unwrap_or("")));
            vec![-7, (h >> 32) as i32, h as i32]
        });
        let id = self.reg.id_for(key, Entry { el: el.clone(), fp: fpv.clone(), ancestors: ancestors.to_vec(), top });
        (id, fpv)
    }

    #[allow(clippy::too_many_arguments)]
    fn visit(&mut self, w: &mut Walk, el: &IUIAutomationElement, raw_depth: usize, ancestors: &mut Vec<&'static str>, parent_idx: Option<usize>, depth: usize, parent_text: Option<&str>) {
        if w.nodes.len() >= w.max_nodes || w.visited >= w.max_visited || Instant::now() > w.deadline {
            w.truncated = true;
            return;
        }
        w.visited += 1;
        let Some(i) = read_info(el, ancestors.last().copied()) else { return };
        if SKIPPED.contains(&i.role) {
            return;
        }
        if w.skip_menubar && raw_depth > 0 && i.role == "AXMenuBar" {
            return;
        }
        if let Some(vp) = &w.viewport {
            let has_frame = i.frame.right > i.frame.left && i.frame.bottom > i.frame.top;
            if (has_frame && !intersects(&i.frame, vp)) || (i.offscreen && raw_depth > 0) {
                w.add_more(1, parent_idx);
                return;
            }
        }
        let mut keep = meaningful(&i);
        if keep && i.role == "AXStaticText" && i.label.as_deref() == parent_text {
            keep = false;
        }
        let mut my_idx = parent_idx;
        let mut my_depth = depth;
        if keep {
            let (id, fpv) = self.register(el, &i, ancestors, w.top);
            if w.emitted.insert(id) {
                let parent_id = parent_idx.and_then(|p| w.nodes[p].get("id").and_then(Value::as_u64)).map(|v| v as u32);
                w.nodes.push(node_json(id, parent_id, depth, &i, &fpv));
                my_idx = Some(w.nodes.len() - 1);
                my_depth = depth + 1;
                if i.focused && w.focused.is_none() {
                    w.focused = Some(id);
                }
                if i.role == "AXButton" {
                    w.buttons.push((id, i.ident.clone().unwrap_or_default(), i.hwnd));
                }
            }
        }
        if raw_depth >= w.max_depth {
            w.truncated = true;
            return;
        }
        let kids = self.children(el);
        let is_rows = ROW_CONTAINERS.contains(&i.role);
        let text = if keep { i.label.clone().or(i.value.clone()) } else { parent_text.map(str::to_string) };
        ancestors.push(i.role);
        let mut rows = 0usize;
        for (n, child) in kids.iter().enumerate() {
            if is_rows && rows >= MAX_ROWS {
                w.add_more(kids.len() - n, my_idx);
                break;
            }
            let before = w.nodes.len();
            self.visit(w, child, raw_depth + 1, ancestors, my_idx, my_depth, text.as_deref());
            if is_rows && w.nodes.len() > before {
                rows += 1;
            }
            if w.truncated && w.nodes.len() >= w.max_nodes {
                break;
            }
        }
        ancestors.pop();
    }

    fn target_window(pid: Option<u32>) -> DResult<HWND> {
        if let Some(pid) = pid {
            return apps::find_window(None, Some(pid)).ok_or_else(|| err("not_found", "that app has no open window"));
        }
        let fg = unsafe { GetForegroundWindow() };
        if fg.0.is_null() {
            return Err(err("not_found", "no window is in front"));
        }
        let root = unsafe { GetAncestor(fg, GA_ROOT) };
        Ok(if root.0.is_null() { fg } else { root })
    }

    fn walk_window(&mut self, h: HWND, max_nodes: usize, viewport_only: bool, max_depth: usize, scope: &str) -> DResult<(Walk, IUIAutomationElement)> {
        let root = unsafe { self.a.ElementFromHandleBuildCache(h, &self.cr)? };
        let frame = window_rect(h);
        let screen = {
            use windows::Win32::UI::WindowsAndMessaging::*;
            unsafe {
                let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
                let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
                RECT { left: x, top: y, right: x + GetSystemMetrics(SM_CXVIRTUALSCREEN), bottom: y + GetSystemMetrics(SM_CYVIRTUALSCREEN) }
            }
        };
        let viewport = viewport_only.then(|| RECT {
            left: frame.left.max(screen.left),
            top: frame.top.max(screen.top),
            right: frame.right.min(screen.right),
            bottom: frame.bottom.min(screen.bottom),
        });
        let mut w = Walk {
            nodes: Vec::new(),
            emitted: HashSet::new(),
            max_nodes,
            max_depth,
            max_visited: (max_nodes * 12).max(2000),
            visited: 0,
            deadline: Instant::now() + Duration::from_secs(4),
            viewport,
            truncated: false,
            top: h.0 as isize,
            buttons: Vec::new(),
            focused: None,
            // A snapshot of the window leaves its menu bar out (as on macOS, where it is not in the window); find searches it.
            skip_menubar: scope == "window",
        };
        let mut ancestors = Vec::new();
        if scope == "menubar" {
            let bar = self.menu_bar(&root)?;
            ancestors.push("AXWindow");
            self.visit(&mut w, &bar, 1, &mut ancestors, None, 0, None);
        } else {
            self.visit(&mut w, &root, 0, &mut ancestors, None, 0, None);
        }
        Ok((w, root))
    }

    /// The ancestors' roles of an element up to its top-level window, and that window.
    fn ancestry(&self, el: &IUIAutomationElement) -> (Vec<&'static str>, isize) {
        let mut chain: Vec<(IUIAutomationElement, Option<Info>)> = Vec::new();
        unsafe {
            let Ok(walker) = self.a.ControlViewWalker() else { return (Vec::new(), 0) };
            let Ok(desktop) = self.a.GetRootElement() else { return (Vec::new(), 0) };
            let mut cur = el.clone();
            for _ in 0..60 {
                let Ok(parent) = walker.GetParentElementBuildCache(&cur, &self.cr) else { break };
                if self.a.CompareElements(&parent, &desktop).map(|b| b.as_bool()).unwrap_or(true) {
                    break;
                }
                chain.push((parent.clone(), None));
                cur = parent;
            }
        }
        chain.reverse();
        let mut roles: Vec<&'static str> = Vec::new();
        let mut top = 0isize;
        for (n, (e, _)) in chain.iter().enumerate() {
            if let Some(i) = read_info(e, roles.last().copied()) {
                if n == 0 {
                    top = i.hwnd;
                }
                roles.push(i.role);
            }
        }
        (roles, top)
    }

    fn ensure_node(&mut self, el: &IUIAutomationElement) -> Option<(u32, Map<String, Value>)> {
        let (ancestors, top) = self.ancestry(el);
        let i = read_info(el, ancestors.last().copied())?;
        let (id, fpv) = self.register(el, &i, &ancestors, top);
        Some((id, node_json(id, None, ancestors.len(), &i, &fpv)))
    }

    pub fn snapshot(&mut self, p: &P) -> DResult<Value> {
        let started = Instant::now();
        let h = Self::target_window(p.opt_i64("pid").map(|v| v as u32))?;
        let max_nodes = p.opt_i64("maxNodes").unwrap_or(400).clamp(20, 3000) as usize;
        let max_depth = p.opt_i64("maxDepth").unwrap_or(40).clamp(2, 120) as usize;
        let viewport_only = p.opt_bool("viewportOnly").unwrap_or(true);
        let scope = p.opt_str("scope").unwrap_or("window");
        let (mut w, root) = self.walk_window(h, max_nodes, viewport_only, max_depth, scope)?;
        if w.focused.is_none() {
            if let Ok(f) = unsafe { self.a.GetFocusedElementBuildCache(&self.cr) } {
                let pid = unsafe { f.CachedProcessId() }.unwrap_or(0) as u32;
                if pid == real_pid(h) {
                    if let Some((id, mut node)) = self.ensure_node(&f) {
                        if w.emitted.insert(id) {
                            node.insert("depth".into(), json!(0));
                            w.nodes.push(node);
                        }
                        w.focused = Some(id);
                    }
                }
            }
        }
        let root_info = read_info(&root, None);
        let class = class_name(h);
        let modal = class == "#32770" || root_info.as_ref().is_some_and(|i| i.dialog);
        let mut window = Map::new();
        window.insert("title".into(), json!(window_text(h)));
        window.insert("frame".into(), rect_json(&window_rect(h)));
        window.insert("modal".into(), json!(modal));
        // Win32 dialogs: BS_DEFPUSHBUTTON, else IDOK ("1"); IDCANCEL is "2".
        let default = w
            .buttons
            .iter()
            .find(|(_, _, hw)| *hw != 0 && unsafe { GetWindowLongW(HWND(*hw as *mut _), GWL_STYLE) } & 0x0F == 1)
            .or_else(|| if modal { w.buttons.iter().find(|(_, a, _)| a == "1") } else { None });
        if let Some((id, _, _)) = default {
            window.insert("defaultButton".into(), json!(id));
        }
        if modal {
            // IDCANCEL in Win32 dialogs; task dialogs only name it.
            let by_label = |id: &u32| {
                w.nodes.iter().any(|n| n.get("id").and_then(Value::as_u64) == Some(*id as u64)
                    && n.get("label").and_then(Value::as_str).is_some_and(|l| matches!(l.trim().to_lowercase().as_str(), "cancel" | "abbrechen" | "annuler" | "cancelar" | "annulla" | "annuleren")))
            };
            if let Some((id, _, _)) = w.buttons.iter().find(|(_, a, _)| a == "2").or_else(|| w.buttons.iter().find(|(id, _, _)| by_label(id))) {
                window.insert("cancelButton".into(), json!(id));
            }
        }
        self.snapshot_id += 1;
        let fg = unsafe { GetForegroundWindow() };
        Ok(json!({
            "snapshotId": self.snapshot_id,
            "app": apps::info_json(&apps::app_of(h), fg == h || unsafe { GetAncestor(fg, GA_ROOT) } == h, false),
            "window": window,
            "focusedId": w.focused,
            "nodes": w.nodes,
            "truncated": w.truncated,
            "elapsedMs": started.elapsed().as_millis() as u64,
        }))
    }

    pub fn find(&mut self, p: &P) -> DResult<Value> {
        let started = Instant::now();
        let query = p.str("query")?.trim().to_lowercase();
        if query.is_empty() {
            return Err(bad("empty query"));
        }
        let role = p.opt_str("role");
        let max = p.opt_i64("maxResults").unwrap_or(8).clamp(1, 50) as usize;
        let h = Self::target_window(p.opt_i64("pid").map(|v| v as u32))?;
        let (w, _) = self.walk_window(h, 2500, false, 60, "find")?;
        let screen_h = window_rect(h);
        let mut scored: Vec<(f64, Map<String, Value>)> = Vec::new();
        for n in w.nodes {
            let label = n.get("label").and_then(Value::as_str).unwrap_or("").to_lowercase();
            let value = n.get("value").and_then(Value::as_str).unwrap_or("").to_lowercase();
            let r = n.get("role").and_then(Value::as_str).unwrap_or("");
            if let Some(want) = role {
                if !r.eq_ignore_ascii_case(want) && !r.trim_start_matches("AX").eq_ignore_ascii_case(want) {
                    continue;
                }
            }
            let mut s = if label == query {
                3.0
            } else if label.starts_with(&query) {
                2.0
            } else if label.contains(&query) {
                1.5
            } else if value.contains(&query) {
                1.0
            } else {
                continue;
            };
            if INTERACTIVE.contains(&r) || n.get("actions").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
                s += 0.75;
            }
            if n.get("enabled") == Some(&json!(false)) {
                s -= 1.0;
            }
            if let Some(f) = n.get("frame").and_then(Value::as_array) {
                let v: Vec<i32> = f.iter().filter_map(Value::as_i64).map(|x| x as i32).collect();
                if v.len() == 4 && v[2] > 0 && intersects(&RECT { left: v[0], top: v[1], right: v[0] + v[2], bottom: v[1] + v[3] }, &screen_h) {
                    s += 0.5;
                }
            }
            scored.push((s, n));
        }
        scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        let nodes: Vec<Value> = scored.into_iter().take(max).map(|(_, n)| Value::Object(n)).collect();
        Ok(json!({ "nodes": nodes, "elapsedMs": started.elapsed().as_millis() as u64 }))
    }

    pub fn element_at(&mut self, p: &P) -> DResult<Value> {
        let (x, y) = p.point()?;
        let el = unsafe { self.a.ElementFromPointBuildCache(POINT { x, y }, &self.cr)? };
        let node = self.ensure_node(&el).map(|(_, n)| Value::Object(n)).unwrap_or(Value::Null);
        let h = unsafe { windows::Win32::UI::WindowsAndMessaging::WindowFromPoint(POINT { x, y }) };
        let app = if h.0.is_null() {
            Value::Null
        } else {
            let root = unsafe { GetAncestor(h, GA_ROOT) };
            apps::info_json(&apps::app_of(if root.0.is_null() { h } else { root }), false, false)
        };
        Ok(json!({ "node": node, "app": app }))
    }

    /// Looks up an id from an earlier observation and checks the element is still the same one.
    fn resolve(&mut self, p: &P) -> DResult<(IUIAutomationElement, Entry, Info)> {
        let id = p.i64("id")? as u32;
        let entry = self.reg.entries.get(&id).cloned().ok_or_else(|| err("stale", format!("#{id} is not on screen any more; observe again")))?;
        if let Some(want) = p.opt_str("fp") {
            if want != entry.fp {
                return Err(err("stale", format!("#{id} changed; observe again")));
            }
        }
        let fresh = unsafe { entry.el.BuildUpdatedCache(&self.cr) }.map_err(|_| err("stale", format!("#{id} is gone; observe again")))?;
        let info = read_info(&fresh, entry.ancestors.last().copied()).ok_or_else(|| err("stale", format!("#{id} is gone; observe again")))?;
        if fp::make(info.role, info.label.as_deref(), &entry.ancestors) != entry.fp {
            return Err(err("stale", format!("#{id} changed; observe again")));
        }
        super::util::check_pid(info.pid)?;
        Ok((fresh, entry, info))
    }

    fn ensure_front(entry: &Entry) -> DResult<()> {
        if entry.top == 0 {
            return Ok(());
        }
        let top = HWND(entry.top as *mut _);
        let fg = unsafe { GetForegroundWindow() };
        if fg == top || unsafe { GetAncestor(fg, GA_ROOT) } == top {
            return Ok(());
        }
        apps::activate(top)
    }

    fn center(i: &Info) -> DResult<(i32, i32)> {
        let f = &i.frame;
        if f.right <= f.left || f.bottom <= f.top {
            return Err(failed("the element has no size on screen"));
        }
        let (x, y) = ((f.left + f.right) / 2, (f.top + f.bottom) / 2);
        check_point(x, y)?;
        Ok((x, y))
    }

    fn click_el(entry: &Entry, i: &Info, button: &str) -> DResult<()> {
        Self::ensure_front(entry)?;
        let (x, y) = Self::center(i)?;
        input::click(x, y, button, 1, &[])
    }

    /// Invokes on a helper thread: a Win32 button that opens a modal dialog does not
    /// return from Invoke until the dialog closes. Ok(true) means it was still blocked.
    fn invoke(el: &IUIAutomationElement) -> DResult<bool> {
        let pat: IUIAutomationInvokePattern = unsafe { el.GetCurrentPatternAs(UIA_InvokePatternId)? };
        let agile = AgileReference::new(&pat)?;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            let r = agile.resolve().and_then(|p| unsafe { p.Invoke() });
            let _ = tx.send(r.map_err(|e| e.message()));
        });
        match rx.recv_timeout(Duration::from_millis(1500)) {
            Ok(Ok(())) => Ok(false),
            Err(_) => Ok(true),
            Ok(Err(m)) => Err(failed(m)),
        }
    }

    /// Returns the method used and whether the app was left blocked (a modal opened).
    fn press(&mut self, el: &IUIAutomationElement, entry: &Entry, i: &Info) -> DResult<(&'static str, bool)> {
        unsafe {
            if i.has_invoke {
                if let Ok(blocked) = Self::invoke(el) {
                    return Ok(("ax", blocked));
                }
            }
            if i.has_toggle {
                if let Ok(t) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
                    if t.Toggle().is_ok() {
                        return Ok(("ax", false));
                    }
                }
            }
            if i.has_select {
                if let Ok(s) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
                    if s.Select().is_ok() {
                        return Ok(("ax", false));
                    }
                }
            }
            if i.has_expand {
                if let Ok(e) = el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) {
                    let r = if i.expanded { e.Collapse() } else { e.Expand() };
                    if r.is_ok() {
                        return Ok(("ax", false));
                    }
                }
            }
            if let Ok(l) = el.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId) {
                let has_default = l.CurrentDefaultAction().map(|b| !b.is_empty()).unwrap_or(false);
                if has_default && l.DoDefaultAction().is_ok() {
                    return Ok(("ax", false));
                }
            }
        }
        Self::click_el(entry, i, "left")?;
        Ok(("click", false))
    }

    pub fn perform(&mut self, p: &P) -> DResult<Value> {
        super::system::refuse_on_secure_desktop()?;
        let (el, entry, i) = self.resolve(p)?;
        if !i.enabled {
            return Err(failed("that control is disabled"));
        }
        let action = p.opt_str("action").unwrap_or("Press").trim_start_matches("AX");
        if p.opt_bool("click") == Some(true) {
            // Core asks for this after a pattern press that reported success but changed nothing
            // (a selection item that selects without opening, web content that ignores Invoke).
            if action != "Press" {
                return Err(bad("click is only for Press"));
            }
            Self::click_el(&entry, &i, "left")?;
            return Ok(json!({ "ok": true, "method": "click" }));
        }
        let mut blocked = false;
        let method = match action {
            "Press" | "Confirm" | "Pick" | "Open" => {
                let (m, b) = self.press(&el, &entry, &i)?;
                blocked = b;
                m
            }
            "ShowMenu" => {
                self.show_menu_el(&el, &entry, &i)?;
                "ax"
            }
            a @ ("Increment" | "Decrement") => {
                let r: IUIAutomationRangeValuePattern = unsafe { el.GetCurrentPatternAs(UIA_RangeValuePatternId) }.map_err(|_| failed("that control has no value to step"))?;
                unsafe {
                    let step = r.CurrentSmallChange().unwrap_or(1.0).max(f64::EPSILON);
                    let cur = r.CurrentValue()?;
                    let next = if a == "Increment" { cur + step } else { cur - step };
                    r.SetValue(next.clamp(r.CurrentMinimum().unwrap_or(f64::MIN), r.CurrentMaximum().unwrap_or(f64::MAX)))?;
                }
                "ax"
            }
            "Raise" => {
                Self::ensure_front(&entry)?;
                "ax"
            }
            other => return Err(bad(format!("unknown action '{other}'"))),
        };
        if blocked {
            return Ok(json!({ "ok": true, "method": method, "blocked": true }));
        }
        Ok(json!({ "ok": true, "method": method }))
    }

    fn focus_el(el: &IUIAutomationElement, entry: &Entry, i: &Info) -> DResult<()> {
        Self::ensure_front(entry)?;
        if unsafe { el.SetFocus() }.is_err() {
            Self::click_el(entry, i, "left")?;
        }
        Ok(())
    }

    pub fn set_value(&mut self, p: &P) -> DResult<Value> {
        super::system::refuse_on_secure_desktop()?;
        let value = p.str("value")?.to_string();
        let (el, entry, i) = self.resolve(p)?;
        if !i.enabled {
            return Err(failed("that field is disabled"));
        }
        if i.has_value && !i.value_readonly {
            if let Ok(v) = unsafe { el.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) } {
                if unsafe { v.SetValue(&BSTR::from(value.as_str())) }.is_ok() {
                    std::thread::sleep(Duration::from_millis(60));
                    let now = unsafe { v.CurrentValue() }.map(|b| b.to_string()).unwrap_or_default();
                    if now == value || (!i.secure && !value.is_empty() && now.replace("\r\n", "\n").replace('\r', "\n") == value.replace("\r\n", "\n")) || (i.secure && !now.is_empty()) {
                        return Ok(json!({ "ok": true, "method": "ax" }));
                    }
                }
            }
        }
        // Fallback: focus, select all, paste (or delete for an empty value).
        Self::focus_el(&el, &entry, &i)?;
        std::thread::sleep(Duration::from_millis(60));
        input::press(&Combo { mods: Mods { ctrl: true, ..Default::default() }, key: Key::Char('a') })?;
        std::thread::sleep(Duration::from_millis(40));
        if value.is_empty() {
            input::press(&Combo { mods: Mods::default(), key: Key::Backspace })?;
        } else {
            input::paste(&value)?;
        }
        Ok(json!({ "ok": true, "method": "paste" }))
    }

    pub fn focus(&mut self, p: &P) -> DResult<Value> {
        let (el, entry, i) = self.resolve(p)?;
        Self::focus_el(&el, &entry, &i)?;
        Ok(super::ok())
    }

    pub fn select(&mut self, p: &P) -> DResult<Value> {
        let start = p.i64("start")?.max(0) as i32;
        let length = p.i64("length")?.max(0) as i32;
        let (el, entry, i) = self.resolve(p)?;
        Self::focus_el(&el, &entry, &i)?;
        if i.has_text {
            if let Ok(tp) = unsafe { el.GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId) } {
                let done = unsafe {
                    (|| -> windows::core::Result<()> {
                        let r = tp.DocumentRange()?;
                        r.MoveEndpointByRange(TextPatternRangeEndpoint_End, &r, TextPatternRangeEndpoint_Start)?;
                        r.Move(TextUnit_Character, start)?;
                        r.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, length)?;
                        r.Select()
                    })()
                };
                if done.is_ok() {
                    return Ok(super::ok());
                }
            }
        }
        if start + length > 5000 {
            return Err(failed("that selection is too long to make with the keyboard"));
        }
        let key = |k: Key, shift: bool, ctrl: bool| input::press(&Combo { mods: Mods { shift, ctrl, ..Default::default() }, key: k });
        key(Key::Home, false, true)?;
        for _ in 0..start {
            key(Key::Right, false, false)?;
        }
        for _ in 0..length {
            key(Key::Right, true, false)?;
        }
        Ok(super::ok())
    }

    fn show_menu_el(&mut self, el: &IUIAutomationElement, entry: &Entry, i: &Info) -> DResult<()> {
        if i.has_expand {
            if let Ok(e) = unsafe { el.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId) } {
                if unsafe { e.Expand() }.is_ok() {
                    return Ok(());
                }
            }
        }
        Self::click_el(entry, i, "right")
    }

    pub fn show_menu(&mut self, p: &P) -> DResult<Value> {
        let (el, entry, i) = self.resolve(p)?;
        self.show_menu_el(&el, &entry, &i)?;
        Ok(super::ok())
    }

    fn menu_bar(&self, root: &IUIAutomationElement) -> DResult<IUIAutomationElement> {
        unsafe {
            let cond = self.a.CreatePropertyCondition(UIA_ControlTypePropertyId, &int_variant(UIA_MenuBarControlTypeId.0))?;
            let arr = root.FindAllBuildCache(TreeScope_Descendants, &cond, &self.cr)?;
            for n in 0..arr.Length().unwrap_or(0) {
                let bar = arr.GetElement(n)?;
                let ident = bar.CachedAutomationId().map(|b| b.to_string()).unwrap_or_default();
                if ident != "SystemMenuBar" {
                    return Ok(bar);
                }
            }
        }
        Err(err("not_found", "this window has no menu bar"))
    }

    fn find_menu_item(&self, scopes: &[IUIAutomationElement], name: &str) -> Option<IUIAutomationElement> {
        let want = normalize_menu(name);
        unsafe {
            let cond = self.a.CreatePropertyCondition(UIA_ControlTypePropertyId, &int_variant(UIA_MenuItemControlTypeId.0)).ok()?;
            let mut prefix: Option<IUIAutomationElement> = None;
            for scope in scopes {
                let Ok(arr) = scope.FindAllBuildCache(TreeScope_Descendants, &cond, &self.cr) else { continue };
                for n in 0..arr.Length().unwrap_or(0) {
                    let Ok(item) = arr.GetElement(n) else { continue };
                    let label = normalize_menu(&item.CachedName().map(|b| b.to_string()).unwrap_or_default());
                    if label == want {
                        return Some(item);
                    }
                    if prefix.is_none() && !want.is_empty() && label.starts_with(&want) {
                        prefix = Some(item);
                    }
                }
            }
            prefix
        }
    }

    /// Open popup menus: classic Win32 menus are top-level "#32768" windows; XAML menus live in popups.
    fn popup_scopes(&self, window: &IUIAutomationElement) -> Vec<IUIAutomationElement> {
        let mut out = Vec::new();
        unsafe {
            if let Ok(desktop) = self.a.GetRootElement() {
                if let Ok(cond) = self.a.CreatePropertyCondition(UIA_ControlTypePropertyId, &int_variant(UIA_MenuControlTypeId.0)) {
                    if let Ok(arr) = desktop.FindAllBuildCache(TreeScope_Children, &cond, &self.cr) {
                        for n in 0..arr.Length().unwrap_or(0) {
                            if let Ok(m) = arr.GetElement(n) {
                                out.push(m);
                            }
                        }
                    }
                }
            }
        }
        out.push(window.clone());
        out
    }

    pub fn menu(&mut self, p: &P) -> DResult<Value> {
        super::system::refuse_on_secure_desktop()?;
        let path = p.strings("path");
        if path.is_empty() {
            return Err(bad("empty menu path"));
        }
        let h = Self::target_window(p.opt_i64("pid").map(|v| v as u32))?;
        check_window(h)?;
        apps::activate(h)?;
        let window = unsafe { self.a.ElementFromHandleBuildCache(h, &self.cr)? };
        let bar = self.menu_bar(&window)?;
        let mut current = bar;
        for (n, seg) in path.iter().enumerate() {
            let last = n == path.len() - 1;
            let mut item = None;
            let started = Instant::now();
            while item.is_none() && started.elapsed() < Duration::from_millis(1500) {
                let mut scopes = vec![current.clone()];
                if n > 0 {
                    scopes.extend(self.popup_scopes(&window));
                }
                item = self.find_menu_item(&scopes, seg);
                if item.is_none() {
                    std::thread::sleep(Duration::from_millis(120));
                }
            }
            let Some(item) = item else {
                // Close whatever opened so the window is left as it was.
                let _ = input::press(&Combo { mods: Mods::default(), key: Key::Escape });
                let _ = input::press(&Combo { mods: Mods::default(), key: Key::Escape });
                return Err(err("not_found", format!("no menu item “{seg}”")));
            };
            let info = read_info(&item, None).ok_or_else(|| err("stale", "the menu closed"))?;
            if !info.enabled {
                let _ = input::press(&Combo { mods: Mods::default(), key: Key::Escape });
                return Err(failed(format!("“{seg}” is disabled")));
            }
            let entry = Entry { el: item.clone(), fp: String::new(), ancestors: Vec::new(), top: h.0 as isize };
            if last || !info.has_expand {
                self.press(&item, &entry, &info)?;
            } else {
                let e: IUIAutomationExpandCollapsePattern = unsafe { item.GetCurrentPatternAs(UIA_ExpandCollapsePatternId)? };
                unsafe { e.Expand()? };
            }
            std::thread::sleep(Duration::from_millis(150));
            current = item;
        }
        Ok(super::ok())
    }

    pub fn scroll(&mut self, p: &P) -> DResult<Value> {
        let direction = p.str("direction")?;
        let amount = p.f64("amount")?.round() as i64;
        if !(1..=100).contains(&amount) {
            return Err(bad("amount must be 1–100"));
        }
        let (_, entry, i) = self.resolve(p)?;
        Self::ensure_front(&entry)?;
        let (x, y) = Self::center(&i)?;
        let lines = amount * 3;
        let (dx, dy) = match direction {
            "up" => (0, -lines),
            "down" => (0, lines),
            "left" => (-lines, 0),
            "right" => (lines, 0),
            other => return Err(bad(format!("unknown direction '{other}'"))),
        };
        input::scroll_lines(x, y, dx, dy);
        Ok(super::ok())
    }

    fn signature(&self) -> u64 {
        let fg = unsafe { GetForegroundWindow() };
        let r = window_rect(fg);
        let mut s = format!("{:?}|{}|{},{},{},{}", fg.0, window_text(fg), r.left, r.top, r.right, r.bottom);
        if let Ok(f) = unsafe { self.a.GetFocusedElementBuildCache(&self.cr) } {
            if let Some(i) = read_info(&f, None) {
                let fr = i.frame;
                s.push_str(&format!("|{}|{}|{}|{},{}", i.role, i.label.unwrap_or_default(), i.value.unwrap_or_default(), fr.left, fr.top));
            }
            if let Ok(window) = unsafe { self.a.ElementFromHandleBuildCache(fg, &self.cr) } {
                s.push_str(&format!("|{}", self.children(&window).len()));
            }
        }
        fp::fnv1a64(&s)
    }

    pub fn settle(&mut self, p: &P) -> DResult<Value> {
        let timeout = Duration::from_millis(p.opt_i64("timeoutMs").unwrap_or(3000).clamp(100, 15_000) as u64);
        let quiet = Duration::from_millis(p.opt_i64("quietMs").unwrap_or(300).clamp(50, 5000) as u64);
        let started = Instant::now();
        let mut last = self.signature();
        let mut since = Instant::now();
        while started.elapsed() < timeout {
            std::thread::sleep(Duration::from_millis(90));
            let sig = self.signature();
            if sig != last {
                last = sig;
                since = Instant::now();
            } else if since.elapsed() >= quiet {
                return Ok(json!({ "settled": true, "elapsedMs": started.elapsed().as_millis() as u64 }));
            }
        }
        Ok(json!({ "settled": false, "elapsedMs": started.elapsed().as_millis() as u64 }))
    }
}
