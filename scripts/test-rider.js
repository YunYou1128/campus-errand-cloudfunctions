// 离线校验骑手接单的三层校验 + 完成结算
// 接单是最容易被作弊的环节，必须在本地能跑出「跨城接不了 / 超半径接不了 / 并发只有一个抢到」
// 运行：node scripts/test-rider.js

const assert = require('assert')
const path = require('path')
const Module = require('module')
const { createDB } = require('./lib/fake-db')

const db = createDB()

// matchCity 由 pricing 云函数提供，这里用可控的桩替代
const state = {
  matched: true,
  city: { adcode: '110105', name: '测试城市', acceptRadius: 3000, pricingKey: 'default' }
}

const originalLoad = Module._load

Module._load = function (request) {
  if (request === 'wx-server-sdk') {
    return {
      init() {},
      DYNAMIC_CURRENT_ENV: 'fake-env',
      database: () => db,
      getWXContext: () => ({ OPENID: 'u1' }),
      callFunction: async ({ name, data }) => {
        if (name === 'pricing' && data && data.action === 'matchCity') {
          return {
            result: {
              code: 0,
              data: { matched: state.matched, city: state.matched ? state.city : null }
            }
          }
        }
        return { result: { code: 0, data: {} } }
      }
    }
  }
  return originalLoad.apply(this, arguments)
}

const rider = require(path.join(__dirname, '..', 'cloudfunctions', 'rider', 'index.js'))._internal
const order = require(path.join(__dirname, '..', 'cloudfunctions', 'order', 'index.js'))._internal
const pricing = require(path.join(__dirname, '..', 'cloudfunctions', 'pricing', 'index.js'))._internal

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

const RIDER_POS = { lng: 116.4, lat: 39.9 }

function orderDoc(over) {
  return Object.assign(
    {
      _id: 'ord-near',
      _openid: 'u1',
      orderNo: 'PT2611100001ABCD',
      type: 'send',
      status: 'pending',
      fundStatus: 'frozen',
      from: { name: '取件点', address: '甲路 1 号', lng: 116.401, lat: 39.901 },
      to: { name: '送达点', address: '乙路 2 号', lng: 116.41, lat: 39.9 },
      cityCode: '110105',
      cityName: '测试城市',
      distance: 850,
      weight: 1,
      amount: 680,
      serviceFee: 68,
      riderIncome: 612,
      priceLines: [],
      riderOpenid: '',
      createdAt: new Date('2026-11-10T02:00:00Z'),
      paidAt: new Date('2026-11-10T02:01:00Z')
    },
    over || {}
  )
}

function riderDoc(id, over) {
  return Object.assign(
    {
      _id: id,
      _openid: id,
      status: 'approved',
      name: '骑手' + id,
      phone: '13800138000',
      cityCode: '110105',
      cityName: '测试城市',
      rating: 5,
      orderCount: 0
    },
    over || {}
  )
}

function walletDoc(id, over) {
  return Object.assign(
    { _id: id, available: 0, frozen: 0, income: 0, version: 0 },
    over || {}
  )
}

function reset(patch) {
  const p = patch || {}
  state.matched = true
  state.city = p.city || { adcode: '110105', name: '测试城市', acceptRadius: 3000 }
  db.reset({
    orders: p.orders || [
      orderDoc({ _id: 'ord-near' }),
      // 8.5 km 外，超出 3 km 接单半径
      orderDoc({ _id: 'ord-far', from: { name: '远', address: '丙路', lng: 116.5, lat: 39.9 } }),
      // 另一个城市
      orderDoc({ _id: 'ord-city2', cityCode: '310115' }),
      // 骑手自己发的单
      orderDoc({ _id: 'ord-self', _openid: 'r1' })
    ],
    riders: p.riders || [riderDoc('r1'), riderDoc('r2')],
    wallets: p.wallets || [walletDoc('u1', { frozen: 680, available: 1000 }), walletDoc('r1')],
    wallet_logs: [],
    order_logs: []
  })
}

/* ---------- 用例 ---------- */

async function main() {
  console.log('\n[1] 距离与坐标')

  await t('haversine 与计价云函数的实现结果完全一致', () => {
    const a = { lng: 116.3975, lat: 39.9087 }
    const b = { lng: 116.4611, lat: 39.9087 }
    const d = rider.haversine(a, b)
    eq(d, pricing.haversine(a, b), '两处实现出现分歧，会导致「报价距离」和「接单距离」不一致')
    assert.ok(d > 5300 && d < 5600, '量级不对：' + d)
    eq(rider.haversine(a, a), 0)
  })

  await t('订单坐标优先读纯数值字段', () => {
    const p = rider.pickPoint({ from: { lng: 116.4, lat: 39.9 } })
    eq(p.lng, 116.4)
  })

  await t('老数据退回 location / fromGeo 也能取到', () => {
    const a = rider.pickPoint({ from: { location: { coordinates: [121.5, 31.2] } } })
    eq(a.lng, 121.5)
    const b = rider.pickPoint({ from: {}, fromGeo: { coordinates: [113.9, 22.5] } })
    eq(b.lng, 113.9)
  })

  await t('没有坐标时返回 null，不抛错', () => {
    eq(rider.pickPoint({ from: {} }), null)
    eq(rider.pickPoint(null), null)
  })

  console.log('\n[2] 接单大厅：第一层「看不见」')

  await t('只返回同城且在半径内的单，自己的单不出现', async () => {
    reset()
    const r = await rider.handleNearby({ point: RIDER_POS }, 'r1')
    eq(r.code, 0)
    const ids = r.data.list.map((x) => x._id)
    eq(ids.length, 1, '数量')
    eq(ids[0], 'ord-near')
  })

  await t('超出接单半径的单看不到', async () => {
    reset()
    const r = await rider.handleNearby({ point: { lng: 116.4, lat: 39.9 } }, 'r1')
    assert.ok(r.data.list.every((x) => x._id !== 'ord-far'), '远处的单不应出现')
  })

  await t('列表按取件距离升序', async () => {
    reset({
      orders: [
        orderDoc({ _id: 'a', from: { name: '', address: '', lng: 116.42, lat: 39.9 } }),
        orderDoc({ _id: 'b', from: { name: '', address: '', lng: 116.405, lat: 39.9 } })
      ]
    })
    const r = await rider.handleNearby({ point: RIDER_POS }, 'r1')
    eq(r.data.list[0]._id, 'b', '近的排前面')
  })

  await t('未开通骑手看不了大厅', async () => {
    reset({ riders: [] })
    const r = await rider.handleNearby({ point: RIDER_POS }, 'r1')
    eq(r.code, 403)
  })

  await t('没有定位看不了大厅', async () => {
    reset()
    const r = await rider.handleNearby({}, 'r1')
    eq(r.code, 400)
  })

  await t('城市未开通时看不了大厅', async () => {
    reset()
    state.matched = false
    const r = await rider.handleNearby({ point: RIDER_POS }, 'r1')
    eq(r.code, 403)
  })

  console.log('\n[3] 抢单：第二、三层「接不了 / 抢不到」')

  await t('正常接单成功，写入骑手信息', async () => {
    reset()
    const r = await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1')
    eq(r.code, 0)
    const o = db.find('orders', 'ord-near')
    eq(o.status, 'accepted')
    eq(o.riderOpenid, 'r1')
    eq(o.riderName, '骑手r1')
    ok(o.acceptDistance < 300, '接单距离应被记录，实际 ' + o.acceptDistance)
  })

  await t('超出接单半径的单接不了（服务端复算，不信前端）', async () => {
    reset()
    const r = await rider.handleAccept({ id: 'ord-far', point: RIDER_POS }, 'r1')
    eq(r.code, 403)
    assert.ok(r.msg.indexOf('超出') >= 0, '提示应说明超出范围：' + r.msg)
    eq(db.find('orders', 'ord-far').status, 'pending')
  })

  await t('跨城订单接不了', async () => {
    reset()
    const r = await rider.handleAccept({ id: 'ord-city2', point: RIDER_POS }, 'r1')
    eq(r.code, 403)
    assert.ok(r.msg.indexOf('城市') >= 0, '提示应说明城市不符：' + r.msg)
  })

  await t('不能接自己发布的单', async () => {
    reset()
    const r = await rider.handleAccept({ id: 'ord-self', point: RIDER_POS }, 'r1')
    eq(r.code, 403)
  })

  await t('两个骑手同时抢，只有一个成功', async () => {
    reset()
    const results = await Promise.all([
      rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1'),
      rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r2')
    ])
    const win = results.filter((x) => x.code === 0)
    eq(win.length, 1, '成功次数')
    const o = db.find('orders', 'ord-near')
    eq(win[0].code, 0)
    ok(['r1', 'r2'].indexOf(o.riderOpenid) >= 0, '骑手应被写入')
  })

  await t('已被接走的单再接返回 409', async () => {
    reset()
    await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1')
    const r = await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r2')
    eq(r.code, 409)
  })

  await t('未开通骑手接不了单', async () => {
    reset({ riders: [] })
    const r = await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1')
    eq(r.code, 403)
  })

  console.log('\n[4] 取送流转')

  await t('接单 -> 取件 -> 送达，状态依次推进', async () => {
    reset()
    await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1')
    let r = await rider.handlePick({ id: 'ord-near' }, 'r1')
    eq(r.code, 0)
    eq(db.find('orders', 'ord-near').status, 'picked')
    r = await rider.handleDeliver({ id: 'ord-near' }, 'r1')
    eq(r.code, 0)
    eq(db.find('orders', 'ord-near').status, 'delivered')
  })

  await t('跳过取件直接送达会被拒绝', async () => {
    reset()
    await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1')
    const r = await rider.handleDeliver({ id: 'ord-near' }, 'r1')
    eq(r.code, 409)
  })

  await t('别的骑手不能操作这张单', async () => {
    reset()
    await rider.handleAccept({ id: 'ord-near', point: RIDER_POS }, 'r1')
    const r = await rider.handlePick({ id: 'ord-near' }, 'r2')
    eq(r.code, 403)
  })

  console.log('\n[5] 完成结算')

  function delivered() {
    reset({
      orders: [
        orderDoc({
          _id: 'ord-near',
          status: 'delivered',
          riderOpenid: 'r1',
          riderName: '骑手r1'
        })
      ]
    })
  }

  await t('确认收货后订单结算，骑手入账', async () => {
    delivered()
    const r = await order.handleConfirm({ id: 'ord-near' }, 'u1')
    eq(r.code, 0)
    eq(r.data.riderIncome, 612)

    const o = db.find('orders', 'ord-near')
    eq(o.status, 'completed')
    eq(o.fundStatus, 'settled')

    eq(db.find('wallets', 'u1').frozen, 0, '买家冻结应清零')
    eq(db.find('wallets', 'r1').available, 612, '骑手可用余额')
    eq(db.find('wallets', 'r1').income, 612, '骑手累计收入')
  })

  await t('结算流水记给骑手，金额为正', async () => {
    delivered()
    await order.handleConfirm({ id: 'ord-near' }, 'u1')
    const log = db.find('wallet_logs', 'ord-near:settle')
    ok(log, '应存在结算流水')
    eq(log.openid, 'r1')
    eq(log.amount, 612)
    eq(log.type, 'income')
  })

  await t('重复确认收货不会重复结算', async () => {
    delivered()
    await order.handleConfirm({ id: 'ord-near' }, 'u1')
    const r = await order.handleConfirm({ id: 'ord-near' }, 'u1')
    eq(r.code, 409)
    eq(db.find('wallets', 'r1').available, 612, '只入账一次')
  })

  await t('骑手没开通过钱包时自动创建再入账', async () => {
    reset({
      orders: [orderDoc({ _id: 'ord-near', status: 'delivered', riderOpenid: 'r1' })],
      wallets: [walletDoc('u1', { frozen: 680 })]
    })
    eq(db.find('wallets', 'r1'), null, '前置：骑手没有钱包')
    const r = await order.handleConfirm({ id: 'ord-near' }, 'u1')
    eq(r.code, 0)
    eq(db.find('wallets', 'r1').available, 612, '钱不能丢')
  })

  await t('骑手单量 +1', async () => {
    delivered()
    await order.handleConfirm({ id: 'ord-near' }, 'u1')
    eq(db.find('riders', 'r1').orderCount, 1)
  })

  await t('买家以外的人不能确认收货', async () => {
    delivered()
    const r = await order.handleConfirm({ id: 'ord-near' }, 'r1')
    eq(r.code, 403)
  })

  await t('未送达时不能确认收货', async () => {
    reset({ orders: [orderDoc({ _id: 'ord-near', status: 'picked', riderOpenid: 'r1' })] })
    const r = await order.handleConfirm({ id: 'ord-near' }, 'u1')
    eq(r.code, 409)
  })

  await t('资金守恒：买家支出 == 骑手收入 + 平台服务费', async () => {
    delivered()
    const o = db.find('orders', 'ord-near')
    await order.handleConfirm({ id: 'ord-near' }, 'u1')
    const riderGot = db.find('wallets', 'r1').available
    eq(riderGot, o.riderIncome)
    eq(o.riderIncome + o.serviceFee, o.amount, '骑手收入 + 服务费 应等于订单金额')
  })

  Module._load = originalLoad

  console.log(`\n通过 ${pass} 项，失败 ${fail} 项\n`)
  if (fail > 0) process.exit(1)
}

main()
