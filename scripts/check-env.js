/* 环境自检：npm run check */
const fs = require('fs')
const path = require('path')
const { execSync } = require('child_process')

const root = path.resolve(__dirname, '..')
const rows = []

function add(name, fn, okText) {
  try {
    const detail = fn()
    rows.push({ name, ok: true, detail: okText || String(detail) })
  } catch (e) {
    rows.push({ name, ok: false, detail: e.message })
  }
}

function pkgVersion(p) {
  return JSON.parse(fs.readFileSync(path.join(root, 'node_modules', p, 'package.json'), 'utf8')).version
}

add('Node.js', () => process.version)
add('npm', () => execSync('npm -v', { encoding: 'utf8' }).trim())
add('npm registry', () => execSync('npm config get registry', { encoding: 'utf8' }).trim())

add('wx-server-sdk', () => {
  const cloud = require('wx-server-sdk')
  if (typeof cloud.init !== 'function') throw new Error('init 不是函数')
  if (!cloud.DYNAMIC_CURRENT_ENV) throw new Error('缺少 DYNAMIC_CURRENT_ENV')
  return pkgVersion('wx-server-sdk')
})

add('dayjs', () => {
  const dayjs = require('dayjs')
  const s = dayjs('2026-11-10T09:00:00').format('YYYY-MM-DD HH:mm')
  if (s !== '2026-11-10 09:00') throw new Error('格式化结果异常: ' + s)
  return pkgVersion('dayjs')
})

add('ip2region', () => {
  const mod = require('ip2region')
  const IP2Region = mod.default || mod
  const q = new IP2Region({ disableIpv6: true })
  const r = q.search('114.114.114.114')
  if (!r || !r.province) throw new Error('查询无结果')
  return `${pkgVersion('ip2region')} · 114.114.114.114 → ${r.province}${r.city}`
})

add('项目结构', () => {
  const must = [
    'project.config.json',
    'miniprogram/app.js',
    'miniprogram/app.json',
    'miniprogram/pages/index/index.wxml',
    'cloudfunctions/login/index.js',
    'cloudfunctions/geo/index.js',
    'cloudfunctions/order/index.js',
    'cloudfunctions/wallet/index.js'
  ]
  const miss = must.filter((f) => !fs.existsSync(path.join(root, f)))
  if (miss.length) throw new Error('缺少: ' + miss.join(', '))
  return `${must.length} 个关键文件齐备`
})

add('AppID 配置', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'project.config.json'), 'utf8'))
  if (cfg.appid === 'touristappid') throw new Error('仍是 touristappid，需换成你的小程序 AppID')
  return cfg.appid
})

add('云环境 ID', () => {
  const app = fs.readFileSync(path.join(root, 'miniprogram/app.js'), 'utf8')
  const m = app.match(/ENV_ID\s*=\s*'([^']+)'/)
  if (!m) throw new Error('未找到 ENV_ID')
  if (m[1].includes('xxxx')) throw new Error('仍是占位值: ' + m[1])
  return m[1]
})

const w = Math.max(...rows.map((r) => r.name.length)) + 2
console.log('\n运行环境自检\n' + '-'.repeat(58))
for (const r of rows) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(w)}${r.detail}`)
}
console.log('-'.repeat(58))
const failed = rows.filter((r) => !r.ok).length
console.log(`${rows.length - failed} 项通过，${failed} 项待处理\n`)
process.exit(failed ? 1 : 0)
