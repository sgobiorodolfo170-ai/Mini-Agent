// 构建/打包产物清理：只允许删除项目根下的已知生成目录，避免误删源码或用户文件。
// 用法：
//   node scripts/clean.js out dist-app
//   node scripts/clean.js --dry-run out dist-app
const fs = require('node:fs')
const path = require('node:path')

const ROOT = process.cwd()
const ALLOWED = new Set(['out', 'dist-app'])
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const targets = args.filter((arg) => arg !== '--dry-run')

if (!targets.length) {
  console.error(`[clean] 需要指定要清理的目录：${[...ALLOWED].join(', ')}`)
  process.exit(1)
}

for (const target of targets) {
  const resolved = path.resolve(ROOT, target)
  const relative = path.relative(ROOT, resolved)
  if (!ALLOWED.has(relative) || relative.startsWith('..') || path.isAbsolute(relative)) {
    console.error(`[clean] 拒绝清理非构建产物目录：${target}`)
    process.exit(1)
  }
  if (!fs.existsSync(resolved)) {
    console.log(`[clean] 已干净：${relative}`)
    continue
  }
  if (dryRun) {
    console.log(`[clean] 将删除：${relative}`)
    continue
  }
  fs.rmSync(resolved, { recursive: true, force: true })
  console.log(`[clean] 已删除：${relative}`)
}
