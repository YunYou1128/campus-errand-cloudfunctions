// 骑手：身份、接单大厅、抢单、取送流转
//
// 防异地接单是三层叠加，缺一层都能被绕过：
//   第一层「看不见」：nearby 只返回同城 + 骑手接单半径内的订单
//   第二层「接不了」：accept 时服务端用当前真实坐标重算距离，不信前端传的距离
//   第三层「抢不到」：条件更新 where({_id, status:'pending'}) 保证只有一个骑手能成
//
// 说明：小程序无法检测系统级模拟定位，目标是把作弊成本抬高 + 留下证据链，
// 做不到 100% 杜绝。这一点在技术方案里已经写明。

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const DEFAULT_RADIUS = 3000
const MAX_RADIUS = 10000
const MAX_SCAN = 60 // 单次扫描的订单上限，内测期足够
const EARTH_R = 6371000

/* ---------------- 工具 ---------------- */

function num(v, d) {
  const n = Number(v)
  return isFinite(n) ? n : d
}

function str(v, max) {
  return String(v == null ? '' : v)
    .trim()
    .slice(0, max || 200)
}

function ts(v) {
  if (!v) return 0
  if (v instanceof Date) return v.getTime()
  const d = new Date(v)
  return isNaN(d.getTime()) ? 0 : d.getTime()
}

function toRad(d) {
  return (d * Math.PI) / 180
}

// 与 pricing 里的实现保持一致（两处都要改）
function haversine(a, b) {
  if (!a || !b) return 0
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const s1 = Math.sin(dLat / 2)
  const s2 = Math.sin(dLng / 2)
  const h = s1 * s1 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * s2 * s2
  return Math.round(2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h))))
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

// 订单的取件坐标：优先读纯数值字段，老数据再退回 location / fromGeo
function pickPoint(o) {
  if (!o) return null
  const from = o.from
  if (from) {
    if (typeof from.lng === 'number' && typeof from.lat === 'number') {
      return { lng: from.lng, lat: from.lat }
    }
    const p = normPoint(from.location)
    if (p) return p
  }
  return normPoint(o.fromGeo)
}

async function matchCity(point) {
  try {
    const res = await cloud.callFunction({
      name: 'pricing',
      data: { action: 'matchCity', point }
    })
    const r = res && res.result
    if (!r || r.code !== 0) return null
    return r.data && r.data.matched ? r.data.city : null
  } catch (e) {
    console.error('[rider] matchCity 失败', e)
    return null
  }
}

async function getRider(openid) {
  try {
    const r = await db.collection('riders').doc(openid).get()
    return (r && r.data) || null
  } catch (e) {
    return null
  }
}

async function pushLog(doc) {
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
        actorRole: 'rider',
        note: doc.note || '',
        createdAt: db.serverDate()
      }
    })
  } catch (e) {
    console.error('[rider] 写日志失败', e)
  }
}

function serializeRider(r) {
  return {
    status: r.status,
    name: r.name || '',
    phone: r.phone || '',
    vehicle: r.vehicle || '',
    cityCode: r.cityCode || '',
    cityName: r.cityName || '',
    rating: num(r.rating, 5),
    orderCount: num(r.orderCount, 0)
  }
}

function brief(o, pickDistance) {
  return {
    _id: o._id,
    orderNo: o.orderNo || '',
    type: o.type,
    amount: num(o.amount, 0),
    riderIncome: num(o.riderIncome, 0),
    distance: num(o.distance, 0),
    weight: num(o.weight, 0),
    goodsName: o.goodsName || '',
    fromName: (o.from && o.from.name) || '',
    fromAddress: (o.from && o.from.address) || '',
    toName: (o.to && o.to.name) || '',
    toAddress: (o.to && o.to.address) || '',
    pickDistance,
    createdAt: ts(o.createdAt)
  }
}

/* ---------------- 身份 ---------------- */

async function handleApply(event, OPENID) {
  const point = normPoint(event.point)
  if (!validPoint(point)) {
    return { code: 400, msg: '开通骑手需要先授权定位，用来绑定服务城市' }
  }

  const city = await matchCity(point)
  if (!city) {
    return { code: 403, msg: '你所在的城市还没开通跑腿服务，无法成为骑手' }
  }

  const phone = str(event.phone, 20)
  if (phone && !/^1[3-9]\d{9}$/.test(phone)) {
    return { code: 400, msg: '手机号格式不正确' }
  }

  const name = str(event.name, 20) || '骑手' + String(OPENID).slice(-4)

  // 开发期免审核直接通过；正式上线应改为 pending + 人工审核
  const data = {
    _openid: OPENID,
    status: 'approved',
    name,
    phone,
    vehicle: str(event.vehicle, 20) || '电动车',
    cityCode: city.adcode,
    cityName: city.name,
    rating: 5,
    orderCount: 0,
    createdAt: db.serverDate(),
    approvedAt: db.serverDate(),
    updatedAt: db.serverDate()
  }

  await db.collection('riders').doc(OPENID).set({ data })

  try {
    await db
      .collection('users')
      .where({ _openid: OPENID })
      .update({ data: { riderStatus: 'approved', updatedAt: db.serverDate() } })
  } catch (e) {
    console.error('[rider] 同步用户身份失败', e)
  }

  return {
    code: 0,
    data: { status: 'approved', cityCode: city.adcode, cityName: city.name, name }
  }
}

async function handleInfo(event, OPENID) {
  const rider = await getRider(OPENID)
  if (!rider) return { code: 0, data: { isRider: false } }

  let doing = 0
  let done = 0
  try {
    const a = await db
      .collection('orders')
      .where({ riderOpenid: OPENID, status: _.in(['accepted', 'picked']) })
      .count()
    doing = a.total || 0
  } catch (e) {}
  try {
    const b = await db
      .collection('orders')
      .where({ riderOpenid: OPENID, status: 'completed' })
      .count()
    done = b.total || 0
  } catch (e) {}

  return { code: 0, data: { isRider: true, rider: serializeRider(rider), doing, done } }
}

/* ---------------- 接单大厅 ---------------- */

async function handleNearby(event, OPENID) {
  const point = normPoint(event.point)
  if (!validPoint(point)) {
    return { code: 400, msg: '查看附近订单需要先授权定位' }
  }

  const rider = await getRider(OPENID)
  if (!rider || rider.status !== 'approved') {
    return { code: 403, msg: '请先开通骑手身份' }
  }

  const city = await matchCity(point)
  if (!city) {
    return { code: 403, msg: '当前所在城市未开通跑腿服务' }
  }

  const radius = Math.min(
    MAX_RADIUS,
    Math.max(500, num(event.radius, num(city.acceptRadius, DEFAULT_RADIUS)))
  )

  // 第一层过滤：只查同城 + 待接单，绝不做全表扫
  // 订单量上千后应改为 geoNear + 2dsphere 索引，现在是 cityCode 收窄 + 服务端算距离
  let scanned = 0
  let list = []
  try {
    const res = await db
      .collection('orders')
      .where({ status: 'pending', cityCode: city.adcode })
      .orderBy('paidAt', 'desc')
      .limit(MAX_SCAN)
      .get()

    const rows = res.data || []
    scanned = rows.length

    for (let i = 0; i < rows.length; i += 1) {
      const o = rows[i]
      if (o._openid === OPENID) continue // 自己发的单不出现在自己的大厅里
      const p = pickPoint(o)
      if (!p) continue
      const d = haversine(point, p)
      if (d > radius) continue
      list.push(brief(o, d))
    }
  } catch (e) {
    console.error('[rider] nearby 查询失败', e)
    return { code: 500, msg: '查询失败，请稍后重试' }
  }

  list.sort((a, b) => a.pickDistance - b.pickDistance)

  return {
    code: 0,
    data: {
      city: { adcode: city.adcode, name: city.name },
      radius,
      rtk: point,
      list: list.slice(0, 30),
      scanned
    }
  }
}

async function handleAccept(event, OPENID) {
  const id = str(event.id, 64)
  if (!id) return { code: 400, msg: '缺少订单 id' }

  const point = normPoint(event.point)
  if (!validPoint(point)) {
    return { code: 400, msg: '接单需要开启定位，请允许位置权限后重试' }
  }

  const rider = await getRider(OPENID)
  if (!rider || rider.status !== 'approved') {
    return { code: 403, msg: '请先开通骑手身份' }
  }

  let doc
  try {
    const res = await db.collection('orders').doc(id).get()
    doc = res && res.data
  } catch (e) {
    return { code: 404, msg: '订单不存在' }
  }
  if (!doc) return { code: 404, msg: '订单不存在' }
  if (doc.status !== 'pending') return { code: 409, msg: '订单已被接走或状态已变化' }
  if (doc._openid === OPENID) return { code: 403, msg: '不能接自己发布的订单' }

  // 第二层：服务端用真实坐标重算，前端传什么都不看
  const p = pickPoint(doc)
  if (!p) return { code: 409, msg: '订单缺少取件坐标，暂时无法接单' }

  const city = await matchCity(point)
  if (!city) return { code: 403, msg: '你当前所在城市未开通跑腿服务' }
  if (String(city.adcode) !== String(doc.cityCode)) {
    return { code: 403, msg: '该订单不在你当前所在的城市' }
  }

  const dist = haversine(point, p)
  const radius = Math.max(num(city.acceptRadius, DEFAULT_RADIUS), num(doc.acceptRadius, 0))
  if (dist > radius) {
    return {
      code: 403,
      msg: `距取件点 ${(dist / 1000).toFixed(1)} km，超出 ${Math.round(radius / 1000)} km 接单范围`
    }
  }

  // 第三层：原子抢单
  const grabbed = await db
    .collection('orders')
    .where({ _id: id, status: 'pending' })
    .update({
      data: {
        status: 'accepted',
        riderOpenid: OPENID,
        riderId: OPENID,
        riderName: rider.name || '',
        riderPhone: rider.phone || '',
        acceptedAt: db.serverDate(),
        acceptDistance: dist,
        updatedAt: db.serverDate()
      }
    })

  if (!grabbed.stats || grabbed.stats.updated !== 1) {
    return { code: 409, msg: '手慢了，订单已被其他骑手接走' }
  }

  await pushLog({
    orderId: id,
    orderNo: doc.orderNo,
    action: 'accept',
    fromStatus: 'pending',
    toStatus: 'accepted',
    actorOpenid: OPENID,
    note: `骑手接单，距取件点 ${dist} m`
  })

  return { code: 0, data: { status: 'accepted', distance: dist } }
}

/* ---------------- 取送流转 ---------------- */

async function move(id, OPENID, fromStatus, toStatus, extra, note) {
  let doc
  try {
    const res = await db.collection('orders').doc(id).get()
    doc = res && res.data
  } catch (e) {
    return { code: 404, msg: '订单不存在' }
  }
  if (!doc) return { code: 404, msg: '订单不存在' }
  if (doc.riderOpenid !== OPENID) return { code: 403, msg: '这不是你接的订单' }
  if (doc.status !== fromStatus) return { code: 409, msg: '订单状态已变化，请刷新' }

  const data = Object.assign({ updatedAt: db.serverDate() }, extra)
  data.status = toStatus

  const r = await db
    .collection('orders')
    .where({ _id: id, riderOpenid: OPENID, status: fromStatus })
    .update({ data })

  if (!r.stats || r.stats.updated !== 1) {
    return { code: 409, msg: '操作失败，订单状态已变化' }
  }

  await pushLog({
    orderId: id,
    orderNo: doc.orderNo,
    action: toStatus,
    fromStatus,
    toStatus,
    actorOpenid: OPENID,
    note
  })

  return { code: 0, data: { status: toStatus } }
}

async function handlePick(event, OPENID) {
  const id = str(event.id, 64)
  if (!id) return { code: 400, msg: '缺少订单 id' }
  return move(id, OPENID, 'accepted', 'picked', { pickedAt: db.serverDate() }, '骑手已取件')
}

async function handleDeliver(event, OPENID) {
  const id = str(event.id, 64)
  if (!id) return { code: 400, msg: '缺少订单 id' }
  return move(id, OPENID, 'picked', 'delivered', { deliveredAt: db.serverDate() }, '骑手已送达')
}

/* ---------------- 我的接单 ---------------- */

async function handleMine(event, OPENID) {
  const status = str(event.status, 20)
  const page = Math.max(0, Math.floor(num(event.page, 0)))
  const size = Math.min(20, Math.max(1, Math.floor(num(event.size, 20))))

  const where = { riderOpenid: OPENID }
  if (status) where.status = status

  const res = await db
    .collection('orders')
    .where(where)
    .orderBy('acceptedAt', 'desc')
    .skip(page * size)
    .limit(size)
    .get()

  const list = (res.data || []).map((o) => brief(o, 0))
  return { code: 0, data: { list, page, size, hasMore: list.length === size } }
}

/* ---------------- 入口 ---------------- */

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { code: 401, msg: '未获取到 OPENID，请在小程序内调用' }

  const action = (event && event.action) || ''
  try {
    if (action === 'apply') return await handleApply(event, OPENID)
    if (action === 'info') return await handleInfo(event, OPENID)
    if (action === 'nearby') return await handleNearby(event, OPENID)
    if (action === 'accept') return await handleAccept(event, OPENID)
    if (action === 'pick') return await handlePick(event, OPENID)
    if (action === 'deliver') return await handleDeliver(event, OPENID)
    if (action === 'mine') return await handleMine(event, OPENID)
    return { code: 400, msg: '未知的 action: ' + action }
  } catch (e) {
    console.error('[rider]', action, e)
    return { code: 500, msg: (e && e.message) || '骑手服务异常' }
  }
}

// 仅供 scripts/ 下的离线测试使用
exports._internal = {
  haversine,
  pickPoint,
  normPoint,
  validPoint,
  brief,
  handleApply,
  handleInfo,
  handleNearby,
  handleAccept,
  handlePick,
  handleDeliver
}
