// 离线校验订单出参序列化
// 起因：从 db.Geo.Point 嵌在子对象里读 .coordinates 导致详情页白屏崩溃
// 运行：node scripts/test-order.js

const assert = require('assert')
const path = require('path')
const Module = require('module')

const originalLoad = Module._load

Module._load = function (request) {
  if (request === 'wx-server-sdk') {
    return {
      init() {},
      DYNAMIC_CURRENT_ENV: 'fake-env',
      database() {
        return {
          Geo: { Point: (lng, lat) => ({ type: 'Point', coordinates: [lng, lat] }) },
          serverDate: () => new Date(),
          command: {},
          collection() {
            return {
              where() {
                return this
              },
              limit() {
                return this
              },
              orderBy() {
                return this
              },
              skip() {
                return this
              },
              doc() {
                return this
              },
              add: async () => ({ _id: 'fake' }),
              get: async () => ({ data: [] })
            }
          }
        }
      },
      getWXContext: () => ({ OPENID: 'test-openid' }),
      callFunction: async () => ({ result: { code: 0, data: {} } })
    }
  }
  return originalLoad.apply(this, arguments)
}

const { _internal } = require(path.join(__dirname, '..', 'cloudfunctions', 'order', 'index.js'))
const { serializeOrder, pointOf, normAddress, genOrderNo } = _internal

let pass = 0
let fail = 0

function t(name, fn) {
  try {
    fn()
    pass += 1
    console.log('  ✓ ' + name)
  } catch (e) {
    fail += 1
    console.log('  ✗ ' + name)
    console.log('      ' + e.message)
  }
}

function eq(a, b, label) {
  assert.strictEqual(a, b, `${label || ''} 期望 ${b}，实际 ${a}`)
}

console.log('\n[1] 坐标提取（这是上次崩溃的地方）')

t('纯数值 lng/lat 直接取用', () => {
  const p = pointOf({ name: 'A', lng: 116.4, lat: 39.9 }, null)
  eq(p.lng, 116.4)
  eq(p.lat, 39.9)
})

t('老数据的 location 是空对象时不崩溃，退化为 0,0', () => {
  const p = pointOf({ name: 'A', location: {} }, null)
  eq(p.lng, 0)
  eq(p.lat, 0)
})

t('老数据 location 里带 coordinates 时能读出来', () => {
  const p = pointOf({ location: { type: 'Point', coordinates: [121.5, 31.2] } }, null)
  eq(p.lng, 121.5)
  eq(p.lat, 31.2)
})

t('没有 from 时回落到顶层 fromGeo', () => {
  const p = pointOf(null, { type: 'Point', coordinates: [113.9, 22.5] })
  eq(p.lng, 113.9)
  eq(p.lat, 22.5)
})

t('什么都没有也不抛错', () => {
  const p = pointOf(null, null)
  eq(p.lng, 0)
  eq(p.lat, 0)
})

console.log('\n[2] 订单出参')

const DOC = {
  _id: 'ord-1',
  orderNo: 'PT261110103045AB12',
  type: 'send',
  status: 'unpaid',
  fundStatus: 'unpaid',
  from: { name: 'A 座', address: '望京 SOHO', lng: 116.4, lat: 39.9 },
  to: { name: 'B 座', address: '国贸三期', lng: 116.5, lat: 39.9 },
  fromGeo: { type: 'Point', coordinates: [116.4, 39.9] },
  toGeo: { type: 'Point', coordinates: [116.5, 39.9] },
  distance: 8500,
  weight: 1,
  amount: 1325,
  serviceFee: 132,
  riderIncome: 1193,
  priceLines: [{ label: '起步价（含 3 km）', amount: 500 }],
  contactPhone: '13800138000',
  createdAt: new Date('2026-11-10T02:00:00Z')
}

t('正常文档序列化后地址与金额正确', () => {
  const r = serializeOrder(DOC, true)
  eq(r.from.lng, 116.4)
  eq(r.to.lng, 116.5)
  eq(r.amount, 1325)
  eq(r.contactPhone, '13800138000', '本人可见完整手机号')
})

t('非本人看到的是脱敏手机号', () => {
  const r = serializeOrder(DOC, false)
  eq(r.contactPhone, '138****8000')
})

t('Date 转成毫秒时间戳', () => {
  const r = serializeOrder(DOC, true)
  eq(r.createdAt, Date.parse('2026-11-10T02:00:00Z'))
})

t('缺字段的脏数据也不会崩', () => {
  const r = serializeOrder({ _id: 'x' }, true)
  eq(r.from.lng, 0)
  eq(r.to.lng, 0)
  eq(r.amount, 0)
  eq(r.createdAt, 0)
})

console.log('\n[3] 入参地址校验')

t('chooseLocation 的原始字段能转成标准地址', () => {
  const a = normAddress({
    name: '国贸',
    address: '建国门外大街 1 号',
    longitude: 116.4611,
    latitude: 39.9087
  })
  eq(a.lng, 116.4611)
  eq(a.lat, 39.9087)
  eq(a.name, '国贸')
})

t('缺坐标的地址返回 null', () => {
  eq(normAddress({ name: '没有坐标' }), null)
  eq(normAddress(null), null)
})

t('超长文本被截断', () => {
  const a = normAddress({ name: 'A'.repeat(100), address: 'B'.repeat(300), lng: 1, lat: 1 })
  eq(a.name.length, 60)
  eq(a.address.length, 120)
})

console.log('\n[4] 订单号')

t('格式为 PT + 12 位时间 + 4 位随机，共 18 位', () => {
  const no = genOrderNo()
  eq(no.length, 18, '长度')
  assert.ok(/^PT\d{12}[0-9A-Z]{4}$/.test(no), '格式不符：' + no)
})

t('连续生成不重复', () => {
  const set = new Set()
  for (let i = 0; i < 500; i += 1) set.add(genOrderNo())
  assert.ok(set.size > 400, '500 次生成只出现 ' + set.size + ' 个不同值')
})

Module._load = originalLoad

console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`)
if (fail > 0) process.exit(1)
