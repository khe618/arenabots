import { Fragment, type ReactNode } from "react";

/** First `## ` section of a markdown guide (heading included), or "" when there is none. */
export function firstSection(md: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.startsWith("## "));
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start, end < 0 ? undefined : end).join("\n").trim();
}

/** `code` and **bold**; everything is emitted as React text nodes, so it is escaped. */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(m[1] !== undefined ? <code key={i++}>{m[1]}</code> : <strong key={i++}>{m[2]}</strong>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const splitRow = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

/** Tiny markdown subset: headings, paragraphs, bullet lists, fenced code, pipe tables. */
export function Markdown({ source }: { source: string }) {
  const lines = source.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith("```")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) body.push(lines[i++]);
      i++;
      blocks.push(<pre key={key++}><code>{body.join("\n")}</code></pre>);
    } else if (/^#{1,6} /.test(line)) {
      const level = Math.min(line.match(/^#+/)![0].length + 1, 6); // demote: the page owns the h1
      const Tag = `h${level}` as "h2";
      blocks.push(<Tag key={key++}>{inline(line.replace(/^#+ /, ""))}</Tag>);
      i++;
    } else if (/^\s*[-*] /.test(line)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].trim() && !lines[i].startsWith("```")) {
        if (/^\s*[-*] /.test(lines[i])) items.push(lines[i].replace(/^\s*[-*] /, ""));
        else if (items.length) items[items.length - 1] += " " + lines[i].trim();
        i++;
      }
      blocks.push(<ul key={key++}>{items.map((t, j) => <li key={j}>{inline(t)}</li>)}</ul>);
    } else if (line.trim().startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(splitRow(lines[i++]));
      const body = rows.filter((r) => !r.every((c) => /^:?-+:?$/.test(c)));
      const [head, ...rest] = body;
      if (!head) continue;
      blocks.push(
        <div key={key++} className="scroll">
          <table>
            <thead><tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
            <tbody>{rest.map((r, j) => <tr key={j}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else {
      const para: string[] = [];
      while (i < lines.length && lines[i].trim() && !/^(#{1,6} |```|\s*[-*] |\|)/.test(lines[i])) para.push(lines[i++].trim());
      blocks.push(<p key={key++}>{inline(para.join(" "))}</p>);
    }
  }
  return <>{blocks.map((b, j) => <Fragment key={j}>{b}</Fragment>)}</>;
}
