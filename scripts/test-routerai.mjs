// Минимальная проверка тестового эндпоинта RouterAI (https://routerai.ru/api/v1).
// Бюджет очень ограничен: этот скрипт делает ТОЛЬКО бесплатные вызовы
// (список моделей + проверка ключа) и один короткий запрос с малым max_tokens.
// Ключ берётся из app/.env.local (ROUTERAI_API_KEY).
// Запуск: node scripts/test-routerai.mjs [modelId]
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const providers = require('../src/main/ai/providers.js');

const BASE = 'https://routerai.ru/api/v1';
const here = path.dirname(fileURLToPath(import.meta.url));

function loadKey() {
  if (process.env.ROUTERAI_API_KEY) return process.env.ROUTERAI_API_KEY.trim();
  try {
    const env = readFileSync(path.join(here, '..', '.env.local'), 'utf8');
    const m = env.match(/^\s*ROUTERAI_API_KEY\s*=\s*(.+)\s*$/m);
    if (m) return m[1].trim();
  } catch {
    /* нет файла — вернём '' */
  }
  return '';
}

const key = loadKey();
const modelArg = process.argv[2] || '';

console.log('== Список моделей (бесплатно) ==');
let models = [];
try {
  models = await providers.listOpenRouterModels({ baseUrl: BASE });
  console.log(`Моделей получено: ${models.length}`);
  for (const m of models.slice(0, 40)) {
    console.log(` - ${m.id}  ctx=${m.contextLength ?? '?'}  $${m.promptPrice ?? '?'}/$${m.completionPrice ?? '?'}`);
  }
} catch (e) {
  console.log('Не удалось получить список моделей:', e.message);
}

console.log('\n== Проверка ключа (бесплатно) ==');
if (!key) {
  console.log('Ключ не найден (ROUTERAI_API_KEY / .env.local).');
} else {
  const r = await providers.checkOpenRouterKey({ apiKey: key, baseUrl: BASE });
  console.log('Результат:', JSON.stringify(r));
}

// Один короткий запрос — только если явно передан modelId (экономим бюджет).
if (modelArg && key) {
  console.log(`\n== Короткий запрос к модели ${modelArg} (max_tokens=32) ==`);
  let out = '';
  const res = await providers.chatStream(
    {
      provider: 'openrouter',
      apiKey: key,
      baseUrl: BASE,
      model: modelArg,
      messages: [{ role: 'user', content: 'Скажи одним словом: готов' }],
      maxTokens: 32,
      temperature: 0
    },
    (chunk) => {
      out += chunk;
    }
  );
  console.log('Ответ:', JSON.stringify(out));
  console.log('usage:', JSON.stringify(res.usage), 'stop:', res.stopReason);
} else if (modelArg && !key) {
  console.log('\nМодель передана, но ключ не найден — запрос пропущен.');
}