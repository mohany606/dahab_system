const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

if (process.platform !== 'win32') {
  console.log('Windows spool completion: skipped (Windows C# compiler required)');
} else {
  const file = path.join(__dirname, '../main/printers/windows-spool-source.ts');
  let source = fs.readFileSync(file, 'utf8').split('`')[1];
  const bodies = {
    OpenPrinter: 'phPrinter = new IntPtr(1); return true;',
    ClosePrinter: 'return true;',
    GetPrinter: 'pcbNeeded = 0; return true;',
    StartDocPrinter: 'return 17;',
    EndDocPrinter: 'Ends++; return FinishDoc;',
    StartPagePrinter: 'return true;',
    EndPagePrinter: 'return FinishPage;',
    WritePrinter: 'Writes++; dwWritten = dwCount; return WriteOk;',
  };
  let replaced = 0;
  source = source.replace(
    /\[DllImport\([^\n]+\)\]\s*private static extern (bool|uint) (\w+)\(([^;]+)\);/g,
    (_, type, name, parameters) => {
      assert.ok(bodies[name], `Unexpected native binding: ${name}`);
      replaced++;
      return `private static ${type} ${name}(${parameters}) { ${bodies[name]} }`;
    },
  );
  assert.equal(replaced, 8);
  assert.ok(!source.includes('DllImport'), 'No physical Windows API binding may remain');
  source = source.replace(
    'public static class FloRawPrinter {',
    `public static class FloRawPrinter {
    public static bool FinishDoc = true, FinishPage = true, WriteOk = true;
    public static int Writes = 0, Ends = 0;`,
  );
  const script = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${source}
'@
$results = @()
foreach ($scenario in @('success','page','document','write')) {
  [FloRawPrinter]::FinishPage = $scenario -ne 'page'
  [FloRawPrinter]::FinishDoc = $scenario -ne 'document'
  [FloRawPrinter]::WriteOk = $scenario -ne 'write'
  [FloRawPrinter]::Writes = 0
  [FloRawPrinter]::Ends = 0
  $job = $null; $failure = $null
  try { $job = [FloRawPrinter]::SendRaw('FAKE ONLY', [byte[]](1,2,3)) }
  catch { $failure = $_.Exception.Message }
  $results += @{ scenario=$scenario; job=$job; failure=$failure; writes=[FloRawPrinter]::Writes; ends=[FloRawPrinter]::Ends }
}
ConvertTo-Json -Compress -InputObject $results
`;
  const result = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { encoding: 'utf8', timeout: 30000, windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const rows = JSON.parse(result.stdout.trim());
  for (const row of rows) {
    assert.equal(row.writes, 1, `${row.scenario}: no duplicate writes`);
    assert.equal(row.ends, 1, `${row.scenario}: document finalized once`);
    if (row.scenario === 'success') assert.equal(row.job, 17);
    else {
      assert.equal(row.job, null, `${row.scenario}: failure cannot return accepted job`);
      assert.match(
        row.failure,
        new RegExp(
          { page: 'EndPagePrinter', document: 'EndDocPrinter', write: 'WritePrinter' }[
            row.scenario
          ],
        ),
      );
    }
  }
  console.log('Windows spool completion: 4/4 mocked scenarios passed, 0 failed');
}
