'use strict'

const { loginItemSettings } = require('../../services/tray-only-launch')
const { buildNativeToolbarConfig } = require('../../services/selection-toolbar-config')

function createSettingsEffects(deps) {
  const {
    app,
    registerShortcuts,
    applyGameModeState,
    createTrayIcon,
    getUpdateService,
    ocrServiceRef,
    getOcrService,
    broadcastActionAppearance,
    searchDomain,
    selectionHookServiceRef,
    syncConversationStore = null,
    broadcastInterfaceLanguage = null,
    log
  } = deps

  function applyClipboardSettings(clipboardToggled, settings) {
    if (clipboardToggled && settings.clipboard?.enabled) deps.applySelectionEnabled?.()
    deps.getClipboardDomain?.()?.applySettings().then(() => {
      if (clipboardToggled && !settings.clipboard?.enabled) deps.applySelectionEnabled?.()
    }).catch(() => {})
  }

  const updateEffects = [
    {
      id: 'shortcuts',
      when: (patch) => !!patch.shortcuts,
      run: () => registerShortcuts()
    },
    {
      id: 'system.autoStart',
      when: (patch) => patch.system?.autoStart !== undefined,
      run: (_patch, settings) => app.setLoginItemSettings(loginItemSettings(settings.system.autoStart))
    },
    {
      id: 'system.gameMode',
      when: (patch) => patch.system?.gameMode !== undefined,
      run: (_patch, settings) => applyGameModeState(settings.system.gameMode, 'settings-update')
    },
    {
      id: 'system.enableTray',
      // gameMode already rebuilds the tray; avoid double work in the same update
      when: (patch) => patch.system?.gameMode === undefined && patch.system?.enableTray !== undefined,
      run: () => createTrayIcon()
    },
    {
      // The tray's capture auto-hide checkbox mirrors this setting, and the tray
      // template resolves its checked state at build time.
      id: 'screenshot.hideMainWindowOnCapture',
      when: (patch) => patch.screenshot?.hideMainWindowOnCapture !== undefined,
      run: () => createTrayIcon()
    },
    {
      id: 'system.updateChannel',
      when: (patch) => patch.system?.updateChannel !== undefined,
      run: (_patch, settings) => getUpdateService()?.setChannel(settings.system.updateChannel)
    },
    {
      // D01 (2026-11-24 architecture review): the scheduled check is opt-in, so this
      // effect is the switch that both arms the timer and disarms it. Enabling has to
      // resolve the lazily created service (that is what constructs the updater);
      // disabling must NOT construct one - peek only, so turning the switch off on a
      // session that never checked anything still touches nothing.
      id: 'system.autoCheckUpdates',
      when: (patch) => patch.system?.autoCheckUpdates !== undefined,
      run: (_patch, settings) => {
        const enabled = settings.system.autoCheckUpdates === true
        const service = enabled ? getUpdateService() : deps.peekUpdateService?.()
        service?.setAutoCheckEnabled(enabled)
      }
    },
    {
      id: 'plugins.ocr.off',
      when: (patch) => patch.plugins?.ocr === false,
      run: () => {
        // Retain the stopped service so a rapid re-enable, migration or quit
        // can await the same model-handle and child-process cleanup.
        ocrServiceRef.get()?.stop({ clearCaches: true })
      }
    },
    {
      id: 'plugins.ocr.hotStart',
      // Enabling the OCR plugin, or flipping the hot-start preference on its own,
      // has to reach the live service. The old gate only matched
      // `plugins.ocr === true`, so changing `ocr.hotStart` alone did nothing.
      when: (patch) => patch.plugins?.ocr === true || patch.ocr?.hotStart !== undefined,
      run: (patch, settings) => {
        const enabled = settings.plugins?.ocr !== false
        if (enabled && settings.ocr?.hotStart !== false) {
          getOcrService().ensureStarted().catch((error) => log('OCR hot start failed:', error.message))
          return
        }
        // Turning prewarming off must not kill an active recognition; only an
        // idle service is stopped (see OcrService#stopIfIdle).
        if (patch.ocr?.hotStart === false) ocrServiceRef.get()?.stopIfIdle()
      }
    },
    {
      id: 'ocr.idleTimeoutMs',
      // The service snapshots idleTimeoutMs at construction, so a settings change
      // has to reach the live instance or the new value only applies after a
      // restart. Invalid values are ignored by setIdleTimeoutMs itself.
      when: (patch) => patch.ocr?.idleTimeoutMs !== undefined,
      run: (_patch, settings) => ocrServiceRef.get()?.setIdleTimeoutMs(settings.ocr?.idleTimeoutMs)
    },
    {
      id: 'appearance',
      when: (patch) => patch.theme !== undefined || patch.mainColor !== undefined,
      run: (_patch, settings) => broadcastActionAppearance(settings)
    },
    {
      // P0-1-T2: the language reaches already-open windows as a broadcast, the
      // same shape as `appearance`. `i18n:language` is main -> renderer, so it is
      // deliberately absent from IPC_SURFACES (plan §2.2, correction 1); the
      // renderer re-scans the DOM on receipt.
      id: 'language',
      when: (patch) => patch.language !== undefined,
      run: (_patch, settings) => broadcastInterfaceLanguage?.(settings?.language)
    },
    {
      // The tray template resolves its labels when it is built, so a language change has to
      // rebuild it; the broadcast above only reaches renderer windows.
      id: 'language.tray',
      when: (patch) => patch.language !== undefined,
      run: () => createTrayIcon()
    },
    {
      id: 'search',
      when: (patch) => !!patch.search,
      run: () => searchDomain?.notifySettingsChanged()
    },
    {
      id: 'clipboard',
      when: (patch) => !!patch.clipboard,
      run: (patch, settings) => {
        applyClipboardSettings(patch.clipboard.enabled !== undefined, settings)
        createTrayIcon()
      }
    },
    {
      id: 'clipboard.appearance',
      when: (patch) => patch.theme !== undefined || patch.mainColor !== undefined || patch.language !== undefined,
      run: () => deps.getClipboardDomain?.()?.notifyAppearance()
    },
    {
      id: 'selectionToolbar.clipboardFallback',
      when: (patch) => patch.selectionToolbar?.clipboardFallback !== undefined,
      run: (_patch, settings) => {
        selectionHookServiceRef.get()?.updateStartOptions({
          enableClipboard: settings.selectionToolbar.clipboardFallback
        })
        // The native host serves the copy fallback itself now; a refresh keeps
        // the two hosts' start options in sync without forcing a restart.
        selectionHookServiceRef.refresh?.()
      }
    },
    {
      // Native backend: every patch that can change what the strip renders is
      // pushed as a complete policy object. The legacy host ignores the key.
      id: 'selectionToolbar.native',
      when: (patch) => !!patch.selectionToolbar || patch.language !== undefined
        || patch.theme !== undefined || patch.mainColor !== undefined || patch.borderRadius !== undefined,
      run: (_patch, settings) => {
        selectionHookServiceRef.get()?.syncNativeToolbarConfig?.(buildNativeToolbarConfig(settings))
      }
    },
    {
      id: 'selectionToolbar.enabled',
      when: (patch) => patch.selectionToolbar?.enabled !== undefined,
      run: () => deps.applySelectionEnabled?.()
    },
    {
      id: 'selectionToolbar.conversation.persist',
      // Switching saving off has to delete what was already written, and
      // switching it on has to enforce the cap. Both are the store's job, so the
      // page only writes the setting.
      when: (patch) => patch.selectionToolbar?.conversation?.persist !== undefined,
      run: () => syncConversationStore?.()
    }
  ]

  const resetEffects = [
    { id: 'clipboard', run: (settings) => applyClipboardSettings(true, settings) },
    { id: 'system.gameMode', run: (settings) => applyGameModeState(settings.system.gameMode, 'settings-reset') },
    { id: 'appearance', run: (settings) => broadcastActionAppearance(settings) },
    // A reset restores `language` to its default, so open windows have to be
    // told about it exactly like an update does.
    { id: 'language', run: (settings) => broadcastInterfaceLanguage?.(settings?.language) },
    // Same reason as the update path: the tray resolves its labels at build time.
    { id: 'language.tray', run: () => createTrayIcon() },
    // Restoring the defaults turns the capture auto-hide switch back on, and the
    // tray checkbox is a snapshot; rebuild it with the rest of the reset.
    { id: 'screenshot.hideMainWindowOnCapture', run: () => createTrayIcon() },
    { id: 'system.updateChannel', run: (settings) => getUpdateService()?.setChannel(settings.system.updateChannel) },
    // D01 (plan item 03): restoring the defaults turns the scheduled check back off, so the
    // reset has to run the SAME arm/disarm logic as the switch. Without it the saved setting
    // says "off" while the timer armed by the pre-reset value keeps talking to the feed.
    {
      id: 'system.autoCheckUpdates',
      run: (settings) => {
        const enabled = settings.system?.autoCheckUpdates === true
        const service = enabled ? getUpdateService() : deps.peekUpdateService?.()
        service?.setAutoCheckEnabled(enabled)
      }
    },
    {
      id: 'selectionToolbar.clipboardFallback',
      run: (settings) => {
        selectionHookServiceRef.get()?.updateStartOptions({
          enableClipboard: settings.selectionToolbar.clipboardFallback
        })
        selectionHookServiceRef.refresh?.()
      }
    },
    {
      id: 'selectionToolbar.native',
      run: (settings) => {
        selectionHookServiceRef.get()?.syncNativeToolbarConfig?.(buildNativeToolbarConfig(settings))
      }
    },
    { id: 'selectionToolbar.enabled', run: () => deps.applySelectionEnabled?.() },
    { id: 'search', run: () => searchDomain?.notifySettingsChanged() }
  ]

  function applyUpdate(patch, settings) {
    for (const effect of updateEffects) {
      if (effect.when(patch, settings)) effect.run(patch, settings)
    }
  }

  function applyReset(settings) {
    for (const effect of resetEffects) {
      effect.run(settings)
    }
  }

  function listUpdateEffectIds() {
    return updateEffects.map((effect) => effect.id)
  }

  return {
    applyUpdate,
    applyReset,
    listUpdateEffectIds,
    updateEffects,
    resetEffects
  }
}

module.exports = {
  createSettingsEffects
}
