// 员工端原生页面调用的 API 源，也是扫码固定入口白名单的前缀。
// 本机联调可改成 http://127.0.0.1:5001 或局域网地址（不能带尾斜杠）。
const h5Origin = 'https://fcc.canteen.ezio.wang';

// 固定入口二维码只允许这两个完整链接。
const scanPaths = ['/payment-code', '/self-service'];

const httpsOrigin = /^https:\/\/(?:[a-z0-9-]+\.)+[a-z0-9-]+$/i;
// 真机调试时微信调试模式会跳过域名校验；这里额外允许本机和 RFC1918 局域网地址。
const localOrigin = /^http:\/\/(?:127\.0\.0\.1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}):\d{1,5}$/;

function originAllowed(origin) {
  return typeof origin === 'string' && origin === origin.trim() &&
    (httpsOrigin.test(origin) || localOrigin.test(origin));
}

function scanPath(q) {
  try {
    const link = decodeURIComponent(q);
    // 微信传入的是完整链接。只用它匹配白名单，加载地址始终由本地配置生成。
    return scanPaths.find(path => link === h5Origin + path);
  } catch (error) {
    return undefined;
  }
}

module.exports = {
  h5Origin,
  scanPaths,
  originAllowed,
  scanPath,
};
