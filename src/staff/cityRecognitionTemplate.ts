import { createStoreZipArchive, triggerBrowserDownload } from './export/exportGenerators';

const xlsx = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml';

// Built-in Excel format 49 stores text, including student codes beginning with zero.
const styles = `<styleSheet xmlns="${xlsx}">
  <fonts count="2">
    <font><sz val="11"/><color rgb="FF0F2335"/><name val="Calibri"/></font>
    <font><b/><sz val="12"/><color rgb="FF074569"/><name val="Calibri"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE4F3FA"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="4">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1">
      <alignment vertical="center" wrapText="1" indent="1"/>
    </xf>
    <xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

const sheet = `<worksheet xmlns="${xlsx}">
  <sheetViews><sheetView workbookViewId="0">
    <pane ySplit="3" topLeftCell="A4" activePane="bottomLeft" state="frozen"/>
    <selection pane="bottomLeft" activeCell="A4" sqref="A4"/>
  </sheetView></sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  <cols>
    <col min="1" max="1" width="34" customWidth="1" style="3"/>
    <col min="2" max="2" width="20" customWidth="1" style="3"/>
    <col min="3" max="3" width="52" customWidth="1" style="3"/>
    <col min="4" max="4" width="22" customWidth="1" style="3"/>
  </cols>
  <sheetData>
    <row r="1" ht="28" customHeight="1">
      <c r="A1" t="inlineStr" s="1"><is><t>Danh sách sinh viên đạt danh hiệu Sinh viên 5 tốt cấp Thành phố</t></is></c>
    </row>
    <row r="2" ht="32" customHeight="1">
      <c r="A2" t="inlineStr" s="2"><is><t>Điền từ dòng 4, mỗi sinh viên một dòng. Ghi đủ họ tên, lớp và trường. Có thể để trống MSSV. Tối đa 500 sinh viên mỗi lần.</t></is></c>
    </row>
    <row r="3" ht="24" customHeight="1">
      <c r="A3" t="inlineStr" s="1"><is><t>Họ và tên</t></is></c>
      <c r="B3" t="inlineStr" s="1"><is><t>Lớp</t></is></c>
      <c r="C3" t="inlineStr" s="1"><is><t>Trường / Đơn vị</t></is></c>
      <c r="D3" t="inlineStr" s="1"><is><t>MSSV</t></is></c>
    </row>
  </sheetData>
  <mergeCells count="2"><mergeCell ref="A1:D1"/><mergeCell ref="A2:D2"/></mergeCells>
</worksheet>`;

export function cityRecognitionTemplate() {
  return createStoreZipArchive([
    {path: '[Content_Types].xml', content: `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="${mime}.styles+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/>
    </Types>`},
    {path: '_rels/.rels', content: `<Relationships xmlns="${rels}">
      <Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/>
    </Relationships>`},
    {path: 'xl/workbook.xml', content: `<workbook xmlns="${xlsx}" xmlns:r="${office}">
      <sheets><sheet name="Danh sách" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`},
    {path: 'xl/_rels/workbook.xml.rels', content: `<Relationships xmlns="${rels}">
      <Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="${office}/styles" Target="styles.xml"/>
    </Relationships>`},
    {path: 'xl/styles.xml', content: styles},
    {path: 'xl/worksheets/sheet1.xml', content: sheet},
  ]);
}

export function downloadCityRecognitionTemplate() {
  const file = new Blob([cityRecognitionTemplate().buffer as ArrayBuffer], {type: mime + '.sheet'});
  triggerBrowserDownload(file, 'Mau_SV5T_cap_Thanh_pho.xlsx');
}
