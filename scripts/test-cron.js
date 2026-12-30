// 离线校验「超时订单自动取消」与定时任务链路
// 这一块最容易出的问题是：退款退两次、退款失败钱消失、把已接单的订单误杀。
// 运行：node scripts/test-cron.js

const assert = require('assert')
const path = require('path')
const Module = require('module')
const { createDB } = require('./lib/fake-db')

const db = createDB()

/* ---------- 打桩 wx-server-sdk ---------- */
// currentOpenid 可变：定时触发时为空字符串，小程序端调用时有值。
// 这个差异正是 order 云函数区分「系统调用」与「用户调用」的唯一依据。

let currentOpenid = 'u1'
let callFunctionImpl = null

const cloudStub = {
  init() {},
  DYNAMIC_CURRENT_ENV: 'fake-env',
  database: () => db,
  getWXContext: () => ({ OPENID: currentOpenid }),
  callFunction: (opt) => callFunctionImpl(opt)
}

const originalLoad = Module._load

Module._load = function (request) {
  if (request === 'wx-server-sdk') return cloudStub
  return originalLoad.apply(this, arguments)
}

const orderFn = require(path.join(__dirname, '..', 'cloudfunctions', 'order', 'index.js'))
const { handleSystemCancel, handlePay } = orderFn._internal

// cron 通过 cloud.callFunction 调 order，这里接到真实的 order.main 上，
// 这样测的是「定时任务 -> order.systemCancel」的完整链路，而不是两个孤立的函数。
callFunctionImpl = async (opt) => {
  const r = await orderFn.main((opt && opt.data) || {})
  return { result: r }
}

const cronFn = require(path.join(__dirname, '..', 'cloudfunctions', 'cron', 'index.js'))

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

/* ---------- 时间辅助 ---------- */

const MIN = 60 * 1000

function minutesAgo(n) {
  return new Date(Date.now() - n * MIN)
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
      createdAt: minutesAgo(60),
      paidAt: null,
      cancelReason: ''
    },
    over || {}
  )
}

// 已支付待接单的订单
function paidOrderDoc(over) {
  return orderDoc(
    Object.assign(
      {
        status: 'pending',
        fundStatus: 'frozen',
        paidAt: minutesAgo(45)
      },
      over || {}
    )
  )
}

function walletDoc(over) {
  return Object.assign({ _id: 'u1', available: 10000, frozen: 0, income: 0, version: 0 }, over || {})
}

function reset(patch) {
  const p = patch || {}
  db.reset({
    orders: p.orders || [orderDoc()],
    wallets: p.wallets || [walletDoc()],
    wallet_logs: p.logs || [],
    order_logs: [],
    cities: []
  })
}

function wallet(id) {
  return db.find('wallets', id || 'u1')
}

function order(id) {
  return db.find('orders', id || 'ord-1')
}

/* ---------- 用例 ---------- */

async function main() {
  console.log('\n[1] 未支付超时')

  await t('未支付超过 15 分钟 -> 自动取消，不动钱', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(20) })] })
    const r = await handleSystemCancel()
    eq(r.code, 0)
    eq(r.data.unpaid, 1, '清理单数')
    eq(r.data.failed, 0, '失败单数')
    eq(order().status, 'cancelled')
    eq(order().fundStatus, 'unpaid')
    eq(order().cancelReason, '超时未支付，系统自动取消')
    eq(wallet().available, 10000, '余额不变')
    eq(wallet().frozen, 0, '不产生冻结')
  })

  await t('未支付仅 5 分钟 -> 不动', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(5) })] })
    const r = await handleSystemCancel()
    eq(r.data.unpaid, 0)
    eq(order().status, 'unpaid', '仍在待支付')
  })

  await t('刚好 14 分钟的边界内不动（防误杀）', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(14) })] })
    const r = await handleSystemCancel()
    eq(r.data.unpaid, 0)
    eq(order().status, 'unpaid')
  })

  await t('超时取消不写钱包流水（本来就没扣过钱）', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(30) })] })
    await handleSystemCancel()
    eq(db.dump('wallet_logs').length, 0)
  })

  await t('超时取消留痕，actorRole 记为 system', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(30) })] })
    await handleSystemCancel()
    const logs = db.dump('order_logs')
    eq(logs.length, 1)
    eq(logs[0].action, 'cancel')
    eq(logs[0].actorRole, 'system')
    eq(logs[0].fromStatus, 'unpaid')
    eq(logs[0].toStatus, 'cancelled')
  })

  console.log('\n[2] 待接单超时')

  await t('待接单超过 30 分钟 -> 自动取消并全额退款', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    const r = await handleSystemCancel()
    eq(r.code, 0)
    eq(r.data.pending, 1)
    eq(r.data.failed, 0)
    eq(order().status, 'cancelled')
    eq(order().fundStatus, 'refunded')
    eq(order().cancelReason, '超时无人接单，系统自动取消并退款')
    eq(wallet().available, 10000, '钱退回可用余额')
    eq(wallet().frozen, 0, '冻结清零')
  })

  await t('退款流水金额为正，bizKey 与用户取消一致', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    await handleSystemCancel()
    const log = db.find('wallet_logs', 'ord-1:refund')
    ok(log, '退款流水应存在')
    eq(log.amount, 680)
    eq(log.type, 'refund')
    eq(log.availableAfter, 10000)
  })

  await t('待接单仅 10 分钟 -> 不动', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(10) })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    const r = await handleSystemCancel()
    eq(r.data.pending, 0)
    eq(order().status, 'pending')
    eq(wallet().frozen, 680)
  })

  await t('已接单的订单不会被超时清理误杀', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(120), status: 'accepted', riderOpenid: 'r1' })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    const r = await handleSystemCancel()
    eq(r.data.pending, 0, '扫描不到已接单订单')
    eq(order().status, 'accepted')
    eq(wallet().frozen, 680, '钱还在冻结中')
  })

  await t('已完成的订单不受影响', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(120), status: 'completed', fundStatus: 'settled' })],
      wallets: [walletDoc({ available: 9320, income: 612 })]
    })
    const r = await handleSystemCancel()
    eq(r.data.pending, 0)
    eq(order().status, 'completed')
    eq(wallet().available, 9320)
  })

  console.log('\n[3] 重复执行')

  await t('连跑两次不会重复退款', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    await handleSystemCancel()
    const r2 = await handleSystemCancel()
    eq(r2.data.pending, 0, '第二次扫描不到')
    eq(wallet().available, 10000, '余额没有被退两次')
    eq(wallet().frozen, 0)
    eq(db.dump('wallet_logs').length, 1, '只有一条退款流水')
  })

  await t('并发触发两次，只有一次真正退款', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    const rs = await Promise.all([handleSystemCancel(), handleSystemCancel()])
    const total = rs.reduce((s, r) => s + r.data.pending, 0)
    eq(total, 1, '两张任务加起来只处理成功一次')
    eq(wallet().available, 10000)
    eq(db.dump('wallet_logs').length, 1)
  })

  console.log('\n[4] 批量与资金守恒')

  await t('多张超时订单一次清完', async () => {
    reset({
      orders: [
        orderDoc({ _id: 'a', createdAt: minutesAgo(30) }),
        orderDoc({ _id: 'b', createdAt: minutesAgo(40) }),
        paidOrderDoc({ _id: 'c', paidAt: minutesAgo(50) }),
        paidOrderDoc({ _id: 'd', paidAt: minutesAgo(60) }),
        orderDoc({ _id: 'e', createdAt: minutesAgo(1) }) // 不超时，应保持
      ],
      wallets: [walletDoc({ available: 10000 - 680 * 2, frozen: 680 * 2 })]
    })
    const r = await handleSystemCancel()
    eq(r.data.unpaid, 2, '未支付清理 2 单')
    eq(r.data.pending, 2, '待接单清理 2 单')
    eq(r.data.failed, 0)
    eq(order('a').status, 'cancelled')
    eq(order('b').status, 'cancelled')
    eq(order('c').status, 'cancelled')
    eq(order('d').status, 'cancelled')
    eq(order('e').status, 'unpaid', '未超时的保持不动')
    eq(wallet().available, 10000, '全部退回')
    eq(wallet().frozen, 0)
  })

  await t('清理后总资金守恒（可用 + 冻结不变）', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 5000, frozen: 680 })]
    })
    const before = wallet()
    const beforeSum = before.available + before.frozen
    await handleSystemCancel()
    const after = wallet()
    eq(after.available + after.frozen, beforeSum, '可用+冻结之和')
  })

  await t('钱包不存在时退款失败，订单回滚为待接单而不是消失', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [] // 钱包被删了/不存在
    })
    const r = await handleSystemCancel()
    eq(r.data.pending, 0, '没算作成功')
    eq(r.data.failed, 1, '计为失败')
    eq(order().status, 'pending', '订单回滚')
    eq(order().fundStatus, 'frozen')
    eq(order().cancelReason, '', '回滚时清掉取消原因')
  })

  console.log('\n[5] 调用来源')

  await t('小程序端调用 systemCancel 被拒绝（403）', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(40) })] })
    currentOpenid = 'u1'
    const r = await orderFn.main({ action: 'systemCancel' })
    eq(r.code, 403)
    eq(order().status, 'unpaid', '订单没被动过')
  })

  await t('没有 OPENID 时视为系统调用，可以执行', async () => {
    reset({ orders: [orderDoc({ createdAt: minutesAgo(40) })] })
    currentOpenid = ''
    const r = await orderFn.main({ action: 'systemCancel' })
    eq(r.code, 0)
    eq(r.data.unpaid, 1)
    eq(order().status, 'cancelled')
  })

  await t('定时任务链路：cron -> order.systemCancel 端到端跑通', async () => {
    reset({
      orders: [
        orderDoc({ _id: 'x', createdAt: minutesAgo(30) }),
        paidOrderDoc({ _id: 'y', paidAt: minutesAgo(40) })
      ],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    currentOpenid = ''
    const r = await cronFn.main({})
    eq(r.code, 0)
    eq(r.data.unpaid, 1)
    eq(r.data.pending, 1)
    ok(typeof r.cost === 'number', '应返回耗时')
    eq(order('x').status, 'cancelled')
    eq(order('y').status, 'cancelled')
    eq(wallet().available, 10000)
  })

  await t('cron 调用失败时不抛错，返回 500', async () => {
    const saved = callFunctionImpl
    callFunctionImpl = async () => {
      throw new Error('boom')
    }
    currentOpenid = ''
    const r = await cronFn.main({})
    eq(r.code, 500)
    callFunctionImpl = saved
  })

  console.log('\n[6] 与用户取消共用一套退款逻辑')

  await t('用户先取消、之后系统再扫一遍不会二次退款', async () => {
    reset({
      orders: [paidOrderDoc({ paidAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 9320, frozen: 680 })]
    })
    await orderFn._internal.handleCancel({ id: 'ord-1' }, 'u1')
    eq(wallet().available, 10000)
    const r = await handleSystemCancel()
    eq(r.data.pending, 0)
    eq(wallet().available, 10000, '没有退第二次')
    eq(db.dump('wallet_logs').length, 1)
  })

  await t('支付 -> 超时未接单 -> 退款，余额回到支付前', async () => {
    reset({
      orders: [orderDoc({ createdAt: minutesAgo(40) })],
      wallets: [walletDoc({ available: 10000 })]
    })
    const before = wallet().available
    await handlePay({ id: 'ord-1' }, 'u1')
    eq(wallet().available, before - 680)
    // 把订单挪到 40 分钟前支付的场景
    db.find('orders', 'ord-1')
    await db.collection('orders').doc('ord-1').update({ data: { paidAt: minutesAgo(40) } })
    await handleSystemCancel()
    eq(wallet().available, before, '回到支付前')
    eq(wallet().frozen, 0)
    eq(order().status, 'cancelled')
  })

  Module._load = originalLoad

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`)
  if (fail > 0) process.exit(1)
}

main()
