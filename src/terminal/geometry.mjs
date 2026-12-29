const calibration = {width:240, height:160}
export const layouts = ['Fit', 'Fill', 'Integer']
export const videoModes = ['Sharp', 'Fast', 'Blocks']

// Aspect is the adapter's display width / height. For a non-square
// pixel system, Fit uses that ratio and Integer needs whole pixels on
// both axes. Keep the ideal rectangle distinct from the cell allocation.
export function pictureSize(w, h, layout = 'Fit', source = calibration) {
  const {width, height, aspect: reported = width / height} = source
  // libretro reports aspect as a float. Recover the exact square-pixel
  // ratio before choosing a zoom, including panes exactly one frame wide.
  const ratio = width / height
  const aspect = reported === Math.fround(ratio) ? ratio : reported
  if (![w, h, width, height, aspect].every(n => Number.isFinite(n) && n > 0) ||
      !Number.isInteger(width) || !Number.isInteger(height) || !layouts.includes(layout))
    throw RangeError('Invalid picture geometry.')
  if (layout === 'Fill') return {width: w, height: h, layout}
  const fitted = Math.min(w / aspect, h)
  let reason
  if (layout === 'Integer') {
    const zoom = Math.floor(fitted / height + 1e-9)
    const horizontal = zoom * height * aspect / width
    if (zoom < 1 || horizontal < 1) reason = 'Integer needs room for a full frame.'
    else if (Math.abs(horizontal - Math.round(horizontal)) > 1e-8)
      reason = 'Integer cannot preserve this pixel aspect.'
    else return {layout, width: width * Math.round(horizontal), height: height * zoom, zoom}
  }
  return {layout: 'Fit', width: fitted * aspect, height: fitted, reason}
}

export function viewport(cols, rows, resolution, layout='Fit', hideHud=false, source, canPad=true) {
  if (![cols, rows].every(n => Number.isSafeInteger(n) && n > 0)) throw RangeError('Invalid pane.')
  const available = Math.max(1, rows - (hideHud ? 0 : 1))
  const measured = Number.isSafeInteger(resolution?.width) && resolution.width >= cols &&
    Number.isSafeInteger(resolution.height) && resolution.height >= rows
  const cw = measured ? resolution.width / cols : 1
  const ch = measured ? resolution.height / rows : 2
  let reason
  if (layout === 'Integer') {
    if (!measured) reason = 'Integer needs measured pane pixels.'
    else if (!Number.isInteger(cw) || !Number.isInteger(ch))
      reason = 'Integer needs a stable whole-pixel grid.'
    else if (!canPad) reason = 'Integer needs exact pixel placement.'
  }
  const ideal = pictureSize(cols * cw, available * ch, reason ? 'Fit' : layout, source)
  const integer = ideal.layout === 'Integer'
  const round = integer ? Math.ceil : Math.round
  const width = Math.min(cols, Math.max(1, round(ideal.width / cw)))
  const height = Math.min(available, Math.max(1, round(ideal.height / ch)))
  const pixelWidth = measured ? Math.round(width * cw) : 0
  const pixelHeight = measured ? Math.round(height * ch) : 0
  const dx = integer ? pixelWidth - ideal.width : 0
  const dy = integer ? pixelHeight - ideal.height : 0
  const padding = dx || dy ? {left: Math.floor(dx/2), right: Math.ceil(dx/2),
    top: Math.floor(dy/2), bottom: Math.ceil(dy/2)} : null
  return {
    width, height, left: Math.floor((cols - width) / 2), top: Math.floor((available - height) / 2),
    pixelWidth, pixelHeight, contentWidth: pixelWidth - dx, contentHeight: pixelHeight - dy, padding,
    layout: ideal.layout, reason: layout === 'Integer' && !integer ? 'Fit · ' + (reason ?? ideal.reason) : undefined,
    zoom: ideal.zoom,
    gridAdjusted: measured && (pixelWidth !== Math.round(ideal.width) || pixelHeight !== Math.round(ideal.height))
  }
}
