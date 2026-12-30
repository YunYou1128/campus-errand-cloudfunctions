// 定时任务：清理超时订单
//
// 只做一件事 —— 调 order 云函数的 systemCancel。
// 真正的取消与退款逻辑放在 order 里，避免退款代码出现两份、迟早跑偏。
// 这里的调用没有 OPENID，order 端据此判定为系统调用。

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

exports.main = async () => {
  const startedAt = Date.now()
  try {
    const res = await cloud.callFunction({
      name: 'order',
      data: { action: 'systemCancel' }
    })

    const r = (res && res.result) || {}
    const cost = Date.now() - startedAt

    if (r.code === 0) {
      const d = r.data || {}
      console.log(`[cron] 清理完成 未支付 ${d.unpaid} 单 / 待接单 ${d.pending} 单 / 失败 ${d.failed} 单，耗时 ${cost}ms`)
    } else {
      console.error('[cron] 清理返回异常', JSON.stringify(r))
    }

    return { code: r.code == null ? 500 : r.code, data: r.data || null, cost }
  } catch (e) {
    console.error('[cron] 调用 order.systemCancel 失败', e)
    return { code: 500, msg: (e && e.message) || '定时清理失败' }
  }
}
