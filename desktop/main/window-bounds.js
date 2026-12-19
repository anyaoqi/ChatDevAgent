function rectIntersection(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return {
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}

/**
 * 校验并归一化窗口坐标与尺寸，避免拔掉外接显示器后窗口在屏幕外打开
 */
function resolveVisibleWindowBounds(
  savedBounds,
  displays = [],
  defaults = { width: 1180, height: 760, minWidth: 960, minHeight: 620 },
) {
  const minWidth = defaults.minWidth || 960;
  const minHeight = defaults.minHeight || 620;
  const defWidth = defaults.width || 1180;
  const defHeight = defaults.height || 760;

  const raw = savedBounds && typeof savedBounds === 'object' ? savedBounds : {};
  let width = Number.isFinite(raw.width) && raw.width >= 640 ? Math.round(raw.width) : defWidth;
  let height = Number.isFinite(raw.height) && raw.height >= 480 ? Math.round(raw.height) : defHeight;
  width = Math.max(minWidth, width);
  height = Math.max(minHeight, height);

  const list = Array.isArray(displays) ? displays.filter((d) => d && d.workArea) : [];
  const primaryArea = list[0]?.workArea || null;

  if (Number.isFinite(raw.x) && Number.isFinite(raw.y) && list.length > 0) {
    const x = Math.round(raw.x);
    const y = Math.round(raw.y);
    const winRect = { x, y, width, height };
    const matched = list.find((d) => {
      const wa = d.workArea;
      const inter = rectIntersection(winRect, wa);
      return inter.width >= 100 && inter.height >= 80 && y >= wa.y - 20;
    });
    if (matched) {
      const floorW = Math.min(minWidth, matched.workArea.width);
      const floorH = Math.min(minHeight, matched.workArea.height);
      return {
        x,
        y,
        width: Math.max(floorW, Math.min(width, matched.workArea.width)),
        height: Math.max(floorH, Math.min(height, matched.workArea.height)),
      };
    }
  }

  if (primaryArea) {
    const floorW = Math.min(minWidth, primaryArea.width);
    const floorH = Math.min(minHeight, primaryArea.height);
    width = Math.max(floorW, Math.min(width, primaryArea.width));
    height = Math.max(floorH, Math.min(height, primaryArea.height));
  }
  return { width, height };
}

module.exports = { resolveVisibleWindowBounds };
