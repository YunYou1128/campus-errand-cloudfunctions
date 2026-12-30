// 离线校验「体验版」相关的两处服务端改动：
//   1. 坐标没有对应城市时自动开一个体验服务区（否则外地用户体验版直接不能用）
//   2. 测试币自助领取的累计上限（前端隐藏只是看不见，服务端才是闸门）
// 运行：node scripts/test-trial.js

const assert = require('assert')
const path = require('path')
const Module = require('module')
const { createDB } = require('./lib/fake-db')

const db = createDB()

/* ---------- 打桩 wx-server-sdk ---------- */

const originalLoad = Module._load

Module._load = function (request) {
  if (request === 'wx-server-sdk') {
    return {
      init() {},
      DYNAMIC_CURRENT_ENV: 'fake-env',
      database: () => db,
      getWXContext: () => ({ OPENID: 'u1' }),
      callFunction: async () => ({ result: { code: 0, data: {} } })
    }
  }
  return originalLoad.apply(this, arguments)
}

const pricing = require(path.join(__dirname, '..', 'cloudfunctions', 'pricing', 'index.js'))
const wallet = require(path.join(__dirname, '..', 'cloudfunctions', 'wallet', 'index.js'))

/* ---------- 测试框架 ---------- */

let pass = 0
let fail = 0

function eq(a, b, label) {
  assert.strictEqual(a, b, `${label || ''} 期望 ${b}，实际 ${a}`)
}

function ok(v, label) {
  assert.ok(v, label || '断言失败')
}

function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass += 1
      console.log('  ✓ ' + name)
    })
    .catch((e) => {
      fail += 1
      console.log('  ✗ ' + name)
      console.log('      ' + e.message)
    })
}

/* ---------- 夹具 ---------- */

// 北京朝阳，种子数据里的城市
const BEIJING = { lng: 116.4815, lat: 39.9219 }
// 成都，不在任何种子城市覆盖范围内
const CHENGDU = { lng: 104.0665, lat: 30.5723 }

function cityDoc(over) {
  return Object.assign(
    {
      _id: '110105',
      adcode: '110105',
      name: '朝阳区',
      province: '北京',
      status: 'open',
      center: { type: 'Point', coordinates: [116.4815, 39.9219] },
      defaultRadius: 3000,
      coverRadius: 30000,
      pricingKey: 'default'
    },
    over || {}
  )
}

function walletDoc(over) {
  return Object.assign(
    { _id: 'u1', available: 10000, frozen: 0, income: 0, testGranted: 0, version: 0 },
    over || {}
  )
}

function reset(patch) {
  const p = patch || {}
  db.reset({
    cities: p.cities === undefined ? [] : p.cities,
    wallets: p.wallets === undefined ? [walletDoc()] : p.wallets,
    wallet_logs: p.logs || [],
    orders: [],
    order_logs: [],
    pricing_rules: []
  })
}

function cities() {
  return db.dump('cities')
}

function walletRow() {
  return db.find('wallets', 'u1')
}

/* ---------- 用例 ---------- */

async function main() {
  console.log('\n[1] 自动开通体验服务区')

  await t('没有任何城市时，matchCity 自动开一个并把 matched 置为 true', async () => {
    reset({ cities: [] })
    const r = await pricing.main({ action: 'matchCity', point: CHENGDU })
    eq(r.code, 0)
    eq(r.data.matched, true, '应视为已匹配')
    eq(r.data.city.name, '体验服务区')
    ok(r.data.city.adcode.indexOf('auto-') === 0, 'adcode 应以 auto- 开头')
    eq(cities().length, 1, '库里应多出一条城市')
  })

  await t('同一格子里反复调用不会重复写库', async () => {
    reset({ cities: [] })
    await pricing.main({ action: 'matchCity', point: CHENGDU })
    await pricing.main({ action: 'matchCity', point: CHENGDU })
    await pricing.main({ action: 'matchCity', point: { lng: CHENGDU.lng + 0.0005, lat: CHENGDU.lat } })
    eq(cities().length, 1, '同格里三次调用只应有一条')
  })

  await t('附近 1 km 的另一个坐标复用已开的城市，不再新建', async () => {
    reset({ cities: [] })
    const first = await pricing.main({ action: 'matchCity', point: CHENGDU })
    const second = await pricing.main({
      action: 'matchCity',
      point: { lng: CHENGDU.lng + 0.009, lat: CHENGDU.lat }
    })
    eq(cities().length, 1)
    eq(second.data.city.adcode, first.data.city.adcode, '应命中同一个城市')
  })

  await t('已有城市覆盖时不会新建', async () => {
    reset({ cities: [cityDoc()] })
    const r = await pricing.main({ action: 'matchCity', point: BEIJING })
    eq(r.data.city.adcode, '110105')
    eq(r.data.city.name, '朝阳区', '不该被替换成体验服务区')
    eq(cities().length, 1)
  })

  await t('quote 对未覆盖坐标自动开区，canOrder 变 true', async () => {
    reset({ cities: [] })
    const r = await pricing.main({
      action: 'quote',
      from: CHENGDU,
      to: { lng: CHENGDU.lng + 0.02, lat: CHENGDU.lat },
      weight: 1
    })
    eq(r.code, 0)
    eq(r.data.cityOpen, true, '应判定为已开通')
    eq(r.data.crossCity, false)
    eq(r.data.canOrder, true, '应允许下单')
    ok(r.data.city.adcode.indexOf('auto-') === 0)
  })

  await t('自动开区后订单能拿到 cityCode（不能为空）', async () => {
    reset({ cities: [] })
    const r = await pricing.main({
      action: 'quote',
      from: CHENGDU,
      to: { lng: CHENGDU.lng + 0.02, lat: CHENGDU.lat },
      weight: 1
    })
    ok(r.data.city && r.data.city.adcode, 'city.adcode 不能为空')
  })

  await t('自动开区没有削弱跨城防护：取送不同城市仍被拦', async () => {
    reset({
      cities: [
        cityDoc(),
        cityDoc({
          _id: '310115',
          adcode: '310115',
          name: '浦东新区',
          province: '上海',
          center: { type: 'Point', coordinates: [121.544, 31.2216] }
        })
      ]
    })
    const r = await pricing.main({
      action: 'quote',
      from: BEIJING,
      to: { lng: 121.544, lat: 31.2216 },
      weight: 1
    })
    eq(r.data.crossCity, true, '北京取、上海送必须判为跨城')
    eq(r.data.canOrder, false, '跨城不允许下单')
    eq(cities().length, 2, '已有城市覆盖时不应新建')
  })

  await t('自动开区的城市带 auto 标记，方便日后批量清理', async () => {
    reset({ cities: [] })
    await pricing.main({ action: 'matchCity', point: CHENGDU })
    eq(cities()[0].auto, true)
  })

  console.log('\n[2] 测试币领取上限')

  await t('正常领取：加钱、写流水、累计额度增加', async () => {
    reset()
    const r = await wallet.main({ action: 'devGrant', amount: 1000 })
    eq(r.code, 0)
    eq(r.data.available, 11000)
    eq(r.data.testGranted, 1000)
    eq(walletRow().testGranted, 1000)
    const logs = db.dump('wallet_logs')
    eq(logs.length, 1)
    eq(logs[0].type, 'grant')
    eq(logs[0].amount, 1000)
  })

  await t('累计到上限还可以领，超过就被拒', async () => {
    reset({ wallets: [walletDoc({ testGranted: 49000 })] })
    const okRes = await wallet.main({ action: 'devGrant', amount: 1000 })
    eq(okRes.code, 0, '刚好到上限应成功')
    eq(walletRow().testGranted, 50000)

    const bad = await wallet.main({ action: 'devGrant', amount: 1000 })
    eq(bad.code, 400, '再领应被拒')
    eq(walletRow().available, 11000, '余额不应变化')
  })

  await t('单次金额超过累计上限时直接拒绝', async () => {
    reset()
    const r = await wallet.main({ action: 'devGrant', amount: 60000 })
    eq(r.code, 400)
    eq(walletRow().available, 10000, '余额不变')
    eq(db.dump('wallet_logs').length, 0, '不应留下流水')
  })

  await t('并发领取不会突破累计上限', async () => {
    reset({ wallets: [walletDoc({ testGranted: 48000 })] })
    const rs = await Promise.all([
      wallet.main({ action: 'devGrant', amount: 1000 }),
      wallet.main({ action: 'devGrant', amount: 1000 }),
      wallet.main({ action: 'devGrant', amount: 1000 })
    ])
    const okCount = rs.filter((r) => r.code === 0).length
    ok(okCount <= 2, '最多只能成功两次，实际 ' + okCount)
    ok(walletRow().testGranted <= 50000, '累计不应超过上限，实际 ' + walletRow().testGranted)
  })

  await t('老钱包没有 testGranted 字段时自动补齐再判断', async () => {
    reset({ wallets: [{ _id: 'u1', available: 10000, frozen: 0, income: 0, version: 0 }] })
    const r = await wallet.main({ action: 'devGrant', amount: 1000 })
    eq(r.code, 0)
    eq(walletRow().testGranted, 1000, '应补成 0 再加 1000')
  })

  await t('金额为 0 或负数被拒', async () => {
    reset()
    eq((await wallet.main({ action: 'devGrant', amount: 0 })).code, 400)
    eq((await wallet.main({ action: 'devGrant', amount: -100 })).code, 400)
    eq(walletRow().available, 10000)
  })

  await t('wallet.info 返回领取额度，前端才能显示「还可领」', async () => {
    reset({ wallets: [walletDoc({ testGranted: 2000 })] })
    const r = await wallet.main({ action: 'info' })
    eq(r.code, 0)
    eq(r.data.devGrant.enabled, true)
    eq(r.data.devGrant.cap, 50000)
    eq(r.data.devGrant.granted, 2000)
    eq(r.data.wallet.testGranted, 2000)
  })

  Module._load = originalLoad

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`)
  if (fail > 0) process.exit(1)
}

main()
