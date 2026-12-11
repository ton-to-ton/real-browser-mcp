import { isDeepStrictEqual } from "node:util";

// Parse a UTF-8 CSV into records while preserving identifiers, leading zeroes and line breaks.
export function parseCsv(text: string): { headers: string[]; rows: Record<string, string>[] } {
  const input = text.replace(/^\uFEFF/, "");
  let i = 0;
  const records: string[][] = [];
  while (i < input.length) {
    const row: string[] = [];
    for (;;) {
      let field = "";
      if (input[i] === '"') {
        i++;
        for (;;) {
          const end = input.indexOf('"', i);
          if (end < 0) throw new Error("Unclosed quoted CSV field");
          field += input.slice(i, end);
          i = end + 1;
          if (input[i] !== '"') break;
          field += '"';
          i++;
        }
      } else {
        const start = i;
        while (i < input.length && !",\r\n".includes(input[i])) {
          if (input[i] === '"') throw new Error("Unexpected quote in CSV field");
          i++;
        }
        field = input.slice(start, i);
      }
      row.push(field);
      if (i === input.length) break;
      const separator = input[i++];
      if (separator === ",") continue;
      if (separator !== "\r" && separator !== "\n") throw new Error("Invalid CSV field separator");
      if (separator === "\r" && input[i] === "\n") i++;
      break;
    }
    records.push(row);
  }
  const headers = records.shift() || [];
  if (!headers.length || headers.some(h => !h.trim()) || new Set(headers).size !== headers.length) {
    throw new Error("CSV requires unique non-empty column headers");
  }
  const rows = records.map((values, index) => {
    if (values.length !== headers.length) throw new Error(`Wrong column count in CSV record ${index + 2}`);
    return Object.fromEntries(headers.map((name, column) => [name, values[column]]));
  });
  return { headers, rows };
}

export type Row = Record<string, unknown>;

function indexRows(rows: Row[], key: string) {
  if (!Array.isArray(rows)) throw new Error("compare_rows requires an array of rows");
  const index = new Map<string | number, Row>();
  for (const row of rows) {
    const id = row && Object.hasOwn(row, key) ? row[key] : undefined;
    if (!(typeof id === "string" && id.trim()) && !(typeof id === "number" && Number.isFinite(id))) {
      throw new Error(`Missing or invalid row key: ${key}`);
    }
    if (index.has(id as string | number)) throw new Error(`Duplicate row key: ${id}`);
    index.set(id as string | number, row);
  }
  return index;
}


export function diffRows(before: Row[], after: Row[], key: string) {
  const previous = indexRows(before, key);
  const current = indexRows(after, key);
  const added: Row[] = [];
  const removed: Row[] = [];
  const changed = [];
  for (const [id, row] of current) {
    const old = previous.get(id);
    if (!old) added.push(row);
    else if (!isDeepStrictEqual(old, row)) changed.push({ key: id, before: old, after: row });
  }
  for (const [id, row] of previous) if (!current.has(id)) removed.push(row);
  return { added, changed, removed, counts: { added: added.length, changed: changed.length, removed: removed.length } };
}

// Serialized and executed in the inspected page. Never collect typed input values.
export function inspectControl(_element: unknown, args: any) {
  const short = (value: string | null | undefined) => (value || "").trim().replace(/\s+/g, " ").slice(0, 160);
  function describe(el: Element) {
    const tag = el.localName;
    const label = (el as HTMLInputElement).labels?.[0]?.textContent;
    const section = el.closest("section,fieldset,article,form,dialog,main");
    const heading = section?.querySelector("legend,h1,h2,h3,h4")?.textContent;
    return {
      role: el.getAttribute("role") || ({ a: "link", select: "combobox", textarea: "textbox" } as any)[tag] || (tag === "input" ? (el.getAttribute("type") || "text") : tag),
      name: short(el.getAttribute("aria-label") || label || el.getAttribute("placeholder") || (tag === "select" ? "" : el.textContent)),
      heading: short(heading),
    };
  }
  if (!args.reference) {
    const el = document.querySelectorAll(args.selector)[args.index ?? 0];
    return el ? { ...describe(el), origin: location.origin } : null;
  }
  const ref = args.reference;
  if (location.origin !== ref.origin) return [];
  const candidates = [];
  for (const el of document.querySelectorAll("button,a[href],input,textarea,select,[role]")) {
    if (!el.getClientRects().length) continue;
    const info = describe(el);
    const matched = ["name", "heading", "role"].filter(k => ref[k] && ref[k] === info[k as keyof typeof info]);
    if (!matched.includes("name") && !(matched.includes("heading") && matched.includes("role"))) continue;
    const parts = [];
    let cursor: Element | null = el;
    while (cursor) {
      if (cursor.id && document.querySelectorAll("#" + CSS.escape(cursor.id)).length === 1) {
        parts.unshift("#" + CSS.escape(cursor.id));
        break;
      }
      const siblings = cursor.parentElement?.children;
      parts.unshift(cursor.localName + (siblings ? ":nth-child(" + (Array.from(siblings).indexOf(cursor) + 1) + ")" : ""));
      cursor = cursor.parentElement;
    }
    candidates.push({ ...info, selector: parts.join(" > "), matched, score: (matched.includes("name") ? 4 : 0) + matched.length });
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 5);
}
