import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ciPath = resolve(root, '.github/workflows/ci.yml');

test('XW-503 CI 配置：触发分支、Node 22、执行 check 与 test、无 secrets 且无部署步骤', () => {
  assert.equal(existsSync(ciPath), true, '缺少 .github/workflows/ci.yml');
  const yml = readFileSync(ciPath, 'utf8');

  assert.match(yml, /\bpush:\s*\n\s+branches:\s*\n\s+-\s*XCXxunwei\b/);
  assert.match(yml, /\bpull_request:/);
  assert.match(yml, /node-version:\s*['"]?22['"]?/);
  assert.match(yml, /run:\s*npm run check\b/);
  assert.match(yml, /run:\s*npm test\b/);

  // 无 secrets、无部署步骤
  assert.doesNotMatch(yml, /\$\{\{\s*secrets\./i);
  assert.doesNotMatch(yml, /\bdeploy\b/i);
});
