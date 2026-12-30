// 离线校验支付 / 退款状态机
// 这是钱走的地方，必须能在本地反复跑：重复支付、余额不足回滚、退款对称性
// 运行：node scripts/test-wallet.js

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

const { _internal } = require(path.join(__dirname, '..', 'cloudfunctions', 'order', 'index.js'))
const { handlePay, handleCancel } = _internal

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

function orderDoc(over) {
  return Object.assign(
    {
      _id: 'ord-1',
      _openid: 'u1',
      orderNo: 'PT261110103045AB12',
      type: 'send',
      status: 'unpaid',
      fundStatus: 'unpaid',
      from: { name: 'A', address: 'a', lng: 116.4, lat: 39.9 },
      to: { name: 'B', address: 'b', lng: 116.5, lat: 39.9 },
      distance: 5000,
      weight: 1,
      amount: 680,
      serviceFee: 68,
      riderIncome: 612,
      priceLines: [{ label: '起步价（含 3 km）', amount: 500 }],
      payChannel: 'mock',
      createdAt: new Date('2026-11-10T02:00:00Z'),
      paidAt: null,
      cancelReason: ''
    },
    over || {}
  )
}

function walletDoc(over) {
  return Object.assign(
    { _id: 'u1', available: 10000, frozen: 0, income: 0, version: 0 },
    over || {}
  )
}

function reset(patch) {
  const p = patch || {}
  db.reset({
    orders: [p.order || orderDoc()],
    wallets: [p.wallet || walletDoc()],
    wallet_logs: p.logs || [],
    order_logs: []
  })
}

function wallet() {
  return db.find('wallets', 'u1')
}

function order() {
  return db.find('orders', 'ord-1')
}

/* ---------- 用例 ---------- */

async function main() {
  console.log('\n[1] 正常支付')

  await t('余额 100 扣 6.80，订单转待接单，资金转冻结', async () => {
    reset()
    const r = await handlePay({ id: 'ord-1' }, 'u1')
    eq(r.code, 0, '返回码')
    eq(r.data.amount, 680)
    eq(r.data.available, 9320, '余额')
    eq(wallet().available, 9320)
    eq(wallet().frozen, 680, '冻结金额')
    eq(wallet().version, 1, '版本号自增')
    eq(order().status, 'pending', '订单状态')
    eq(order().fundStatus, 'frozen', '资金状态')
    ok(order().paidAt instanceof Date, 'paidAt 应被写入')
  })

  await t('写入 {}:pay 流水，金额为负', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    const log = db.find('wallet_logs', 'ord-1:pay')
    ok(log, '流水应存在')
    eq(log.amount, -680)
    eq(log.availableAfter, 9320)
    eq(log.type, 'pay')
    eq(log.orderId, 'ord-1')
  })

  await t('订单流转留痕', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    const logs = db.dump('order_logs')
    eq(logs.length, 1)
    eq(logs[0].action, 'pay')
    eq(logs[0].toStatus, 'pending')
  })

  console.log('\n[2] 重复支付')

  await t('第二次支付返回 alreadyPaid，钱不再被扣', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    const r2 = await handlePay({ id: 'ord-1' }, 'u1')
    eq(r2.code, 0)
    eq(r2.data.alreadyPaid, true)
    eq(wallet().available, 9320, '余额不应再变')
    eq(wallet().frozen, 680, '冻结不应再变')
  })

  await t('并发支付只有一个能扣款（条件更新抢占）', async () => {
    reset()
    const results = await Promise.all([
      handlePay({ id: 'ord-1' }, 'u1'),
      handlePay({ id: 'ord-1' }, 'u1'),
      handlePay({ id: 'ord-1' }, 'u1')
    ])
    const paid = results.filter((r) => r.code === 0 && !r.data.alreadyPaid)
    eq(paid.length, 1, '真正扣款的次数')
    eq(wallet().available, 9320, '只扣一次')
    eq(wallet().frozen, 680)
  })

  console.log('\n[3] 余额不足')

  await t('余额 1 元付 6.80，返回 402 且订单退回待支付', async () => {
    reset({ wallet: walletDoc({ available: 100 }) })
    const r = await handlePay({ id: 'ord-1' }, 'u1')
    eq(r.code, 402)
    eq(wallet().available, 100, '余额不变')
    eq(wallet().frozen, 0, '不产生冻结')
    eq(order().status, 'unpaid', '订单回滚')
    eq(order().fundStatus, 'unpaid')
    eq(order().paidAt, null, 'paidAt 回滚')
  })

  await t('余额不足不会留下半截流水', async () => {
    reset({ wallet: walletDoc({ available: 100 }) })
    await handlePay({ id: 'ord-1' }, 'u1')
    eq(db.dump('wallet_logs').length, 0)
  })

  await t('余额刚好够时能支付成功', async () => {
    reset({ wallet: walletDoc({ available: 680 }) })
    const r = await handlePay({ id: 'ord-1' }, 'u1')
    eq(r.code, 0)
    eq(wallet().available, 0)
  })

  console.log('\n[4] 权限与状态')

  await t('别人的订单不能支付', async () => {
    reset()
    const r = await handlePay({ id: 'ord-1' }, 'u2')
    eq(r.code, 403)
    eq(wallet().available, 10000)
  })

  await t('订单不存在返回 404', async () => {
    reset()
    const r = await handlePay({ id: 'not-exist' }, 'u1')
    eq(r.code, 404)
  })

  await t('已完成的订单不能再支付', async () => {
    reset({ order: orderDoc({ status: 'completed', fundStatus: 'settled' }) })
    const r = await handlePay({ id: 'ord-1' }, 'u1')
    eq(r.code, 409)
  })

  console.log('\n[5] 取消订单')

  await t('未支付订单取消，不动钱', async () => {
    reset()
    const r = await handleCancel({ id: 'ord-1', reason: '不想要了' }, 'u1')
    eq(r.code, 0)
    eq(r.data.refunded, 0)
    eq(order().status, 'cancelled')
    eq(order().fundStatus, 'unpaid')
    eq(order().cancelReason, '不想要了')
    eq(wallet().available, 10000, '余额不变')
  })

  await t('已支付订单取消，全额退回并解冻', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    const r = await handleCancel({ id: 'ord-1' }, 'u1')
    eq(r.code, 0)
    eq(r.data.refunded, 680)
    eq(wallet().available, 10000, '回到原余额')
    eq(wallet().frozen, 0, '冻结清零')
    eq(order().status, 'cancelled')
    eq(order().fundStatus, 'refunded')
  })

  await t('退款流水为正向金额', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    await handleCancel({ id: 'ord-1' }, 'u1')
    const log = db.find('wallet_logs', 'ord-1:refund')
    ok(log, '退款流水应存在')
    eq(log.amount, 680)
    eq(log.availableAfter, 10000)
  })

  await t('支付 -> 取消 -> 再次取消不会重复退款', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    await handleCancel({ id: 'ord-1' }, 'u1')
    const r = await handleCancel({ id: 'ord-1' }, 'u1')
    eq(r.code, 409)
    eq(wallet().available, 10000, '余额没有被退两次')
  })

  await t('骑手已接单后用户不能直接取消', async () => {
    reset({ order: orderDoc({ status: 'accepted', fundStatus: 'frozen' }) })
    const r = await handleCancel({ id: 'ord-1' }, 'u1')
    eq(r.code, 409)
    eq(order().status, 'accepted')
  })

  console.log('\n[6] 资金守恒')

  await t('支付再取消后，钱包三个字段回到初始值', async () => {
    reset()
    const before = JSON.parse(JSON.stringify(wallet()))
    await handlePay({ id: 'ord-1' }, 'u1')
    await handleCancel({ id: 'ord-1' }, 'u1')
    const after = wallet()
    eq(after.available, before.available)
    eq(after.frozen, before.frozen)
    eq(after.income, before.income)
  })

  await t('流水金额之和等于余额变化量', async () => {
    reset()
    await handlePay({ id: 'ord-1' }, 'u1')
    await handleCancel({ id: 'ord-1' }, 'u1')
    const logs = db.dump('wallet_logs')
    const sum = logs.reduce((s, l) => s + l.amount, 0)
    const delta = wallet().available - 10000
    eq(sum, delta, '流水求和应等于余额变化')
  })

  Module._load = originalLoad

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`)
  if (fail > 0) process.exit(1)
}

main()
