// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Windows: parses `tasklist /v /fo csv /nh` into the apps that have a window,
 * for the deny-list picker. Pure (no Electron), so it is tested in Node.
 *
 * Columns: Image Name, PID, Session Name, Session#, Mem Usage, Status,
 * User Name, CPU Time, Window Title. The "no window" title is localized
 * ("N/A", "Nicht zutreffend", …), so it is read from the System Idle Process
 * (PID 0) and System (PID 4) rows, which never have a window.
 */

export interface TasklistApp {
  /** The image name as Windows reports it ("notepad.exe"), lower-cased: the deny-list id. */
  image: string;
  /** "Notepad": the image name without ".exe". */
  name: string;
}

/** One CSV line into fields ("a","b ""c""" → a, b "c"). */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Processes Wayward never offers: itself, its helpers and the Windows shell plumbing. */
const SKIP = new Set([
  'wayward.exe',
  'wayward-driver.exe',
  'electron.exe',
  'llama-server.exe',
  'applicationframehost.exe',
  'textinputhost.exe',
  'shellexperiencehost.exe',
  'startmenuexperiencehost.exe',
  'searchhost.exe',
  'lockapp.exe',
  'dwm.exe',
  'csrss.exe',
  'winlogon.exe',
  'conhost.exe',
  'systemsettings.exe',
]);

export function parseTasklist(text: string): TasklistApp[] {
  const rows = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map(parseCsvLine)
    .filter((r) => r.length >= 9);
  const none = new Set(rows.filter((r) => r[1] === '0' || r[1] === '4').map((r) => r[8]!.trim()));
  if (none.size === 0) none.add('N/A');
  const seen = new Set<string>();
  const out: TasklistApp[] = [];
  for (const r of rows) {
    const image = r[0]!.trim().toLowerCase();
    const title = r[8]!.trim();
    if (!image || !title || none.has(title)) continue;
    if (SKIP.has(image) || seen.has(image)) continue;
    seen.add(image);
    const base = r[0]!.trim().replace(/\.exe$/i, '');
    out.push({ image, name: base.charAt(0).toUpperCase() + base.slice(1) });
  }
  return out;
}
