// READ-ONLY: SELECT + lexical search; no catalog data is written.
// Usage from suzuki-backend:
//   $env:SYNC_ENABLED='false'
//   node -r ts-node/register -r tsconfig-paths/register scripts\catalog-selftest.js 300 catalog-selftest-output.txt
// args: [sampleSize=300] [outFile]
const fs = require('node:fs');
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../src/app.module');
const { AdvancedSearchService } = require('../src/chat/advanced-search.service');
const { PrismaService } = require('../src/prisma/prisma.service');
const { tokenizeName, isPositionToken, getCoreTokens, compactKey } = require('../src/chat/part-constraints');

const key = (text) => compactKey(tokenizeName(String(text ?? '')));
const headKey = (name) => compactKey(getCoreTokens({ designation2: name }) ?? tokenizeName(name));
const nameOf = (row) => String(row.displayName ?? row.designation2 ?? row.designation ?? '');

(async () => {
  const sample = Number(process.argv[2] ?? 300);
  const outFile = process.argv[3] ?? 'catalog-selftest-output.txt';
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const prisma = app.get(PrismaService);
    const search = app.get(AdvancedSearchService);

    // Keep this catalog baseline local and lexical; don't call the AI segmentation fallback.
    search.aiSegmentationDisabledUntil = Number.MAX_SAFE_INTEGER;

    const rows = await prisma.$queryRaw`
      SELECT DISTINCT designation_2 FROM parts
      WHERE designation_2 IS NOT NULL AND LENGTH(TRIM(designation_2)) >= 4
      ORDER BY 1`;
    const step = Math.max(1, Math.floor(rows.length / sample));
    const targets = rows
      .filter((_, index) => index % step === 0)
      .map((row) => String(row.designation_2).trim());

    const failures = [];
    let exactOk = 0;
    let familyOk = 0;
    let familyRun = 0;
    let errors = 0;

    for (const [index, target] of targets.entries()) {
      try {
        const exact = (await search.searchPartsDetailed(target)).results.slice(0, 3).map(nameOf);
        if (exact.some((name) => key(name) === key(target))) exactOk++;
        else failures.push({ mode: 'EXACT', phrase: target, top: exact });

        const bare = tokenizeName(target).filter((token) => !isPositionToken(token)).join(' ');
        if (bare && bare !== tokenizeName(target).join(' ')) {
          familyRun++;
          const family = (await search.searchPartsDetailed(bare)).results.slice(0, 1).map(nameOf);
          if (family.length > 0 && headKey(family[0]) === headKey(target)) familyOk++;
          else failures.push({ mode: 'FAMILY', phrase: bare, expected: target, top: family });
        }
      } catch (error) {
        errors++;
        failures.push({ mode: 'ERROR', phrase: target, top: [String(error?.message ?? error)] });
      }
      if ((index + 1) % 50 === 0) console.error(`... ${index + 1}/${targets.length}`);
    }

    const lines = [
      `designations tested: ${targets.length} (of ${rows.length} distinct)`,
      `EXACT  name -> same part in top 3 : ${exactOk}/${targets.length}`,
      `FAMILY name without position -> same family on top : ${familyOk}/${familyRun}`,
      `errors: ${errors}`,
      '',
      ...failures.slice(0, 120).map((failure) =>
        `[${failure.mode}] "${failure.phrase}"${failure.expected ? ` (expected ${failure.expected})` : ''} -> ${failure.top.join(' | ') || '(nothing)'}`,
      ),
    ];
    fs.writeFileSync(outFile, lines.join('\n'), 'utf8');
    console.log(lines.slice(0, 5).join('\n'));
    console.log(`details: ${outFile}`);
  } finally {
    await app.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
