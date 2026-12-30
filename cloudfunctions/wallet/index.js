// 平台币钱包
//
// 设计约束（来自云开发的现实）：
// 1. 钱包文档 _id 直接用 openid —— 事务只能按 doc(id) 操作，不能 where
// 2. 金额一律整数「分」，不出现浮点数
// 3. 流水 _id 用 bizKey（如 `订单id:pay`），天然防重复记账
// 4. 扣款用条件更新（available >= amount）而不是「先读再写」，避免并发透支

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const COLLECTION = 'wallets'
const LOGS = 'wallet_logs'

// 体验期开关：是否允许用户自助领取测试币。
// 体验版必须开着，否则币花完就卡死；正式版接真实支付前必须改成 false。
const DEV_GRANT_ENABLED = true

// 单次领取上限 / 累计领取上限（分）
const DEV_GRANT_LIMIT = 100000 // 单次最多 1000 元
const DEV_GRANT_TOTAL_CAP = 50000 // 累计最多 500 元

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

async function ensureWallet(openid) {
  let doc = null
  try {
    const r = await db.collection(COLLECTION).doc(openid).get()
    if (r && r.data) doc = r.data
  } catch (e) {
    // 不存在，往下创建
  }

  if (doc) {
    // 老文档可能没有 testGranted 字段。补齐一次，
    // 否则后面按「累计上限」做条件更新时，字段缺失会让条件永远不成立。
    if (doc.testGranted == null) {
      try {
        await db.collection(COLLECTION).doc(openid).update({ data: { testGranted: 0 } })
        doc.testGranted = 0
      } catch (e) {
        console.error('[wallet] 补齐 testGranted 失败', e)
      }
    }
    return doc
  }

  const data = {
    available: 0,
    frozen: 0,
    income: 0,
    testGranted: 0,
    version: 0,
    createdAt: db.serverDate(),
    updatedAt: db.serverDate()
  }
  // doc(id).set() 的 data 不能带 _id
  await db.collection(COLLECTION).doc(openid).set({ data })
  return Object.assign({ _id: openid }, data)
}

function serializeWallet(w) {
  return {
    available: num(w && w.available, 0),
    frozen: num(w && w.frozen, 0),
    income: num(w && w.income, 0),
    testGranted: num(w && w.testGranted, 0),
    version: num(w && w.version, 0)
  }
}

function serializeLog(l) {
  return {
    id: l._id,
    type: l.type || '',
    amount: num(l.amount, 0),
    availableAfter: num(l.availableAfter, 0),
    orderId: l.orderId || '',
    orderNo: l.orderNo || '',
    channel: l.channel || '',
    note: l.note || '',
    createdAt: ts(l.createdAt)
  }
}

/* ---------------- 动作 ---------------- */

async function handleInfo(event, OPENID) {
  let w = await ensureWallet(OPENID)

  // 读一次准确余额（ensureWallet 返回的可能是刚建的初始值）
  try {
    const r = await db.collection(COLLECTION).doc(OPENID).get()
    if (r && r.data) w = r.data
  } catch (e) {}

  let recent = []
  try {
    const res = await db
      .collection(LOGS)
      .where({ openid: OPENID })
      .orderBy('createdAt', 'desc')
      .limit(8)
      .get()
    recent = (res.data || []).map(serializeLog)
  } catch (e) {
    // 集合还没建，返回空
  }

  return {
    code: 0,
    data: {
      wallet: serializeWallet(w),
      recent,
      devGrant: {
        enabled: DEV_GRANT_ENABLED,
        cap: DEV_GRANT_TOTAL_CAP,
        granted: num(w && w.testGranted, 0)
      }
    }
  }
}

async function handleLogs(event, OPENID) {
  const page = Math.max(0, Math.floor(num(event.page, 0)))
  const size = Math.min(50, Math.max(1, Math.floor(num(event.size, 20))))

  const res = await db
    .collection(LOGS)
    .where({ openid: OPENID })
    .orderBy('createdAt', 'desc')
    .skip(page * size)
    .limit(size)
    .get()

  const list = (res.data || []).map(serializeLog)
  return { code: 0, data: { list, page, size, hasMore: list.length === size } }
}

// 体验期专用：给自己领测试币。
// 真正的闸门在这里，不在前端 —— 前端隐藏按钮只是不让用户看见，服务端才是边界。
async function handleDevGrant(event, OPENID) {
  if (!DEV_GRANT_ENABLED) {
    return { code: 403, msg: '体验期已关闭自助领取测试币' }
  }

  const amount = Math.floor(num(event.amount, 0))
  if (!(amount > 0)) return { code: 400, msg: '领取金额必须大于 0' }
  if (amount > DEV_GRANT_LIMIT) {
    return { code: 400, msg: `单次最多 ¥${DEV_GRANT_LIMIT / 100}` }
  }

  const w = await ensureWallet(OPENID)
  const granted = num(w.testGranted, 0)
  if (granted + amount > DEV_GRANT_TOTAL_CAP) {
    return {
      code: 400,
      msg: `测试币累计上限 ¥${DEV_GRANT_TOTAL_CAP / 100}，你已领取 ¥${granted / 100}`
    }
  }

  // 条件里带上累计上限，让数据库保证不会领超 —— 不依赖上面那次读
  const upd = await db
    .collection(COLLECTION)
    .where({ _id: OPENID, testGranted: _.lt(DEV_GRANT_TOTAL_CAP - amount + 1) })
    .update({
      data: {
        available: _.inc(amount),
        testGranted: _.inc(amount),
        version: _.inc(1),
        updatedAt: db.serverDate()
      }
    })

  if (!upd.stats || upd.stats.updated !== 1) {
    const cur = await ensureWallet(OPENID)
    const now = num(cur.testGranted, 0)
    if (now + amount > DEV_GRANT_TOTAL_CAP) {
      return {
        code: 400,
        msg: `测试币累计上限 ¥${DEV_GRANT_TOTAL_CAP / 100}，你已领取 ¥${now / 100}`
      }
    }
    return { code: 409, msg: '领取冲突，请重试' }
  }

  const after = await db.collection(COLLECTION).doc(OPENID).get()
  const available = num(after.data && after.data.available, 0)

  const bizKey = `dev-grant:${OPENID}:${Date.now()}`
  try {
    await db.collection(LOGS).doc(bizKey).set({
      data: {
        bizKey,
        openid: OPENID,
        type: 'grant',
        amount,
        availableAfter: available,
        orderId: '',
        orderNo: '',
        channel: 'dev',
        note: '领取测试币',
        createdAt: db.serverDate()
      }
    })
  } catch (e) {
    console.error('[wallet] 写流水失败', e)
  }

  return {
    code: 0,
    data: { amount, available, testGranted: granted + amount, cap: DEV_GRANT_TOTAL_CAP }
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  if (!OPENID) return { code: 401, msg: '未获取到 OPENID，请在小程序内调用' }

  const action = (event && event.action) || 'info'
  try {
    if (action === 'info') return await handleInfo(event, OPENID)
    if (action === 'logs') return await handleLogs(event, OPENID)
    if (action === 'devGrant') return await handleDevGrant(event, OPENID)
    return { code: 400, msg: '未知的 action: ' + action }
  } catch (e) {
    console.error('[wallet]', action, e)
    return { code: 500, msg: (e && e.message) || '钱包服务异常' }
  }
}
