const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

let ipQuery = null

function getIpQuery() {
  if (!ipQuery) {
    const mod = require('ip2region')
    const IP2Region = mod.default || mod
    ipQuery = new IP2Region({ disableIpv6: true })
  }
  return ipQuery
}

// 地理能力入口：
//   action = 'reverse'  坐标 -> 省市区/adcode（腾讯位置服务，Key 从环境变量读）
//   action = 'distance' 两点距离（Haversine，米）
//   action = 'ip'       IP 归属地（ip2region 离线库，包内自带数据）
exports.main = async (event = {}) => {
  const { action } = event

  if (action === 'distance') {
    const { from, to } = event
    return { code: 0, data: { meters: haversine(from, to) } }
  }

  if (action === 'ip') {
    const ip = event.ip || cloud.getWXContext().CLIENTIP || ''
    if (!ip) return { code: 400, msg: '缺少 IP' }
    try {
      return { code: 0, data: { ip, region: getIpQuery().search(ip) } }
    } catch (e) {
      return { code: 500, msg: e.message }
    }
  }

  return { code: 501, msg: `geo.${action || 'unknown'} 尚未实现` }
}

function haversine(a, b) {
  const R = 6371000
  const rad = (d) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return Math.round(2 * R * Math.asin(Math.sqrt(s)))
}
