const express = require('express');
const multer  = require('multer');
const cors    = require('cors');
const compression = require('compression');
const { execFile } = require('child_process');
const fs   = require('fs');
const os   = require('os');
const path = require('path');

const PYTHON_BIN = process.platform === 'win32' ? 'python' : 'python3';

const app  = express();
const PORT = process.env.PORT || 8080;

app.use(compression());
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type'],
  exposedHeaders: ['X-Output-Filename', 'Content-Disposition'],
}));
app.use(express.json());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 20 },
});

app.get('/', (req, res) => res.json({ status: 'RakDocs Backend Running ✅', version: '12.0.0', engine: 'pdf2docx+pdfplumber+gs+pillow+libreoffice' }));
app.get('/health', (req, res) => res.json({ status: 'ok' }));

function runFile(bin, args, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024,
        env: { ...process.env, HOME: '/tmp', ...extraEnv },
      },
      (error, stdout, stderr) => {
        console.log(`[CMD] ${bin} ${args.join(' ')}`);
        if (stdout && stdout.trim()) console.log('[OUT]', stdout.trim());
        if (stderr && stderr.trim()) console.log('[ERR]', stderr.trim());
        resolve({ error, stdout: stdout || '', stderr: stderr || '' });
      }
    );
  });
}

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function buildPythonPdfToWordScript() {
  return `
import sys
input_path, output_path = sys.argv[1], sys.argv[2]
try:
    from pdf2docx import Converter
    cv = Converter(input_path)
    cv.convert(output_path, start=0, end=None, multi_processing=False, cpu_count=1)
    cv.close()
    print('SUCCESS')
except Exception as e:
    print('ERROR:', str(e), file=sys.stderr)
    sys.exit(1)
`.trim();
}

function buildPythonPdfToExcelScript() {
  return `
import sys
input_path, output_path = sys.argv[1], sys.argv[2]
try:
    import pdfplumber
    import openpyxl
    from openpyxl.styles import Font, PatternFill, Alignment

    wb = openpyxl.Workbook()
    default_ws = wb.active
    default_ws.title = "Extracted Data"

    header_font = Font(bold=True, color="FFFFFF", size=11)
    header_fill = PatternFill("solid", fgColor="4F46E5")
    alt_fill    = PatternFill("solid", fgColor="F3F4F6")

    tables_found = 0
    text_rows = []

    with pdfplumber.open(input_path) as pdf:
        for page_idx, page in enumerate(pdf.pages, start=1):
            tables = page.extract_tables() or []
            if not tables:
                tables = page.extract_tables({"vertical_strategy": "text", "horizontal_strategy": "text"}) or []

            for table in tables:
                cleaned_rows = [
                    [str(c).replace("\\n", " ").strip() if c is not None else "" for c in row]
                    for row in table
                    if row and any(c is not None and str(c).strip() for c in row)
                ]
                if not cleaned_rows:
                    continue

                tables_found += 1
                ws = default_ws if tables_found == 1 else wb.create_sheet(title=f"Table_{tables_found}"[:31])
                if tables_found == 1:
                    ws.title = f"Page_{page_idx}_Table_1"[:31]

                col_widths = {}
                for r_idx, row in enumerate(cleaned_rows, start=1):
                    for c_idx, val in enumerate(row, start=1):
                        cell = ws.cell(row=r_idx, column=c_idx, value=val)
                        if r_idx == 1:
                            cell.font = header_font
                            cell.fill = header_fill
                            cell.alignment = Alignment(horizontal="center", vertical="center")
                        elif r_idx % 2 == 1:
                            cell.fill = alt_fill
                        col_widths[c_idx] = min(max(col_widths.get(c_idx, 10), len(val) + 4), 60)

                for c_idx, width in col_widths.items():
                    col_letter = openpyxl.utils.get_column_letter(c_idx)
                    ws.column_dimensions[col_letter].width = width
                ws.freeze_panes = "A2"

            page_text = page.extract_text() or ""
            for line in page_text.splitlines():
                stripped = line.strip()
                if stripped:
                    text_rows.append((page_idx, stripped))

    if tables_found == 0:
        ws = default_ws
        headers = ["Page", "Extracted Content"]
        for c_idx, h in enumerate(headers, start=1):
            cell = ws.cell(row=1, column=c_idx, value=h)
            cell.font = header_font
            cell.fill = header_fill
            cell.alignment = Alignment(horizontal="center", vertical="center")

        if text_rows:
            for r_idx, (pg, line) in enumerate(text_rows, start=2):
                ws.cell(row=r_idx, column=1, value=pg)
                ws.cell(row=r_idx, column=2, value=line)
                if r_idx % 2 == 1:
                    ws.cell(row=r_idx, column=1).fill = alt_fill
                    ws.cell(row=r_idx, column=2).fill = alt_fill
        else:
            ws.cell(row=2, column=1, value=1)
            ws.cell(row=2, column=2, value="No extractable text or tables found (PDF may be a scanned image).")

        ws.column_dimensions["A"].width = 10
        ws.column_dimensions["B"].width = 80
        ws.freeze_panes = "A2"

    wb.save(output_path)
    print(f"SUCCESS: tables={tables_found}, text_lines={len(text_rows)}")
except Exception as e:
    msg = str(e)
    print('ERROR:', msg, file=sys.stderr)
    sys.exit(1)
`.trim();
}

function buildPythonImageToPdfScript() {
  return `
import sys
from PIL import Image, ImageOps

output_path = sys.argv[1]
image_paths = sys.argv[2:]
if not image_paths:
    print('ERROR: No images provided', file=sys.stderr)
    sys.exit(1)

try:
    pages = []
    for p in image_paths:
        with Image.open(p) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):
                bg = Image.new('RGB', im.size, (255, 255, 255))
                rgba = im.convert('RGBA')
                bg.paste(rgba, mask=rgba.split()[3])
                pages.append(bg)
            else:
                pages.append(im.convert('RGB'))

    first, rest = pages[0], pages[1:]
    first.save(output_path, 'PDF', resolution=150.0, save_all=True, append_images=rest)
    for pg in pages:
        pg.close()
    print(f'SUCCESS: {len(pages)} page(s)')
except Exception as e:
    print('ERROR:', str(e), file=sys.stderr)
    sys.exit(1)
`.trim();
}

function buildPythonCompressFallbackScript() {
  return `
import sys
input_path, output_path = sys.argv[1], sys.argv[2]
try:
    from pypdf import PdfReader, PdfWriter
    reader = PdfReader(input_path)
    if reader.is_encrypted:
        print('ERROR: PDF is password protected', file=sys.stderr)
        sys.exit(2)
    writer = PdfWriter()
    for page in reader.pages:
        page.compress_content_streams()
        writer.add_page(page)
    if reader.metadata:
        writer.add_metadata(reader.metadata)
    with open(output_path, 'wb') as f:
        writer.write(f)
    print('SUCCESS')
except Exception as e:
    print('ERROR:', str(e), file=sys.stderr)
    sys.exit(1)
`.trim();
}

function buildBankStatementScript() {
  return `
import sys, re
input_path, output_path = sys.argv[1], sys.argv[2]
pdf_password = (sys.argv[3] if len(sys.argv) > 3 else '').strip() or None
try:
    import pdfplumber
    import openpyxl
    from openpyxl.styles import Font, PatternFill, Alignment
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Transactions"
    header_font  = Font(bold=True, color="FFFFFF", size=11)
    header_fill  = PatternFill("solid", fgColor="4F46E5")
    alt_fill     = PatternFill("solid", fgColor="F3F4F6")
    center       = Alignment(horizontal="center", vertical="center")
    headers = ["Date", "Description / Narration", "Debit (Dr)", "Credit (Cr)", "Balance"]
    for col, h in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=h)
        cell.font   = header_font
        cell.fill   = header_fill
        cell.alignment = center
    ws.column_dimensions["A"].width = 14
    ws.column_dimensions["B"].width = 50
    ws.column_dimensions["C"].width = 14
    ws.column_dimensions["D"].width = 14
    ws.column_dimensions["E"].width = 16
    amount_pat = r'[\\d,]+\\.\\d{2}'
    date_pat   = r'\\d{1,2}[\\-/.]\\d{1,2}[\\-/.]\\d{2,4}|\\d{2,4}[\\-/.]\\d{1,2}[\\-/.]\\d{1,2}'
    rows_written = 0
    all_text_rows = []
    with pdfplumber.open(input_path, password=pdf_password) as pdf:
        for page in pdf.pages:
            tables = page.extract_tables()
            if tables:
                for table in tables:
                    for row in table:
                        if not row: continue
                        cleaned = [str(c).strip() if c else "" for c in row]
                        if any(kw in " ".join(cleaned).lower() for kw in ["date","narration","particulars","description","debit","credit","balance","dr","cr","transaction"]):
                            continue
                        if not any(cleaned): continue
                        date_val = ""
                        for cell in cleaned:
                            if re.search(date_pat, cell):
                                date_val = cell
                                break
                        if not date_val and rows_written > 0:
                            continue
                        amounts = [c for c in cleaned if re.match(r'^[\\d,]+\\.\\d{2}$', c.replace(" ",""))]
                        narration = ""
                        for cell in cleaned:
                            if cell and cell != date_val and not re.match(r'^[\\d,]+\\.\\d{2}$', cell.replace(" ","")):
                                narration = cell
                                break
                        debit  = amounts[0] if len(amounts) >= 3 else (amounts[0] if len(amounts) == 1 else "")
                        credit = amounts[1] if len(amounts) >= 3 else (amounts[1] if len(amounts) >= 2 else "")
                        balance= amounts[-1] if len(amounts) >= 1 else ""
                        if len(amounts) == 2:
                            debit, credit, balance = "", amounts[0], amounts[1]
                        row_num = rows_written + 2
                        ws.cell(row=row_num, column=1, value=date_val)
                        ws.cell(row=row_num, column=2, value=narration)
                        ws.cell(row=row_num, column=3, value=debit)
                        ws.cell(row=row_num, column=4, value=credit)
                        ws.cell(row=row_num, column=5, value=balance)
                        if rows_written % 2 == 1:
                            for col in range(1, 6):
                                ws.cell(row=row_num, column=col).fill = alt_fill
                        rows_written += 1
            else:
                text = page.extract_text() or ""
                for line in text.split("\\n"):
                    all_text_rows.append(line)
    if rows_written == 0 and all_text_rows:
        for line in all_text_rows:
            line = line.strip()
            if not line: continue
            date_match = re.search(date_pat, line)
            if not date_match: continue
            if any(kw in line.lower() for kw in ["date","narration","particulars","debit","credit","balance"]):
                continue
            date_val  = date_match.group()
            remainder = line[date_match.end():].strip()
            amounts   = re.findall(amount_pat, remainder)
            first_amt = re.search(amount_pat, remainder)
            narration = remainder[:first_amt.start()].strip() if first_amt else remainder
            debit   = amounts[0] if len(amounts) >= 3 else ""
            credit  = amounts[1] if len(amounts) >= 3 else (amounts[0] if len(amounts) == 2 else "")
            balance = amounts[-1] if amounts else ""
            row_num = rows_written + 2
            ws.cell(row=row_num, column=1, value=date_val)
            ws.cell(row=row_num, column=2, value=narration)
            ws.cell(row=row_num, column=3, value=debit)
            ws.cell(row=row_num, column=4, value=credit)
            ws.cell(row=row_num, column=5, value=balance)
            if rows_written % 2 == 1:
                for col in range(1, 6):
                    ws.cell(row=row_num, column=col).fill = alt_fill
            rows_written += 1
    ws.freeze_panes = "A2"
    if rows_written == 0:
        ws.cell(row=2, column=1, value="No transactions detected")
        ws.cell(row=2, column=2, value="Try a digital PDF from net banking instead of a scanned copy")
    wb.save(output_path)
    print(f'SUCCESS: {rows_written} transactions extracted')
except Exception as e:
    print('ERROR:', str(e), file=sys.stderr)
    sys.exit(1)
`.trim();
}

const MIME_MAP = {
  pdf:  'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  jpg:  'image/jpeg',
  txt:  'text/plain',
};

const INPUT_EXT = {
  'pdf-to-word':'pdf',
  'pdf-to-excel':'pdf',
  'pdf-to-ppt':'pdf',
  'pdf-to-jpg':'pdf',
  'pdf-to-txt':'pdf',
  'pdf-to-text':'pdf',
  'word-to-pdf':'docx',
  'excel-to-pdf':'xlsx',
  'ppt-to-pdf':'pptx',
  'jpg-to-pdf':'img',
  'png-to-pdf':'img',
  'image-to-pdf':'img',
  'compress-pdf':'pdf',
  'bank-statement-to-excel':'pdf',
};

const OUTPUT_EXT = {
  'pdf-to-word':'docx',
  'pdf-to-excel':'xlsx',
  'pdf-to-ppt':'pptx',
  'pdf-to-jpg':'jpg',
  'pdf-to-txt':'txt',
  'pdf-to-text':'txt',
  'word-to-pdf':'pdf',
  'excel-to-pdf':'pdf',
  'ppt-to-pdf':'pdf',
  'jpg-to-pdf':'pdf',
  'png-to-pdf':'pdf',
  'image-to-pdf':'pdf',
  'compress-pdf':'pdf',
  'bank-statement-to-excel':'xlsx',
};

const uploadMiddleware = upload.fields([
  { name: 'file', maxCount: 20 },
  { name: 'files', maxCount: 20 },
]);

app.post('/convert', uploadMiddleware, async (req, res) => {
  const { conversionType } = req.body;
  const uploadedFiles = [
    ...((req.files && req.files.file) || []),
    ...((req.files && req.files.files) || []),
  ];

  if (!uploadedFiles.length) return res.status(400).json({ error: 'No file uploaded' });
  if (!INPUT_EXT[conversionType]) return res.status(400).json({ error: `Unknown type: ${conversionType}` });

  const primaryFile = uploadedFiles[0];
  const expectedInExt = INPUT_EXT[conversionType];
  const outExt = OUTPUT_EXT[conversionType];
  const baseName = (primaryFile.originalname || 'file').replace(/\.[^.]+$/, '') || 'file';
  const jobDir = path.join(os.tmpdir(), `rk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(jobDir, { recursive: true });

  console.log(`\n=== ${conversionType} | ${uploadedFiles.length} file(s) | primary=${primaryFile.originalname} (${primaryFile.size} bytes) ===`);

  try {
    const originalExt = (path.extname(primaryFile.originalname || '') || `.${expectedInExt}`).toLowerCase().replace(/[^a-z0-9.]/g, '');
    const inputExt = expectedInExt === 'img'
      ? (originalExt.slice(1) || 'png')
      : (originalExt.slice(1) || expectedInExt);

    const inputPath = path.join(jobDir, `input.${inputExt}`);
    const outputPath = path.join(jobDir, `output.${outExt}`);
    fs.writeFileSync(inputPath, primaryFile.buffer);

    if (expectedInExt === 'pdf') {
      const header = primaryFile.buffer.slice(0, 5).toString('utf8');
      if (!header.startsWith('%PDF')) {
        throw createHttpError(422, 'Uploaded file is not a valid PDF.');
      }
    }

    if (conversionType === 'pdf-to-word') {
      const pyScript = path.join(jobDir, 'convert.py');
      fs.writeFileSync(pyScript, buildPythonPdfToWordScript());
      const { stderr } = await runFile(PYTHON_BIN, [pyScript, inputPath, outputPath]);
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
        if (stderr.toLowerCase().includes('password') || stderr.toLowerCase().includes('encrypted')) {
          throw createHttpError(422, 'PDF is password protected. Unlock it before converting.');
        }
        throw new Error('pdf2docx conversion failed: ' + (stderr || 'output empty'));
      }
      console.log('[pdf2docx ✅]', fs.statSync(outputPath).size, 'bytes');

    } else if (conversionType === 'pdf-to-excel') {
      const pyScript = path.join(jobDir, 'pdf_to_excel.py');
      fs.writeFileSync(pyScript, buildPythonPdfToExcelScript());
      const { stdout, stderr } = await runFile(PYTHON_BIN, [pyScript, inputPath, outputPath]);
      console.log('[pdf-to-excel]', stdout.trim() || stderr.trim());
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
        if (stderr.toLowerCase().includes('password') || stderr.toLowerCase().includes('encrypted')) {
          throw createHttpError(422, 'PDF is password protected. Unlock it before converting.');
        }
        throw new Error('PDF to Excel conversion failed: ' + (stderr || 'output empty'));
      }

    } else if (conversionType === 'bank-statement-to-excel') {
      const pyScript = path.join(jobDir, 'bank_convert.py');
      const pdfPassword = (req.body.pdfPassword || '').trim();
      fs.writeFileSync(pyScript, buildBankStatementScript());
      const { stdout, stderr } = await runFile(PYTHON_BIN, [pyScript, inputPath, outputPath, pdfPassword]);
      console.log('[bank-statement]', stdout.trim() || stderr.trim());
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
        const errMsg = stderr || '';
        if (errMsg.toLowerCase().includes('password') || errMsg.toLowerCase().includes('encrypted'))
          throw createHttpError(422, 'PDF is password protected. Please enter the correct password.');
        throw new Error('Bank statement extraction failed: ' + (errMsg || 'output empty'));
      }

    } else if (conversionType === 'pdf-to-txt' || conversionType === 'pdf-to-text') {
      const pyScript = path.join(jobDir, 'extract.py');
      fs.writeFileSync(pyScript, `
import sys
from pdfminer.high_level import extract_text
text = extract_text(sys.argv[1]) or ''
with open(sys.argv[2], 'w', encoding='utf-8') as f:
    f.write(text)
print('SUCCESS')`.trim());
      const { stderr } = await runFile(PYTHON_BIN, [pyScript, inputPath, outputPath]);
      if (!fs.existsSync(outputPath)) {
        if (stderr.toLowerCase().includes('password') || stderr.toLowerCase().includes('encrypted')) {
          throw createHttpError(422, 'PDF is password protected. Unlock it before converting.');
        }
        throw new Error('PDF to Text failed: ' + (stderr || 'output missing'));
      }

    } else if (conversionType === 'jpg-to-pdf' || conversionType === 'png-to-pdf' || conversionType === 'image-to-pdf') {
      const imagePaths = [];
      uploadedFiles.forEach((f, idx) => {
        const ext = (path.extname(f.originalname || '') || '.png').toLowerCase().replace(/[^a-z0-9.]/g, '') || '.png';
        const imgPath = path.join(jobDir, `img_${idx}${ext}`);
        fs.writeFileSync(imgPath, f.buffer);
        imagePaths.push(imgPath);
      });
      const pyScript = path.join(jobDir, 'img_to_pdf.py');
      fs.writeFileSync(pyScript, buildPythonImageToPdfScript());
      const { stderr } = await runFile(PYTHON_BIN, [pyScript, outputPath, ...imagePaths]);
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
        throw createHttpError(422, 'Image to PDF conversion failed. Please upload a valid JPG, PNG, or WEBP image. ' + (stderr || ''));
      }

    } else if (conversionType === 'compress-pdf') {
      const gsResult = await runFile('gs', [
        '-sDEVICE=pdfwrite',
        '-dCompatibilityLevel=1.4',
        '-dPDFSETTINGS=/ebook',
        '-dNOPAUSE',
        '-dQUIET',
        '-dBATCH',
        `-sOutputFile=${outputPath}`,
        inputPath,
      ]);

      if (gsResult.error || !fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
        // Fallback to pure Python pypdf compression if gs is unavailable or failed
        const pyScript = path.join(jobDir, 'compress_fallback.py');
        fs.writeFileSync(pyScript, buildPythonCompressFallbackScript());
        const pyRes = await runFile(PYTHON_BIN, [pyScript, inputPath, outputPath]);
        if (pyRes.error && pyRes.error.code === 2) {
          throw createHttpError(422, 'PDF is password protected. Unlock it before compressing.');
        }
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 100) {
          throw new Error('PDF compression failed: ' + (gsResult.stderr || pyRes.stderr || 'output empty'));
        }
      }

      // Never return a file larger than the original valid PDF
      const origSize = fs.statSync(inputPath).size;
      const compSize = fs.statSync(outputPath).size;
      if (compSize >= origSize) {
        fs.copyFileSync(inputPath, outputPath);
      }

    } else {
      const loProfile = path.join(jobDir, 'lo_profile');
      const { stderr } = await runFile('libreoffice', [
        `-env:UserInstallation=file://${loProfile}`,
        '--headless',
        '--norestore',
        '--convert-to',
        outExt,
        '--outdir',
        jobDir,
        inputPath,
      ]);
      const files = fs.readdirSync(jobDir);
      const inputBase = path.basename(inputPath);
      const found = files.find(f => f !== inputBase && f.endsWith('.' + outExt));
      if (!found) {
        throw new Error(`Conversion to ${outExt} failed` + (stderr ? `: ${stderr.trim()}` : ''));
      }
      fs.renameSync(path.join(jobDir, found), outputPath);
    }

    const resultBuffer   = fs.readFileSync(outputPath);
    const outputFilename = `${baseName}_converted.${outExt}`;
    res.setHeader('Content-Type', MIME_MAP[outExt] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${outputFilename}"`);
    res.setHeader('X-Output-Filename', outputFilename);
    res.send(resultBuffer);
    console.log(`[✅ DONE] ${outputFilename} — ${resultBuffer.length} bytes`);

  } catch (err) {
    console.error('[❌ FAILED]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch(e) {}
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`RakDocs v12.0 | Port: ${PORT}`);
  runFile(PYTHON_BIN, ['-c', "from pdf2docx import Converter; import pdfplumber, openpyxl, PIL, pypdf; print('Python stack ready ✅')"])
    .then(r => console.log('[Python]', r.stdout.trim() || r.stderr.trim()));
  runFile('gs', ['--version'])
    .then(r => console.log('[Ghostscript]', r.stdout.trim() || r.stderr.trim()));
});
