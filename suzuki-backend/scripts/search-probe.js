'use strict';

require('reflect-metadata');

const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');

const envPath = path.resolve(__dirname, '..', '.env');
const env = dotenv.parse(fs.readFileSync(envPath));
const databaseUrl = new URL(env.DATABASE_URL || '');

if (!['localhost', '127.0.0.1', '::1'].includes(databaseUrl.hostname)) {
  throw new Error('Refusing to run search probe against a non-local database.');
}

databaseUrl.searchParams.set('options', '-c default_transaction_read_only=on');
databaseUrl.searchParams.set('connection_limit', '1');
process.env.DATABASE_URL = databaseUrl.toString();
process.env.OPENAI_API_KEY = env.OPENAI_API_KEY || '';

const { ConfigService } = require('@nestjs/config');
const { PrismaService } = require('../src/prisma/prisma.service');
const { SynonymsService } = require('../src/synonyms/synonyms.service');
const { VehicleModelsService } = require('../src/constants/vehicle-models.service');
const { OpenAIService } = require('../src/chat/openai.service');
const { AdvancedSearchService } = require('../src/chat/advanced-search.service');

async function main() {
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    const synonyms = new SynonymsService(prisma);
    const vehicleModels = new VehicleModelsService(prisma);
    await Promise.all([synonyms.onModuleInit(), vehicleModels.onModuleInit()]);

    const openai = new OpenAIService(new ConfigService(process.env));
    openai.completeJson = async () => {
      throw new Error('External AI calls are disabled in this diagnostic.');
    };
    const search = new AdvancedSearchService(prisma, synonyms, vehicleModels, openai);
    const phrases = process.argv.slice(2);
    if (phrases.length === 0) {
      throw new Error('Pass phrases, e.g. "capot moteur" "capot" "pare brise".');
    }

    for (const phrase of phrases) {
      const { results, constraint } = await search.searchPartsDetailed(phrase);
      console.log(`\n=== "${phrase}" -> ${results.length} result(s)`);
      if (constraint?.applied) {
        console.log(
          `    gate: part="${constraint.requestedPart ?? '-'}" identity=${constraint.identityMode} kept=${constraint.kept}`,
        );
      }
      for (const result of results.slice(0, 8)) {
        console.log(
          `  ${String(result.score).padStart(7)}  ${String(result.reference).padEnd(18)} ${result.displayName}`,
        );
      }
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
