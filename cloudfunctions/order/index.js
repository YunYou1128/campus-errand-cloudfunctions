// 订单：创建 / 详情 / 我的列表
//
// 三条铁律：
// 1. 金额只认服务端：前端传什么 price 都直接丢，价格由 pricing 云函数算出后落库
// 2. 订单能建但状态不能乱跳：状态机白名单统一在 constants 里维护
// 3. 云函数写库必须手动带 _openid，云函数不会自动补

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const ORDER_TYPES = ['send', 'pick', 'buy', 'queue', 'other']
const MAX_WEIGHT = 50
const PAGE_SIZE = 20

/* ---------------- 工具 ---------------- */

function pad2(n) {
  return n < 10 ? '0' + n : String(n)
}

function str(v, max) {
  return String(v == null ? '' : v)
    .trim()
    .slice(0, max || 200)
}

function num(v, d) {
  const n = Number(v)
  return isFinite(n) ? n : d
}

function normPoint(p) {
  if (!p) return null
  if (Array.isArray(p.coordinates) && p.coordinates.length >= 2) {
    return { lng: Number(p.coordinates[0]), lat: Number(p.coordinates[1]) }
  }
  if (p.lng != null && p.lat != null) return { lng: Number(p.lng), lat: Number(p.lat) }
  if (p.longitude != null && p.latitude != null) {
    return { lng: Number(p.longitude), lat: Number(p.latitude) }
  }
  return null
}

function validPoint(p) {
  return (
    !!p && isFinite(p.lng) && isFinite(p.lat) && Math.abs(p.lng) <= 180 && Math.abs(p.lat) <= 90
  )
}

// 地址结构统一成 { name, address, lng, lat }
function normAddress(a) {
  if (!a) return null
  const p = normPoint(a.location || a)
  if (!validPoint(p)) return null
  return {
    name: str(a.name, 60),
    address: str(a.address, 120),
    lng: p.lng,
    lat: p.lat
  }
}

function ts(v) {
  if (!v) return 0
  if (v instanceof Date) return v.getTime()
  const d = new Date(v)
  return isNaN(d.getTime()) ? 0 : d.getTime()
}

// 订单号：PT + 北京时间 yyMMddHHmmss + 4 位随机，仅用于展示与客服检索，主键仍用系统 _id
function genOrderNo() {
  const t = new Date(Date.now() + 8 * 3600 * 1000)
  const stamp =
    String(t.getUTCFullYear()).slice(2) +
    pad2(t.getUTCMonth() + 1) +
    pad2(t.getUTCDate()) +
    pad2(t.getUTCHours()) +
    pad2(t.getUTCMinutes()) +
    pad2(t.getUTCSeconds())
  let rnd = Math.random().toString(36).slice(2, 6).toUpperCase()
  while (rnd.length < 4) rnd += '0'
  return 'PT' + stamp + rnd
}

function maskOpenid(o) {
  if (!o) return ''
  return String(o).slice(0, 4) + '****' + String(o).slice(-4)
}

// 出参统一转换：Geo.Point -> {lng,lat}，Date -> 毫秒时间戳（避免 iOS 解析字符串时间出问题）
//
// 地址一律读 from.lng / from.lat 这类纯数值字段。
// 不能直接读 from.location.coordinates —— db.Geo.Point() 嵌在普通对象里会被序列化成 {}，
// 因为坐标存在私有字段，SDK 只在顶层字段做 Geo 转换。
function pointOf(addr, geo) {
  if (addr) {
    if (typeof addr.lng === 'number' && typeof addr.lat === 'number') {
      return { lng: addr.lng, lat: addr.lat }
    }
    const p = normPoint(addr.location)
    if (p) return p
  }
  const g = normPoint(geo)
  if (g) return g
  return { lng: 0, lat: 0 }
}

function serializeOrder(o, isOwner) {
  const fp = pointOf(o.from, o.fromGeo)
  const tp = pointOf(o.to, o.toGeo)

  return {
    _id: o._id,
    orderNo: o.orderNo || '',
    type: o.type,
    status: o.status,
    fundStatus: o.fundStatus || 'unpaid',
    from: {
      name: (o.from && o.from.name) || '',
      address: (o.from && o.from.address) || '',
      lng: fp.lng,
      lat: fp.lat
    },
    to: {
      name: (o.to && o.to.name) || '',
      address: (o.to && o.to.address) || '',
      lng: tp.lng,
      lat: tp.lat
    },
    distance: o.distance || 0,
    weight: o.weight || 0,
    goodsName: o.goodsName || '',
    note: o.note || '',
    amount: o.amount || 0,
    serviceFee: o.serviceFee || 0,
    riderIncome: o.riderIncome || 0,
    priceLines: o.priceLines || [],
    cityCode: o.cityCode || '',
    cityName: o.cityName || '',
    contactName: o.contactName || '',
    contactPhone: isOwner ? o.contactPhone || '' : maskPhone(o.contactPhone),
    payChannel: o.payChannel || 'mock',
    riderOpenid: o.riderOpenid ? maskOpenid(o.riderOpenid) : '',
    riderName: o.riderName || '',
    riderPhone: isOwner ? o.riderPhone || '' : maskPhone(o.riderPhone),
    createdAt: ts(o.createdAt),
    paidAt: ts(o.paidAt),
    acceptedAt: ts(o.acceptedAt),
    finishedAt: ts(o.finishedAt),
    cancelReason: o.cancelReason || '',
    isOwner: !!isOwner
  }
}

function maskPhone(p) {
  const s = String(p || '')
  if (s.length < 7) return ''
  return s.slice(0, 3) + '****' + s.slice(-4)
}

// 状态流转留痕。写失败不影响主流程，主流程的正确性由订单状态本身保证
async function pushOrderLog(doc) {
  try {
    await db.collection('order_logs').add({
      data: {
        _openid: doc.actorOpenid,
        orderId: doc.orderId,
        orderNo: doc.orderNo || '',
        action: doc.action,
        fromStatus: doc.fromStatus || '',
        toStatus: doc.toStatus || '',
        actorOpenid: doc.actorOpenid,
        actorRole: doc.actorRole || 'user',
        note: doc.note || '',
        createdAt: db.serverDate()
      }
    })
  } catch (e) {
    console.error('[order] 写日志失败', e)
  }
}

/* ---------------- 创建订单 ---------------- */

async function handleCreate(event, OPENID) {
  const type = str(event.type, 20) || 'send'
  if (ORDER_TYPES.indexOf(type) < 0) return { code: 400, msg: '订单类型不合法' }

  const from = normAddress(event.from)
  const to = normAddress(event.to)
  if (!from) return { code: 400, msg: '请选择取件地址' }
  if (!to) return { code: 400, msg: '请选择送达地址' }

  const weight = num(event.weight, 1)
  if (!(weight > 0) || weight > MAX_WEIGHT) {
    return { code: 400, msg: `物品重量需在 0.1 ~ ${MAX_WEIGHT} kg 之间` }
  }

  const contactPhone = str(event.contactPhone, 20)
  if (contactPhone && !/^1[3-9]\d{9}$/.test(contactPhone)) {
    return { code: 400, msg: '联系电话格式不正确' }
  }

  // 服务端权威报价：距离、城市、价格全部由 pricing 决定
  let quoteRes
  try {
    quoteRes = await cloud.callFunction({
      name: 'pricing',
      data: { action: 'quote', from, to, weight }
    })
  } catch (e) {
    console.error('[order] pricing 调用失败', e)
    return { code: 502, msg: '计价服务不可用，请稍后重试' }
  }

  const quoted = quoteRes && quoteRes.result
  if (!quoted || quoted.code !== 0) {
    return { code: 502, msg: (quoted && quoted.msg) || '计价失败' }
  }

  const q = quoted.data
  if (!q.cityOpen) return { code: 403, msg: '当前区域暂未开通服务', data: { cityOpen: false } }
  if (q.crossCity) return { code: 403, msg: '暂不支持跨城配送' }
  if (q.tooFar) {
    return {
      code: 403,
      msg: `超出最大配送距离（${(q.maxDistance / 1000).toFixed(0)} km）`
    }
  }

  const orderNo = genOrderNo()

  const doc = {
    _openid: OPENID,
    orderNo,
    type,
    // 双状态机：status 管流程，fundStatus 管钱。两者可短暂不一致，由定时任务兜底
    status: 'unpaid',
    fundStatus: 'unpaid',
    // 地址拆成两层：
    // - from / to：纯数值，展示与业务逻辑都读这里，序列化永远安全
    // - fromGeo / toGeo：顶层 Geo.Point，留给「接单大厅」做 geoNear 半径查询。
    //   Geo.Point 绝不能嵌在上面的对象里，否则会被存成 {}
    from: { name: from.name, address: from.address, lng: from.lng, lat: from.lat },
    to: { name: to.name, address: to.address, lng: to.lng, lat: to.lat },
    fromGeo: db.Geo.Point(from.lng, from.lat),
    toGeo: db.Geo.Point(to.lng, to.lat),
    distance: q.distance,
    weight,
    goodsName: str(event.goodsName, 60),
    note: str(event.note, 200),
    contactName: str(event.contactName, 30),
    contactPhone,
    cityCode: q.city ? q.city.adcode : '',
    cityName: q.city ? q.city.name : '',
    pricingKey: q.pricingKey,
    amount: q.total,
    serviceFee: q.serviceFee,
    riderIncome: q.riderIncome,
    priceLines: q.lines,
    payChannel: 'mock',
    riderId: '',
    riderOpenid: '',
    createdAt: db.serverDate(),
    updatedAt: db.serverDate(),
    paidAt: null,
    acceptedAt: null,
    pickedAt: null,
    deliveredAt: null,
    finishedAt: null,
    cancelReason: ''
  }

  const added = await db.collection('orders').add({ data: doc })

  await pushOrderLog({
    orderId: added._id,
    orderNo,
    action: 'create',
    fromStatus: '',
    toStatus: 'unpaid',
    actorOpenid: OPENID,
    actorRole: 'user',
    note: '用户发布订单'
  })

  return {
    code: 0,
    data: {
      _id: added._id,
      orderNo,
      amount: q.total,
      distance: q.distance,
      status: 'unpaid',
      fundStatus: 'unpaid',
      cityName: q.city ? q.city.name : ''
    }
  }
}

/* ---------------- 订单详情 ---------------- */

async function handleDetail(event, OPENID) {
  const id = str(event.id, 64)
  if (!id) return { code: 400, msg: '缺少订单 id' }

  let res
  try {
    res = await db.collection('orders').doc(id).get()
  } catch (e) {
    return { code: 404, msg: '订单不存在' }
  }

  const o = res && res.data
  if (!o) return { code: 404, msg: '订单不存在' }

  const isOwner = o._openid === OPENID
  const asRider = !!o.riderOpenid && o.riderOpenid === OPENID
  if (!isOwner && !asRider) return { code: 403, msg: '无权查看该订单' }

  const data = serializeOrder(o, isOwner)
  data.isRider = asRider
  return { code: 0, data }
}

/* ---------------- 我的订单 ---------------- */

async function handleListMine(event, OPENID) {
  const role = str(event.role, 10) || 'user'
  const status = str(event.status, 20)
  const statuses = Array.isArray(event.statuses)
    ? event.statuses.filter((s) => typeof s === 'string' && s).slice(0, 10)
    : []
  const page = Math.max(0, Math.floor(num(event.page, 0)))
  const size = Math.min(PAGE_SIZE, Math.max(1, Math.floor(num(event.size, PAGE_SIZE))))

  const where = role === 'rider' ? { riderOpenid: OPENID } : { _openid: OPENID }
  // statuses 用来表达「进行中」这种多状态筛选
  if (statuses.length) where.status = _.in(statuses)
  else if (status) where.status = status

  const col = db.collection('orders')
  const res = await col
    .where(where)
    .orderBy('createdAt', 'desc')
    .skip(page * size)
    .limit(size)
    .get()

  const list = (res.data || []).map((o) => serializeOrder(o, role !== 'rider'))

  return {
    code: 0,
    data: {
      list,
      page,
      size,
      hasMore: list.length === size
    }
  }
}

/* ---------------- 支付（平台币） ---------------- */
//
// 这段是本项目最不能出错的地方。整体思路是「先抢占状态，再动钱，最后记账」：
//   1. 用条件更新把订单从 unpaid 推走 —— 这是原子的幂等闸门，并发支付只有一个能过
//   2. 扣款也用条件更新（available >= amount），保证余额永远不会被扣成负数
//   3. 扣款失败就把订单退回 unpaid，让用户可以充值后重试
// 全程不使用事务：云开发事务只能单文档、且有 3 秒超时，条件更新更简单也更稳。

function fenText(fen) {
  return (Number(fen || 0) / 100).toFixed(2)
}

async function readWallet(openid) {
  try {
    const r = await db.collection('wallets').doc(openid).get()
    return (r && r.data) || null
  } catch (e) {
    return null
  }
}

async function handlePay(event, OPENID) {
  const id = str(event.id, 64)
  if (!id) return { code: 400, msg: '缺少订单 id' }

  let doc
  try {
    const res = await db.collection('orders').doc(id).get()
    doc = res && res.data
  } catch (e) {
    return { code: 404, msg: '订单不存在' }
  }
  if (!doc) return { code: 404, msg: '订单不存在' }
  if (doc._openid !== OPENID) return { code: 403, msg: '只能支付自己的订单' }

  // 幂等：已经付过的单再点一次，直接返回成功，绝不重复扣钱
  if (doc.status === 'pending' && doc.fundStatus === 'frozen') {
    const w = await readWallet(OPENID)
    return {
      code: 0,
      data: {
        alreadyPaid: true,
        amount: doc.amount,
        available: num(w && w.available, 0),
        status: doc.status,
        fundStatus: doc.fundStatus
      }
    }
  }

  if (doc.status !== 'unpaid' || doc.fundStatus !== 'unpaid') {
    return { code: 409, msg: '订单当前状态不可支付' }
  }

  const amount = Math.floor(num(doc.amount, 0))
  if (!(amount > 0)) return { code: 400, msg: '订单金额异常，请重新下单' }

  // 1) 抢闸门
  const grab = await db
    .collection('orders')
    .where({ _id: id, _openid: OPENID, status: 'unpaid', fundStatus: 'unpaid' })
    .update({
      data: {
        status: 'pending',
        fundStatus: 'frozen',
        payChannel: doc.payChannel || 'mock',
        paidAt: db.serverDate(),
        updatedAt: db.serverDate()
      }
    })

  if (!grab.stats || grab.stats.updated !== 1) {
    return { code: 409, msg: '订单状态已变化，请刷新后重试' }
  }

  // 2) 扣款
  const paid = await db
    .collection('wallets')
    .where({ _id: OPENID, available: _.gte(amount) })
    .update({
      data: {
        available: _.inc(-amount),
        frozen: _.inc(amount),
        version: _.inc(1),
        updatedAt: db.serverDate()
      }
    })

  if (!paid.stats || paid.stats.updated !== 1) {
    await db.collection('orders').doc(id).update({
      data: {
        status: 'unpaid',
        fundStatus: 'unpaid',
        paidAt: null,
        updatedAt: db.serverDate()
      }
    })
    return { code: 402, msg: `平台币不足，还差 ${fenText(amount)} 元` }
  }

  // 3) 记账
  const bizKey = id + ':pay'
  let availableAfter = 0
  try {
    const w = await readWallet(OPENID)
    availableAfter = num(w && w.available, 0)
    await db.collection('wallet_logs').doc(bizKey).set({
      data: {
        bizKey,
        openid: OPENID,
        type: 'pay',
        amount: -amount,
        availableAfter,
        orderId: id,
        orderNo: doc.orderNo || '',
        channel: 'mock',
        note: '支付订单',
        createdAt: db.serverDate()
      }
    })
  } catch (e) {
    // 流水失败不影响订单与余额，对账时可用订单表补
    console.error('[order] 支付流水写入失败', e)
  }

  await pushOrderLog({
    orderId: id,
    orderNo: doc.orderNo,
    action: 'pay',
    fromStatus: 'unpaid',
    toStatus: 'pending',
    actorOpenid: OPENID,
    actorRole: 'user',
    note: '支付 ' + fenText(amount) + ' 平台币'
  })

  return {
    code: 0,
    data: {
      amount,
      available: availableAfter,
      status: 'pending',
      fundStatus: 'frozen'
    }
  }
}

/* ---------------- 取消 ---------------- */

// 取消/退款的核心逻辑，不校验调用者是谁。
// 用户主动取消、系统超时取消都走这里，保证退款逻辑只有一份。
async function cancelCore(doc, reason, actorRole) {
  const id = doc._id
  const owner = doc._openid
  const role = actorRole || 'user'

  // 未支付：直接取消，不动钱
  if (doc.status === 'unpaid') {
    const r = await db
      .collection('orders')
      .where({ _id: id, status: 'unpaid' })
      .update({
        data: {
          status: 'cancelled',
          fundStatus: 'unpaid',
          cancelReason: reason,
          updatedAt: db.serverDate()
        }
      })

    if (!r.stats || r.stats.updated !== 1) {
      return { code: 409, msg: '订单状态已变化，请刷新后重试' }
    }

    await pushOrderLog({
      orderId: id,
      orderNo: doc.orderNo,
      action: 'cancel',
      fromStatus: 'unpaid',
      toStatus: 'cancelled',
      actorOpenid: owner,
      actorRole: role,
      note: reason
    })

    return { code: 0, data: { status: 'cancelled', refunded: 0 } }
  }

  // 已支付待接单：取消并原路退回平台币
  if (doc.status === 'pending' && doc.fundStatus === 'frozen') {
    const amount = Math.floor(num(doc.amount, 0))

    const r = await db
      .collection('orders')
      .where({ _id: id, status: 'pending', fundStatus: 'frozen' })
      .update({
        data: {
          status: 'cancelled',
          fundStatus: 'refunded',
          cancelReason: reason,
          updatedAt: db.serverDate()
        }
      })

    if (!r.stats || r.stats.updated !== 1) {
      return { code: 409, msg: '订单状态已变化，可能已被骑手接单' }
    }

    const back = await db
      .collection('wallets')
      .where({ _id: owner })
      .update({
        data: {
          available: _.inc(amount),
          frozen: _.inc(-amount),
          version: _.inc(1),
          updatedAt: db.serverDate()
        }
      })

    // 退款失败必须把订单状态也退回去，否则钱就凭空消失了
    if (!back.stats || back.stats.updated !== 1) {
      await db.collection('orders').doc(id).update({
        data: {
          status: 'pending',
          fundStatus: 'frozen',
          cancelReason: '',
          updatedAt: db.serverDate()
        }
      })
      return { code: 500, msg: '退款失败，订单已恢复为待接单，请重试' }
    }

    const bizKey = id + ':refund'
    try {
      const w = await readWallet(owner)
      await db.collection('wallet_logs').doc(bizKey).set({
        data: {
          bizKey,
          openid: owner,
          type: 'refund',
          amount,
          availableAfter: num(w && w.available, 0),
          orderId: id,
          orderNo: doc.orderNo || '',
          channel: 'mock',
          note: '订单取消退款',
          createdAt: db.serverDate()
        }
      })
    } catch (e) {
      console.error('[order] 退款流水写入失败', e)
    }

    await pushOrderLog({
      orderId: id,
      orderNo: doc.orderNo,
      action: 'refund',
      fromStatus: 'pending',
      toStatus: 'cancelled',
      actorOpenid: owner,
      actorRole: role,
      note: reason + '，退款 ' + fenText(amount) + ' 平台币'
    })

    return { code: 0, data: { status: 'cancelled', refunded: amount } }
  }

  if (doc.status === 'accepted' || doc.status === 'picked') {
    return { code: 409, msg: '骑手已接单，请与骑手协商后再取消' }
  }

  return { code: 409, msg: '当前状态不可取消' }
}

async function handleCancel(event, OPENID) {
  const id = str(event.id, 64)
  const reason = str(event.reason, 60) || '用户取消'
  if (!id) return { code: 400, msg: '缺少订单 id' }

  let doc
  try {
    const res = await db.collection('orders').doc(id).get()
    doc = res && res.data
  } catch (e) {
    return { code: 404, msg: '订单不存在' }
  }
  if (!doc) return { code: 404, msg: '订单不存在' }
  if (doc._openid !== OPENID) return { code: 403, msg: '只能取消自己的订单' }

  return cancelCore(doc, reason, 'user')
}

/* ---------------- 系统超时取消（定时任务专用） ---------------- */

const UNPAID_TIMEOUT_MS = 15 * 60 * 1000 // 15 分钟未支付自动取消
const PENDING_TIMEOUT_MS = 30 * 60 * 1000 // 30 分钟无人接单自动取消并退款
const SWEEP_LIMIT = 20

function ago(ms) {
  return new Date(Date.now() - ms)
}

// 这个 action 不接受小程序端调用。
// 定时触发的链路上 getWXContext().OPENID 是空的，而小程序调用一定带着 OPENID，
// 所以「没有 OPENID」本身就是系统调用的标识，不需要额外塞密钥。
async function handleSystemCancel() {
  const out = { unpaid: 0, pending: 0, failed: 0 }

  try {
    const res = await db
      .collection('orders')
      .where({ status: 'unpaid', createdAt: _.lt(ago(UNPAID_TIMEOUT_MS)) })
      .limit(SWEEP_LIMIT)
      .get()

    const rows = res.data || []
    for (let i = 0; i < rows.length; i += 1) {
      const r = await cancelCore(rows[i], '超时未支付，系统自动取消', 'system')
      if (r.code === 0) out.unpaid += 1
      else out.failed += 1
    }
  } catch (e) {
    console.error('[order] 清理未支付订单失败', e)
  }

  try {
    const res = await db
      .collection('orders')
      .where({ status: 'pending', fundStatus: 'frozen', paidAt: _.lt(ago(PENDING_TIMEOUT_MS)) })
      .limit(SWEEP_LIMIT)
      .get()

    const rows = res.data || []
    for (let i = 0; i < rows.length; i += 1) {
      const r = await cancelCore(rows[i], '超时无人接单，系统自动取消并退款', 'system')
      if (r.code === 0) out.pending += 1
      else out.failed += 1
    }
  } catch (e) {
    console.error('[order] 清理待接单订单失败', e)
  }

  return { code: 0, data: out }
}

/* ---------------- 确认收货与结算 ---------------- */

// 骑手可能从没打开过「我的」页，钱包文档不存在时结算会落空，所以先确保它存在
async function ensureWalletDoc(openid) {
  try {
    const r = await db.collection('wallets').doc(openid).get()
    if (r && r.data) return true
  } catch (e) {
    // 不存在，往下创建
  }
  try {
    await db.collection('wallets').doc(openid).set({
      data: {
        available: 0,
        frozen: 0,
        income: 0,
        version: 0,
        createdAt: db.serverDate(),
        updatedAt: db.serverDate()
      }
    })
    return true
  } catch (e) {
    console.error('[order] 创建钱包失败', e)
    return false
  }
}

async function handleConfirm(event, OPENID) {
  const id = str(event.id, 64)
  if (!id) return { code: 400, msg: '缺少订单 id' }

  let doc
  try {
    const res = await db.collection('orders').doc(id).get()
    doc = res && res.data
  } catch (e) {
    return { code: 404, msg: '订单不存在' }
  }
  if (!doc) return { code: 404, msg: '订单不存在' }
  if (doc._openid !== OPENID) return { code: 403, msg: '只能确认自己的订单' }
  if (doc.status !== 'delivered') return { code: 409, msg: '骑手还未送达，暂时不能确认收货' }

  const amount = Math.floor(num(doc.amount, 0))
  const riderIncome = Math.floor(num(doc.riderIncome, 0))
  const riderOpenid = doc.riderOpenid || ''

  if (riderOpenid) {
    const okWallet = await ensureWalletDoc(riderOpenid)
    if (!okWallet) return { code: 500, msg: '骑手钱包创建失败，请稍后重试' }
  }

  // 抢闸门：重复确认收货只会有一次生效
  const grabbed = await db
    .collection('orders')
    .where({ _id: id, _openid: OPENID, status: 'delivered', fundStatus: 'frozen' })
    .update({
      data: {
        status: 'completed',
        fundStatus: 'settled',
        finishedAt: db.serverDate(),
        updatedAt: db.serverDate()
      }
    })

  if (!grabbed.stats || grabbed.stats.updated !== 1) {
    return { code: 409, msg: '订单状态已变化，请刷新后重试' }
  }

  // 用户侧：解冻（钱在支付时已扣走，这里只是把冻结额度释放）
  const unfreeze = await db
    .collection('wallets')
    .where({ _id: OPENID })
    .update({
      data: {
        frozen: _.inc(-amount),
        version: _.inc(1),
        updatedAt: db.serverDate()
      }
    })

  if (!unfreeze.stats || unfreeze.stats.updated !== 1) {
    await db.collection('orders').doc(id).update({
      data: {
        status: 'delivered',
        fundStatus: 'frozen',
        finishedAt: null,
        updatedAt: db.serverDate()
      }
    })
    return { code: 500, msg: '结算失败，订单已恢复为已送达，请重试' }
  }

  // 骑手侧：入账
  if (riderOpenid) {
    const credit = await db
      .collection('wallets')
      .where({ _id: riderOpenid })
      .update({
        data: {
          available: _.inc(riderIncome),
          income: _.inc(riderIncome),
          version: _.inc(1),
          updatedAt: db.serverDate()
        }
      })

    if (!credit.stats || credit.stats.updated !== 1) {
      // 入账失败必须回滚，否则用户的钱扣了、骑手没收到
      await db
        .collection('wallets')
        .where({ _id: OPENID })
        .update({
          data: {
            frozen: _.inc(amount),
            version: _.inc(1),
            updatedAt: db.serverDate()
          }
        })
      await db.collection('orders').doc(id).update({
        data: {
          status: 'delivered',
          fundStatus: 'frozen',
          finishedAt: null,
          updatedAt: db.serverDate()
        }
      })
      return { code: 500, msg: '骑手入账失败，订单已恢复为已送达，请重试' }
    }

    const bizKey = id + ':settle'
    try {
      const w = await readWallet(riderOpenid)
      await db.collection('wallet_logs').doc(bizKey).set({
        data: {
          bizKey,
          openid: riderOpenid,
          type: 'income',
          amount: riderIncome,
          availableAfter: num(w && w.available, 0),
          orderId: id,
          orderNo: doc.orderNo || '',
          channel: 'mock',
          note: '订单完成收入',
          createdAt: db.serverDate()
        }
      })
    } catch (e) {
      console.error('[order] 结算流水写入失败', e)
    }

    try {
      await db
        .collection('riders')
        .doc(riderOpenid)
        .update({ data: { orderCount: _.inc(1), updatedAt: db.serverDate() } })
    } catch (e) {
      console.error('[order] 骑手单量累加失败', e)
    }
  }

  await pushOrderLog({
    orderId: id,
    orderNo: doc.orderNo,
    action: 'confirm',
    fromStatus: 'delivered',
    toStatus: 'completed',
    actorOpenid: OPENID,
    actorRole: 'user',
    note: '用户确认收货，骑手收入 ' + fenText(riderIncome) + ' 平台币'
  })

  return {
    code: 0,
    data: { status: 'completed', fundStatus: 'settled', riderIncome }
  }
}

/* ---------------- 入口 ---------------- */

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const action = (event && event.action) || ''

  // 定时任务链路没有 OPENID，小程序端调用一定带着 OPENID。
  // 用这一点区分「系统调用」与「用户调用」，避免把清理接口暴露给客户端。
  if (action === 'systemCancel') {
    if (OPENID) return { code: 403, msg: 'forbidden' }
    try {
      return await handleSystemCancel()
    } catch (e) {
      console.error('[order] systemCancel', e)
      return { code: 500, msg: (e && e.message) || '清理失败' }
    }
  }

  if (!OPENID) return { code: 401, msg: '未获取到 OPENID，请在小程序内调用' }

  try {
    if (action === 'create') return await handleCreate(event, OPENID)
    if (action === 'detail') return await handleDetail(event, OPENID)
    if (action === 'listMine') return await handleListMine(event, OPENID)
    if (action === 'pay') return await handlePay(event, OPENID)
    if (action === 'cancel') return await handleCancel(event, OPENID)
    if (action === 'confirm') return await handleConfirm(event, OPENID)
    return { code: 400, msg: '未知的 action: ' + action }
  } catch (e) {
    console.error('[order]', action, e)
    return { code: 500, msg: (e && e.message) || '订单服务异常' }
  }
}

// 仅供 scripts/ 下的离线测试使用，云函数入口不使用
exports._internal = {
  serializeOrder,
  pointOf,
  normPoint,
  normAddress,
  genOrderNo,
  handlePay,
  handleCancel,
  handleConfirm,
  handleSystemCancel,
  cancelCore
}
