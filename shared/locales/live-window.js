'use strict'

;(function () {
  const tables = (globalThis.__LOCALES = globalThis.__LOCALES || {})
  const entries = {
    'pin.live.waiting': ['等待源画面', 'Waiting for the source window', '等待來源畫面'],
    'pin.live.live': ['实时 · {rate} fps · {title}', 'Live · {rate} fps · {title}', '即時 · {rate} fps · {title}'],
    'pin.live.fluid-mode': ['流畅模式', 'Smooth mode', '流暢模式'],
    'pin.live.fluid-status': ['实时 · 流畅 · {title}', 'Live · Smooth · {title}', '即時 · 流暢 · {title}'],
    'pin.live.crop-unavailable': ['源窗口变小，选区暂不可用', 'The selected area is outside the resized window', '來源視窗縮小，選區暫無法使用'],
    'pin.live.snapshot-failed': ['未取到静态画面，请重试', 'Could not capture the current frame. Try again.', '未擷取到靜態畫面，請重試'],
    'pin.live.native-unavailable': ['流畅模式不可用，切换到兼容模式', 'Smooth mode unavailable. Switching to compatible mode.', '流暢模式無法使用，切換到相容模式'],
    'pin.live.pause': ['暂停', 'Pause', '暫停'],
    'pin.live.resume': ['继续／重试', 'Resume or retry', '繼續／重試'],
    'pin.live.reselect': ['重新框选', 'Select again', '重新框選'],
    'pin.live.freeze': ['转为静态', 'Keep as static image', '轉為靜態'],
    'pin.live.close': ['关闭', 'Close', '關閉'],
    'pin.live.paused': ['已暂停', 'Paused', '已暫停'],
    'pin.live.hidden': ['源窗口不可见', 'Source window is hidden', '來源視窗不可見'],
    'pin.live.locked': ['屏幕已锁定', 'Screen is locked', '螢幕已鎖定'],
    'pin.live.closed': ['源窗口已关闭', 'Source window closed', '來源視窗已關閉'],
    'pin.live.unavailable': ['来源不可用', 'Source unavailable', '來源無法使用'],
    'pin.live.retrying': ['正在重新连接', 'Reconnecting', '正在重新連線'],
    'pin.live.static': ['静态图', 'Static image', '靜態圖'],
    'pin.live.follow': ['跟随窗口', 'Follow window', '跟隨視窗'],
    'pin.live.confirm-selection': [
      '选区跨出「{title}」的客户区。跟随其 {width} × {height} 像素的交集？',
      'The selection extends outside {title}. Follow the {width} × {height} pixel intersection?',
      '選區跨出「{title}」的用戶區。跟隨其 {width} × {height} 像素的交集？'
    ]
  }
  for (const [index, language] of ['zh-CN', 'en-US', 'zh-TW'].entries()) {
    const table = (tables[language] = tables[language] || {})
    for (const [key, values] of Object.entries(entries)) table[key] = values[index]
  }
})()
