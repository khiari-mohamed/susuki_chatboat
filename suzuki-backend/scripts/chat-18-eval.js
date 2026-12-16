'use strict';

require('reflect-metadata');

const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');

const envPath = path.resolve(__dirname, '..', '.env');
const env = dotenv.parse(fs.readFileSync(envPath));
const databaseUrl = new URL(env.DATABASE_URL || '');
if (!['localhost', '127.0.0.1', '::1'].includes(databaseUrl.hostname)) {
  throw new Error('Refusing non-local database');
}
databaseUrl.searchParams.set('options', '-c default_transaction_read_only=on');
databaseUrl.searchParams.set('connection_limit', '1');
process.env.DATABASE_URL = databaseUrl.toString();
process.env.OPENAI_API_KEY = env.OPENAI_API_KEY || '';
process.env.UNKNOWN_WORD_RESOLVER_MODE = 'off';
process.env.SEARCH_PARTIAL_POLICY = 'block';

const { ConfigService } = require('@nestjs/config');
const { PrismaService } = require('../src/prisma/prisma.service');
const { SynonymsService } = require('../src/synonyms/synonyms.service');
const { VehicleModelsService } = require('../src/constants/vehicle-models.service');
const { OpenAIService } = require('../src/chat/openai.service');
const { AdvancedSearchService } = require('../src/chat/advanced-search.service');

const cases = [
  [1, 'filtre climatiseur', 'FILTRE HABITACLE'],
  [2, 'cache antibrouillard', 'CACHE ANTIBROUILLARD'],
  [3, 'radiateur', 'RADIATEUR'],
  [4, 'traverse', 'TRAVERSE'],
  [5, 'porte de coffre', 'MALLE'],
  [6, 'antibrouillard', 'ANTIBROUILLARD'],
  [7, 'galet tendeur', 'POULIE TENDEUR'],
  [8, 'hayon', 'MALLE'],
  [9, 'COTE DE CAISSE DR', 'BAS DE CAISSE'],
  [10, 'barre stabilisatrice', 'BARRE STABILISATRICE'],
  [11, 'ciel de toit', 'REVETEMENT DE TOIT'],
  [12, 'PLAGE INF', null],
  [13, 'TETON RADIATEUR SUP + INF', 'SUPPORT RADIATEUR'],
  [14, 'CACHE PLAGE', null],
  [15, 'Clignoteur', 'CLIGNOTANT'],
  [16, 'Swiglas', 'ESSUIE GLACE'],
  [16, 'Moutour', null],
  [17, 'lembrayage', 'EMBRAYAGE'],
  [18, 'barbriz', 'PARE BRISE'],
];

(async () => {
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    const synonyms = new SynonymsService(prisma);
    const vehicles = new VehicleModelsService(prisma);
    await Promise.all([synonyms.onModuleInit(), vehicles.onModuleInit()]);
    const openai = new OpenAIService(new ConfigService(process.env));
    openai.completeJson = async () => {
      throw new Error('External AI calls disabled');
    };
    const search = new AdvancedSearchService(prisma, synonyms, vehicles, openai);

    let passed = 0;
    for (const [slide, phrase, expected] of cases) {
      const result = await search.searchPartsDetailed(phrase);
      const names = result.results.map((item) => item.displayName);
      const matched = expected
        ? names.some((name) => String(name).toUpperCase().replace(/[-]/g, ' ').includes(expected))
        : result.results.length === 0;
      if (matched) passed++;
      console.log(
        `${slide}\t${phrase}\t${matched ? 'PASS' : 'FAIL'}\t` +
        `${expected ?? '0 results'}\t${names.slice(0, 3).join(' | ') || '(none)'}`,
      );
    }
    console.log(`SUMMARY\t${passed}/${cases.length} passed`);
  } finally {
    await prisma.$disconnect();
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
