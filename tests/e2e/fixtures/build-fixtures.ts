/**
 * Builds the binary e2e fixtures in this folder from source, so they can be
 * reviewed and regenerated instead of trusted as opaque blobs:
 *
 *   bun tests/e2e/fixtures/build-fixtures.ts
 *
 * - report.docx    a real OOXML WordprocessingML package (heading, paragraph,
 *                  table, an embedded PNG drawing, an external and an unsafe
 *                  hyperlink) as Word writes it, zipped with DEFLATE.
 * - embedded-images.md  Markdown with images embedded as data: URIs (PNG,
 *                  SVG), plus sources the preview must refuse.
 *
 * Output is deterministic (fixed zip timestamps), so a rebuild without source
 * changes produces byte-identical files.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import JSZip from "jszip";

const OUT = import.meta.dir;

// ---------------------------------------------------------------- PNG ------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Solid-colour RGB PNG of the given size (a valid, decodable image). */
export function solidPng(width: number, height: number, [r, g, b]: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// --------------------------------------------------------------- DOCX ------

const W_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

const EMU_PER_PX = 9525;
export const DOCX_IMAGE = { width: 48, height: 24, color: [220, 38, 38] as [number, number, number] };

const para = (text: string, style?: string) =>
  `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ""}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;

const cell = (text: string) => `<w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/></w:tcPr>${para(text)}</w:tc>`;
const row = (...cells: string[]) => `<w:tr>${cells.map(cell).join("")}</w:tr>`;

const hyperlink = (rid: string, text: string) =>
  `<w:p><w:hyperlink r:id="${rid}"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>${text}</w:t></w:r></w:hyperlink></w:p>`;

const drawing = (rid: string, w: number, h: number) => `<w:p><w:r><w:drawing>
  <wp:inline distT="0" distB="0" distL="0" distR="0">
    <wp:extent cx="${w * EMU_PER_PX}" cy="${h * EMU_PER_PX}"/>
    <wp:docPr id="1" name="Revenue chart" descr="Revenue chart"/>
    <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
      <pic:pic>
        <pic:nvPicPr><pic:cNvPr id="1" name="chart.png" descr="Revenue chart"/><pic:cNvPicPr/></pic:nvPicPr>
        <pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
        <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${w * EMU_PER_PX}" cy="${h * EMU_PER_PX}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
      </pic:pic>
    </a:graphicData></a:graphic>
  </wp:inline>
</w:drawing></w:r></w:p>`;

async function buildDocx(): Promise<Buffer> {
  const zip = new JSZip();
  const date = new Date("2026-01-01T00:00:00Z");
  const add = (path: string, content: string | Buffer) => zip.file(path, content, { date, createFolders: false });

  add(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`,
  );
  add(
    "_rels/.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`,
  );
  add(
    "docProps/core.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>Quarterly report</dc:title>
  <dc:creator>Anticloud e2e fixtures</dc:creator>
</cp:coreProperties>`,
  );
  add(
    "word/styles.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/></w:rPr></w:style>
  <w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
  <w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>
</w:styles>`,
  );
  add(
    "word/_rels/document.xml.rels",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/chart.png"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/q3" TargetMode="External"/>
  <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(document.cookie)" TargetMode="External"/>
</Relationships>`,
  );
  add("word/media/chart.png", solidPng(DOCX_IMAGE.width, DOCX_IMAGE.height, DOCX_IMAGE.color));
  add(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}>
  <w:body>
    ${para("Quarterly report", "Heading1")}
    ${para("Revenue grew in every region this quarter.")}
    <w:tbl>
      <w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="4800" w:type="dxa"/></w:tblPr>
      <w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>
      ${row("Region", "Revenue")}
      ${row("North", "1,200")}
      ${row("South", "950")}
    </w:tbl>
    ${drawing("rId2", DOCX_IMAGE.width, DOCX_IMAGE.height)}
    ${hyperlink("rId3", "Full results")}
    ${hyperlink("rId4", "Unsafe link")}
    <w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>
  </w:body>
</w:document>`,
  );

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", platform: "UNIX" });
}

// ----------------------------------------------------------- Markdown ------

export const MD_IMAGES = {
  png: { width: 20, height: 10, color: [37, 99, 235] as [number, number, number] },
  svg: { width: 30, height: 15 },
};

function buildMarkdown(): string {
  const png = solidPng(MD_IMAGES.png.width, MD_IMAGES.png.height, MD_IMAGES.png.color).toString("base64");
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${MD_IMAGES.svg.width}" height="${MD_IMAGES.svg.height}"><rect width="100%" height="100%" fill="#16a34a"/></svg>`,
  ).toString("base64");
  return `# Field notes

Images below are embedded in the file itself, so they render without any
network access.

![Blue swatch](data:image/png;base64,${png})

Reference-style embed:

![Green swatch][green]

| Image | Kind |
| ----- | ---- |
| Blue  | PNG  |
| Green | SVG  |

These must NOT load:

![Relative diagram](./diagram.png)

![Script image](javascript:alert(1))

<img src="data:image/png;base64,${png}" alt="Raw HTML swatch" onerror="alert(1)">

[green]: data:image/svg+xml;base64,${svg}
`;
}

// ---------------------------------------------------------------------------

writeFileSync(join(OUT, "report.docx"), await buildDocx());
writeFileSync(join(OUT, "embedded-images.md"), buildMarkdown());
console.log("wrote report.docx, embedded-images.md");
