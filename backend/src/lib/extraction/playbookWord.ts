import type { Readable } from "node:stream";
import type JSZip from "jszip";
import { ExtractionLimitError } from "./limits";
import { loadZipWithinExpansionLimit } from "./zipExpansion";

export const PLAYBOOK_DOCX_MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const PLAYBOOK_DOCUMENT_XML_MAX_BYTES = 16 * 1024 * 1024;
const PLAYBOOK_STYLES_XML_MAX_BYTES = 4 * 1024 * 1024;

export type PlaybookSourceRef = {
  id: string;
  kind: "paragraph" | "table_cell";
  text: string;
  style: string | null;
  level: number | null;
  table?: number;
  row?: number;
  column?: number;
};

export type PlaybookWordStructure = {
  format: "docx" | "pdf";
  blocks: Array<
    | {
        kind: "paragraph";
        sourceRef: string;
        text: string;
        style: string | null;
        level: number | null;
      }
    | {
        kind: "table";
        index: number;
        rows: Array<Array<{ sourceRef: string; text: string }>>;
      }
  >;
  sources: PlaybookSourceRef[];
  text: string;
};

export type PlaybookWordLimits = {
  maxExpandedBytes?: number;
  maxDocumentXmlBytes?: number;
  maxStylesXmlBytes?: number;
};

/**
 * Stream one selected part and stop before retaining more than its byte
 * budget. This measures emitted bytes rather than trusting ZIP metadata.
 */
async function readXmlPartWithin(
  zip: JSZip,
  path: string,
  maxBytes: number,
): Promise<string | null> {
  const entry = zip.file(path);
  if (!entry) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const stream = entry.nodeStream("nodebuffer") as Readable;
    let settled = false;
    stream.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        stream.destroy();
        reject(new ExtractionLimitError(`${path} exceeds its expansion budget`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
  });
  return Buffer.concat(chunks, total).toString("utf8");
}

function decodeXml(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  };
  // Decode only references in the original input. A decoded ampersand must
  // not start another decode (for example, &amp;lt; must remain &lt;).
  return value.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#[xX][0-9a-fA-F]+);/g,
    (_, entity: string) => {
      if (!entity.startsWith("#")) return named[entity];
      const hex = entity[1].toLowerCase() === "x";
      return String.fromCodePoint(
        Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10),
      );
    },
  );
}

function attr(xml: string, name: string): string | null {
  const match = xml.match(new RegExp(`\\b${name}="([^"]*)"`, "i"));
  return match ? decodeXml(match[1]) : null;
}

function tagValue(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}\\b([^>]*)/?>`, "i"));
  return match ? attr(match[1], "w:val") ?? attr(match[1], "val") : null;
}

function textFromParagraph(xml: string): string {
  const pieces: string[] = [];
  // The alternation is ordered, and every branch must consume its own tag
  // completely. An empty <w:t/> and a self-closing <w:br/> or <w:tab/> have to
  // match before the text-run branch, or its lazy body would run past the tag
  // and swallow the next run's text up to the following </w:t>.
  const token =
    /<w:t\b[^>]*?\/>|<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = token.exec(xml))) {
    const separator = match[2]?.toLowerCase();
    if (separator === "tab") pieces.push("\t");
    else if (separator) pieces.push("\n");
    else if (match[1] !== undefined) pieces.push(decodeXml(match[1]));
  }
  return pieces.join("").replace(/[ \t]+\n/g, "\n").trim();
}

function styleNames(stylesXml: string): Map<string, string> {
  const styles = new Map<string, string>();
  const re = /<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stylesXml))) {
    const id = attr(match[1], "w:styleId");
    const nameTag = match[2].match(/<w:name\b([^>]*)\/>/i);
    const name = nameTag ? attr(nameTag[1], "w:val") : null;
    if (id) styles.set(id, name || id);
  }
  return styles;
}

function paragraphMetadata(
  xml: string,
  styles: Map<string, string>,
): { style: string | null; level: number | null } {
  const styleId = tagValue(xml, "w:pStyle");
  const style = styleId ? styles.get(styleId) ?? styleId : null;
  const outline = tagValue(xml, "w:outlineLvl");
  const headingMatch = (style ?? "").match(/heading\s*(\d+)/i);
  const level = outline !== null
    ? Number.parseInt(outline, 10) + 1
    : headingMatch
      ? Number.parseInt(headingMatch[1], 10)
      : null;
  return { style, level: Number.isFinite(level) ? level : null };
}

/**
 * Extract the playbook structure inside the bounded parser process. The full
 * archive is expansion-checked before either selected XML part is retained.
 */
export async function extractPlaybookWordStructure(
  buffer: Buffer,
  limits: PlaybookWordLimits = {},
): Promise<PlaybookWordStructure> {
  const zip = await loadZipWithinExpansionLimit(
    buffer,
    limits.maxExpandedBytes ?? PLAYBOOK_DOCX_MAX_EXPANDED_BYTES,
  );
  const documentXml = await readXmlPartWithin(
    zip,
    "word/document.xml",
    limits.maxDocumentXmlBytes ?? PLAYBOOK_DOCUMENT_XML_MAX_BYTES,
  );
  if (!documentXml)
    throw new Error("The Word file does not contain a document body.");
  const stylesXml = (await readXmlPartWithin(
    zip,
    "word/styles.xml",
    limits.maxStylesXmlBytes ?? PLAYBOOK_STYLES_XML_MAX_BYTES,
  )) ?? "";
  const styles = styleNames(stylesXml);
  const body = documentXml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/i)?.[1];
  if (!body) throw new Error("The Word document body could not be read.");

  const blocks: PlaybookWordStructure["blocks"] = [];
  const sources: PlaybookSourceRef[] = [];
  let paragraphIndex = 0;
  let tableIndex = 0;
  const blockRe = /<w:(p|tbl)\b[^>]*>[\s\S]*?<\/w:\1>/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRe.exec(body))) {
    const xml = blockMatch[0];
    if (blockMatch[1] === "p") {
      const text = textFromParagraph(xml);
      if (!text) continue;
      paragraphIndex += 1;
      const sourceRef = `P${paragraphIndex}`;
      const metadata = paragraphMetadata(xml, styles);
      sources.push({
        id: sourceRef,
        kind: "paragraph",
        text,
        style: metadata.style,
        level: metadata.level,
      });
      blocks.push({ kind: "paragraph", sourceRef, text, ...metadata });
      continue;
    }

    tableIndex += 1;
    const rows: Array<Array<{ sourceRef: string; text: string }>> = [];
    const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/gi;
    let rowMatch: RegExpExecArray | null;
    let rowIndex = 0;
    while ((rowMatch = rowRe.exec(xml))) {
      rowIndex += 1;
      const cells: Array<{ sourceRef: string; text: string }> = [];
      const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/gi;
      let cellMatch: RegExpExecArray | null;
      let columnIndex = 0;
      while ((cellMatch = cellRe.exec(rowMatch[1]))) {
        columnIndex += 1;
        const paragraphs = [...cellMatch[1].matchAll(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/gi)]
          .map((item) => textFromParagraph(item[0]))
          .filter(Boolean);
        const text = paragraphs.join("\n").trim();
        const sourceRef = `T${tableIndex}R${rowIndex}C${columnIndex}`;
        cells.push({ sourceRef, text });
        if (text) {
          sources.push({
            id: sourceRef,
            kind: "table_cell",
            text,
            style: null,
            level: null,
            table: tableIndex,
            row: rowIndex,
            column: columnIndex,
          });
        }
      }
      if (cells.length) rows.push(cells);
    }
    if (rows.length) blocks.push({ kind: "table", index: tableIndex, rows });
  }

  const text = blocks
    .map((block) => {
      if (block.kind === "paragraph") {
        const prefix = block.level ? `${"#".repeat(Math.min(6, block.level))} ` : "";
        return `[${block.sourceRef}] ${prefix}${block.text}`;
      }
      return block.rows
        .map((row) => row.map((cell) => `[${cell.sourceRef}] ${cell.text}`).join(" | "))
        .join("\n");
    })
    .join("\n\n")
    .trim();

  if (!text) throw new Error("The Word playbook does not contain readable text.");
  return { format: "docx", blocks, sources, text };
}
