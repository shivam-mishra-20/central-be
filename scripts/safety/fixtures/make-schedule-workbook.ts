/**
 * Builds the institute's daily schedule workbook for 16-12-2026, as it is typed:
 * a title row, two blocks, every way a cell is written, and the tabs a real file
 * carries around with it (a chart sheet, old days).
 *
 * This object is the ANSWER KEY of schedule-excel-import.test.ts, written out one
 * batch per line so it can be read beside the sheet. The test builds the workbook
 * in memory; to get a file to open in Excel or upload by hand:
 *
 *   npx ts-node --transpile-only scripts/safety/fixtures/make-schedule-workbook.ts
 *
 * It writes daily-schedule-fixture.xlsx beside this script (ignored by git).
 */

import { writeFileSync } from 'fs';
import { join } from 'path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

export const SHEET_DATE = '2026-12-16';
export const SHEET_TAB = 'sheet 2';

export interface FixtureBlock {
  /** As typed, or a Date for a real Excel date. */
  date: string | Date;
  times: string[];
  /** Batch label, then one text per time column ('' is an empty cell). */
  rows: [string, ...string[]][];
}

export const TITLE = 'Abhigyan Gurukul - Daily Schedule';

// prettier-ignore
export const AFTERNOON: FixtureBlock = {
  date: '16-12-2026',
  times: ['2:30 -3:30 PM', '3:30-4:30PM', '4:30-5:30PM', '5:30-6:30PM', '6:30-7:30PM', '7:30-8:30 PM'],
  rows: [
    ['7th Dr.amin',      '', 'Shivam sir    11',        'SS writing prac.   11',         'No class',             '',                                    ''],
    ['8th Bright day',   '', "Kamal sir/ Soniya ma'am", 'Science Prac./ Archit sir   3', 'Nitesh sir   3',       '',                                    ''],
    ['9th Sanyam',       '', 'Bio test   P1',           'Priyanshu sir   P3',            'Govind sir   P3',      'OFF',                                 ''],
    ['9th ICSE',         '', 'Civics test   P4',        'Priyanshu sir   P3',            'Chandan sir   P3',     'No Class.',                           ''],
    ['10th adv(GSEB)',   '', 'Govind sir   P2',         '',                              'Shivam sir    9',      '',                                    ''],
    ['10th jee(CBSE)',   '', 'Abhigyan sir',            'Chemistry test',                'English gra. Prac.',   '',                                    ''],
    ['11th Comm CBSE',   '', '',                        '',                              '',                     "Ayesha ma'am (staff room-P)",         ''],
    ['11th comm GSEB',   '', '',                        '',                              '',                     '',                                    ''],
    ['11th Comm CBSE N', '', '',                        '',                              'OFF',                  '',                                    ''],
    ['12th jee',         '', '',                        '',                              '',                     'Nitesh sir (Vedant and Aranav B)   3', 'Chandan sir (Jasmine)'],
    ['12th comm GSEB',   '', '',                        '',                              'Nitesh sir   P5',      '',                                    ''],
    ['12th Bio ICSE',    '', '',                        'Soniya ma\'am   8',             '',                     '',                                    ''],
    ['11th jee even',    '', '',                        '',                              '',                     '',                                    'Abhigyan sir   1'],
  ],
};

// prettier-ignore
export const MORNING: FixtureBlock = {
  date: new Date(Date.UTC(2026, 11, 16)),
  times: ['9:30 AM - 10:30 AM', '10:30 AM - 11:30 AM', '11:30 AM - 12:30 PM', '12:30 PM - 1:10 PM', '1:10 PM - 2:10 PM', '2:10 PM - 3:10 PM'],
  rows: [
    ['12th JEE',      'Abhigyan sir   1', 'Nitesh sir   3', '',                  'No class', '',                              ''],
    ['12th Bio ICSE', "Ayesha ma'am P7",  '',               'Chemistry test P1', '',         '',                              ''],
    ['11th jee even', '',                 '',               '',                  '',         'Priyanshu sir ( 1:30-3:30) p5', ''],
  ],
};

/**
 * Merged cells, as "row label, first time column, last time column, rows down".
 * 10th adv's class runs over two slots; the two 11th commerce batches sit together.
 */
const MERGES: [string, number, number, number][] = [
  ['10th adv(GSEB)', 4, 5, 1],
  ['11th Comm CBSE', 5, 5, 2],
];

const STALE_TABS: { name: string; blocks: FixtureBlock[] }[] = [
  {
    name: 'Sheet1',
    blocks: [
      {
        date: '02/12/2026',
        times: ['3:30-4:30PM', '4:30-5:30PM'],
        rows: [
          ['9th Sanyam', 'Govind sir   P2', ''],
          ['9th ICSE', '', 'Kamal sir   P2'],
        ],
      },
    ],
  },
  {
    name: 'YYY',
    blocks: [
      {
        date: '09.12.2026',
        times: ['3:30-4:30PM', '4:30-5:30PM'],
        rows: [
          ['7th Dr.amin', 'Shivam sir   11', 'No class'],
          ['12th jee', '', 'Chandan sir   1'],
        ],
      },
    ],
  },
];

function writeBlock(
  sheet: ExcelJS.Worksheet,
  top: number,
  block: FixtureBlock,
): number {
  const header = sheet.getRow(top);
  header.getCell(1).value = block.date;
  if (block.date instanceof Date) header.getCell(1).numFmt = 'dd-mm-yyyy';
  block.times.forEach((time, i) => {
    header.getCell(i + 2).value = time;
  });
  // Colours mean nothing on this sheet.
  header.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FFCFCBE8' },
  };
  block.rows.forEach(([label, ...cells], i) => {
    const row = sheet.getRow(top + 1 + i);
    row.getCell(1).value = label;
    cells.forEach((text, c) => {
      if (text) row.getCell(c + 2).value = text;
    });
  });
  return top + block.rows.length;
}

function writeTab(
  workbook: ExcelJS.Workbook,
  name: string,
  blocks: FixtureBlock[],
): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(name);
  sheet.getColumn(1).width = 20;
  for (let c = 2; c <= 7; c += 1) sheet.getColumn(c).width = 28;
  sheet.mergeCells('A1:G1');
  sheet.getCell('A1').value = TITLE;
  let top = 2;
  for (const block of blocks) top = writeBlock(sheet, top, block) + 2;
  return sheet;
}

/** exceljs cannot write a chart sheet, so one is added to the finished file. */
async function addChartSheet(xlsx: Buffer, name: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(xlsx);
  const edit = async (path: string, change: (xml: string) => string) => {
    const xml = await zip.file(path)!.async('string');
    const changed = change(xml);
    if (changed === xml) throw new Error(`${path} was not changed`);
    zip.file(path, changed);
  };
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL =
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const DRAW = 'http://schemas.openxmlformats.org/drawingml/2006';
  const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const rels = (id: string, type: string, target: string) =>
    `${XML}<Relationships xmlns="${PKG}"><Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/></Relationships>`;

  zip.file(
    'xl/chartsheets/sheet1.xml',
    `${XML}<chartsheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetPr/><sheetViews><sheetView workbookViewId="0"/></sheetViews><pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><drawing r:id="rId1"/></chartsheet>`,
  );
  zip.file(
    'xl/chartsheets/_rels/sheet1.xml.rels',
    rels('rId1', 'drawing', '../drawings/drawing90.xml'),
  );
  zip.file(
    'xl/drawings/drawing90.xml',
    `${XML}<xdr:wsDr xmlns:xdr="${DRAW}/spreadsheetDrawing" xmlns:a="${DRAW}/main"><xdr:absoluteAnchor><xdr:pos x="0" y="0"/><xdr:ext cx="9300000" cy="6000000"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="2" name="Chart 1"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${DRAW}/chart"><c:chart xmlns:c="${DRAW}/chart" xmlns:r="${REL}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:absoluteAnchor></xdr:wsDr>`,
  );
  zip.file(
    'xl/drawings/_rels/drawing90.xml.rels',
    rels('rId1', 'chart', '../charts/chart90.xml'),
  );
  zip.file(
    'xl/charts/chart90.xml',
    `${XML}<c:chartSpace xmlns:c="${DRAW}/chart" xmlns:a="${DRAW}/main"><c:chart><c:autoTitleDeleted val="1"/><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/><c:val><c:numLit><c:ptCount val="2"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numLit></c:val></c:ser><c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx></c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`,
  );
  // The chart is the workbook's first tab, as in the real file.
  await edit('xl/workbook.xml', (xml) =>
    xml.replace(
      '<sheets>',
      `<sheets><sheet name="${name}" sheetId="90" r:id="rId90"/>`,
    ),
  );
  await edit('xl/_rels/workbook.xml.rels', (xml) =>
    xml.replace(
      '</Relationships>',
      `<Relationship Id="rId90" Type="${REL}/chartsheet" Target="chartsheets/sheet1.xml"/></Relationships>`,
    ),
  );
  await edit('[Content_Types].xml', (xml) =>
    xml.replace(
      '</Types>',
      '<Override PartName="/xl/chartsheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>' +
        '<Override PartName="/xl/drawings/drawing90.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' +
        '<Override PartName="/xl/charts/chart90.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>',
    ),
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export async function buildDailyScheduleWorkbook(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  writeTab(workbook, STALE_TABS[0].name, STALE_TABS[0].blocks);
  const sheet = writeTab(workbook, SHEET_TAB, [AFTERNOON, MORNING]);
  for (const [label, first, last, down] of MERGES) {
    const row = 3 + AFTERNOON.rows.findIndex(([name]) => name === label);
    sheet.mergeCells(row, first + 1, row + down - 1, last + 1);
  }
  // Typed with part of the text in bold: Excel stores it as separate runs.
  const bold = 3 + AFTERNOON.rows.findIndex(([name]) => name === '9th Sanyam');
  sheet.getCell(bold, 3).value = {
    richText: [{ font: { bold: true }, text: 'Bio test' }, { text: '   P1' }],
  };
  writeTab(workbook, STALE_TABS[1].name, STALE_TABS[1].blocks);
  const xlsx = Buffer.from(await workbook.xlsx.writeBuffer());
  return addChartSheet(xlsx, 'Chart1');
}

if (require.main === module) {
  const path = join(__dirname, 'daily-schedule-fixture.xlsx');
  buildDailyScheduleWorkbook()
    .then((xlsx) => {
      writeFileSync(path, xlsx);
      console.log(`wrote ${path} (${(xlsx.length / 1024).toFixed(1)} KB)`);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
