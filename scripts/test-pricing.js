// 离线校验计价逻辑
// 计价错一分钱就是真金白银的事故，所以这部分必须有可重复运行的断言
// 运行：node scripts/test-pricing.js

const assert = require('assert')
const path = require('path')
const Module = require('module')

/* ---------- 用假的 wx-server-sdk 把云函数「离地」跑起来 ---------- */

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
          collection() {
            return {
              where() {
                return this
              },
              limit() {
                return this
              },
              doc() {
                return this
              },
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

const { _internal } = require(path.join(__dirname, '..', 'cloudfunctions', 'pricing', 'index.js'))
const { calcQuote, haversine, inRange, findCity, normPoint, validPoint } = _internal

/* ---------- 测试框架 ---------- */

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

function eq(actual, expected, label) {
  assert.strictEqual(actual, expected, `${label || ''} 期望 ${expected}，实际 ${actual}`)
}

/* ---------- 基准计价规则（与 init 种子一致） ---------- */

const RULE = {
  basePrice: 500,
  freeKm: 3,
  perKm: 150,
  freeKg: 2,
  perKg: 100,
  nightSurcharge: 300,
  peakSurcharge: 200,
  minPrice: 500,
  serviceRate: 0.1,
  maxDistance: 10000
}

console.log('\n[1] 球面距离')
t('天安门 -> 国贸 约 5.4 km', () => {
  const d = haversine({ lng: 116.3975, lat: 39.9087 }, { lng: 116.4611, lat: 39.9087 })
  assert.ok(d > 5300 && d < 5600, '实际 ' + d + ' m，超出 5300~5600 区间')
})
t('同一点距离为 0', () => {
  eq(haversine({ lng: 121.5, lat: 31.2 }, { lng: 121.5, lat: 31.2 }), 0)
})

console.log('\n[2] 起步价与超里程')
t('3 km 内 1 kg -> 500', () => {
  eq(calcQuote(RULE, 3000, 1, 10).total, 500)
})
t('5 km 1 kg -> 500 + 2km*150 = 800', () => {
  eq(calcQuote(RULE, 5000, 1, 10).total, 800)
})
t('10 km 1 kg -> 500 + 7km*150 = 1550', () => {
  eq(calcQuote(RULE, 10000, 1, 10).total, 1550)
})
t('500 m 1 kg -> 走起步价 500', () => {
  eq(calcQuote(RULE, 500, 1, 10).total, 500)
})

console.log('\n[3] 超重')
t('3 km 5 kg -> 500 + 3kg*100 = 800', () => {
  eq(calcQuote(RULE, 3000, 5, 10).total, 800)
})
t('5 km 5 kg -> 500 + 300 + 300 = 1100', () => {
  eq(calcQuote(RULE, 5000, 5, 10).total, 1100)
})
t('2 kg 正好在免费额度内', () => {
  eq(calcQuote(RULE, 3000, 2, 10).total, 500)
})

console.log('\n[4] 时段附加')
t('23 点加夜间费 -> 800', () => {
  eq(calcQuote(RULE, 1000, 1, 23).total, 800)
})
t('5 点仍算夜间 -> 800', () => {
  eq(calcQuote(RULE, 1000, 1, 5).total, 800)
})
t('12 点加高峰费 -> 700', () => {
  eq(calcQuote(RULE, 1000, 1, 12).total, 700)
})
t('18 点加高峰费 -> 700', () => {
  eq(calcQuote(RULE, 1000, 1, 18).total, 700)
})
t('10 点不加任何附加 -> 500', () => {
  eq(calcQuote(RULE, 1000, 1, 10).total, 500)
})
t('夜间不与高峰重复叠加', () => {
  const r = calcQuote(RULE, 1000, 1, 23)
  const labels = r.lines.map((l) => l.label).join(',')
  assert.ok(labels.indexOf('高峰') < 0, '23 点不应出现高峰费：' + labels)
})

console.log('\n[5] 最低消费与服务费')
t('底价低于 minPrice 时补足并单独列项', () => {
  const r = calcQuote(Object.assign({}, RULE, { basePrice: 300 }), 500, 1, 10)
  eq(r.total, 500)
  assert.ok(
    r.lines.some((l) => l.label.indexOf('最低消费') >= 0),
    '应出现「最低消费补足」明细'
  )
})
t('服务费 = 总价 * 10%，骑手收入为差额', () => {
  const r = calcQuote(RULE, 5000, 5, 10)
  eq(r.total, 1100)
  eq(r.serviceFee, 110)
  eq(r.riderIncome, 990)
})
t('明细求和必须等于总价', () => {
  ;[500, 3000, 5000, 10000].forEach((d) => {
    ;[1, 2, 5, 12].forEach((w) => {
      ;[9, 12, 23].forEach((h) => {
        const r = calcQuote(RULE, d, w, h)
        const sum = r.lines.reduce((s, l) => s + l.amount, 0)
        eq(sum, r.total, `distance=${d} weight=${w} hour=${h} 明细求和`)
      })
    })
  })
})

console.log('\n[6] 时段区间')
t('[22,6] 跨零点判断正确', () => {
  eq(inRange(23, [22, 6]), true)
  eq(inRange(3, [22, 6]), true)
  eq(inRange(12, [22, 6]), false)
  eq(inRange(6, [22, 6]), false)
  eq(inRange(22, [22, 6]), true)
})
t('[11,13] 普通区间判断正确', () => {
  eq(inRange(11, [11, 13]), true)
  eq(inRange(12.5, [11, 13]), true)
  eq(inRange(13, [11, 13]), false)
  eq(inRange(10.9, [11, 13]), false)
})

console.log('\n[7] 坐标规整')
t('兼容 chooseLocation 的 longitude/latitude', () => {
  const p = normPoint({ longitude: 116.4, latitude: 39.9 })
  eq(p.lng, 116.4)
  eq(p.lat, 39.9)
})
t('兼容数据库 Geo.Point', () => {
  const p = normPoint({ type: 'Point', coordinates: [116.4, 39.9] })
  eq(p.lng, 116.4)
  eq(p.lat, 39.9)
})
t('非法坐标被拒', () => {
  eq(validPoint({ lng: 200, lat: 39.9 }), false)
  eq(validPoint({ lng: 116.4, lat: 99 }), false)
  eq(validPoint(null), false)
  eq(validPoint({ lng: 116.4, lat: 39.9 }), true)
})

console.log('\n[8] 城市匹配')
t('落在覆盖半径内命中，半径外不命中', () => {
  const cities = [
    {
      adcode: '110105',
      name: '北京市朝阳区',
      status: 'open',
      center: { type: 'Point', coordinates: [116.4864, 39.9482] },
      coverRadius: 30000
    }
  ]
  const inside = findCity(cities, { lng: 116.45, lat: 39.92 })
  assert.ok(inside && inside.city.adcode === '110105', '附近点应命中')

  const outside = findCity(cities, { lng: 121.5447, lat: 31.2216 })
  eq(outside, null, '上海点不应命中北京')
})
t('多城市时取最近的一个', () => {
  const cities = [
    {
      adcode: 'A',
      status: 'open',
      center: { type: 'Point', coordinates: [116.4, 39.9] },
      coverRadius: 50000
    },
    {
      adcode: 'B',
      status: 'open',
      center: { type: 'Point', coordinates: [116.5, 39.9] },
      coverRadius: 50000
    }
  ]
  const hit = findCity(cities, { lng: 116.48, lat: 39.9 })
  eq(hit.city.adcode, 'B')
})

/* ---------- 汇总 ---------- */

Module._load = originalLoad

console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`)
if (fail > 0) process.exit(1)
