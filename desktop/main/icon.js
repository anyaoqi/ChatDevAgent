const path = require('node:path');
const { nativeImage } = require('electron');

const logo = nativeImage.createFromPath(path.join(__dirname, '..', 'build', 'icon.png'));

function getBrandIcon(status) {
  if (!status) return logo.resize({ width: 64 });
  // Windows 托盘保留品牌图形，用右下角状态点区分服务状态。位图为 BGRA。
  const image = logo.resize({ width: 32 });
  if (image.isEmpty()) return image;
  const pixels = image.toBitmap();
  const color = status === 'running' ? 0xff2563eb
    : ['config_error', 'start_failed', 'port_conflict'].includes(status) ? 0xffdc2626
    : ['starting', 'restarting', 'draining'].includes(status) ? 0xffd97706 : 0xff64748b;
  for (let y = 20; y < 32; y++) {
    for (let x = 20; x < 32; x++) {
      const radius = Math.hypot(x - 25.5, y - 25.5);
      if (radius < 6) pixels.writeUInt32LE(radius < 4.5 ? color : 0xffffffff, (y * 32 + x) * 4);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: 32, height: 32 });
}

module.exports = { getBrandIcon };
