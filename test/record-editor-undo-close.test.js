'use strict'

// Round 32 native record-editor parity: timeline undo/redo (a bounded kept-range
// snapshot stack with Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z and the Undo/Redo buttons) and
// the OS close-request draft flush (Alt+F4 / taskbar Close cancels the close until
// the dirty draft save reply lands; the editor is no longer a blur-to-close popup).

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { readSource } = require('./helpers/source-read')

const root = path.join(__dirname, '..')

function editorSource() {
  return readSource('native/gui/src/aux_record_editor.rs')
}

function auxSource() {
  return readSource('native/gui/src/auxiliary.rs')
}

function blockAt(source, needle, size = 2200) {
  const at = source.indexOf(needle)
  assert.notEqual(at, -1, `missing source marker: ${needle}`)
  return source.slice(at, at + size)
}

test('the record editor keeps a bounded kept-range undo/redo snapshot stack', () => {
  const editor = editorSource()
  assert.ok(editor.includes('pub const HISTORY_LIMIT: usize = 50;'), 'HISTORY_LIMIT mirrors the WebView trim controller')
  for (const signature of [
    'pub fn can_undo(&self) -> bool',
    'pub fn can_redo(&self) -> bool',
    'pub fn begin_edit(&mut self)',
    'pub fn commit_edit(&mut self) -> bool',
    'pub fn undo(&mut self) -> bool',
    'pub fn redo(&mut self) -> bool'
  ]) {
    assert.ok(editor.includes(signature), `aux_record_editor.rs is missing ${signature}`)
  }
  assert.match(editor, /undo_stack: Vec<Vec<KeepRange>>/)
  assert.match(editor, /redo_stack: Vec<Vec<KeepRange>>/)
  assert.match(editor, /edit_snapshot: Option<Vec<KeepRange>>/)
  assert.ok(editor.includes('if self.undo_stack.len() > HISTORY_LIMIT {'), 'the undo stack is capped')
  assert.ok(editor.includes('self.redo_stack.clear();'), 'a fresh edit drops the redo branch')
})

test('split, delete, reset and boundary moves all record undo snapshots', () => {
  const editor = editorSource()
  const split = blockAt(editor, 'pub fn split_at_cursor(&mut self) -> bool', 900)
  assert.ok(split.includes('let before = self.keep_ranges.clone();'))
  assert.ok(split.includes('self.push_undo(before);'), 'split records the pre-split ranges')
  const deleteBlock = blockAt(editor, 'pub fn delete_active_range(&mut self) -> bool', 700)
  assert.ok(deleteBlock.includes('self.push_undo(before);'), 'delete records the removed segment')
  const reset = blockAt(editor, 'pub fn reset_range(&mut self, payload: &RecordEditorPayload)', 700)
  assert.ok(reset.includes('self.push_undo(before);'), 'reset records the previous ranges')
  const boundary = blockAt(editor, 'pub fn move_boundary(', 1800)
  assert.ok(boundary.includes('let before = self.snapshot_for_edit();'))
  assert.ok(boundary.includes('self.finish_edit_snapshot(before);'))
  const junction = blockAt(editor, 'pub fn move_junction(', 1000)
  assert.ok(junction.includes('self.snapshot_for_edit()'))
  assert.ok(junction.includes('self.finish_edit_snapshot(before);'))
  assert.match(editor, /fn snapshot_for_edit\(&self\) -> Option<Vec<KeepRange>>[\s\S]{0,120}self\.edit_snapshot\.is_some\(\)/)
  assert.ok(editor.includes('state.begin_edit();'), 'a boundary drag opens one gesture snapshot')
  assert.ok(editor.includes('state.commit_edit();'), 'the drag end commits that snapshot')
})

test('the undo/redo buttons and the Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z shortcuts are wired', () => {
  const editor = editorSource()
  assert.ok(editor.includes('recording.editor.timeline.undo'), 'the Undo button uses the shared locale key')
  assert.ok(editor.includes('recording.editor.timeline.redo'), 'the Redo button uses the shared locale key')
  assert.match(editor, /ui\.add_enabled_ui\(state\.can_undo\(\)/)
  assert.match(editor, /ui\.add_enabled_ui\(state\.can_redo\(\)/)
  assert.ok(editor.includes('fn undo_shortcut_pressed(ui: &Ui) -> bool'))
  assert.ok(editor.includes('fn redo_shortcut_pressed(ui: &Ui) -> bool'))
  assert.match(editor, /Modifiers::CTRL \| egui::Modifiers::SHIFT[\s\S]{0,80}egui::Key::Z/)
  assert.match(editor, /egui::Modifiers::CTRL[\s\S]{0,60}egui::Key::Y/)
  const shortcut = blockAt(editor, 'if !state.rename_active {', 1100)
  assert.ok(shortcut.includes('if redo_shortcut_pressed(ui) {'), 'redo is checked before undo (Ctrl+Shift+Z)')
  assert.ok(shortcut.includes('} else if undo_shortcut_pressed(ui) && state.undo() {'))
  assert.ok(shortcut.includes('state.mark_draft_dirty(now_s);'), 'undo goes through the draft autosave')
  const locales = require(path.join(root, 'native', 'gui', 'assets', 'locales.json'))
  assert.equal(locales['zh-CN']['recording.editor.timeline.undo'], '撤销')
  assert.equal(locales['en-US']['recording.editor.timeline.redo'], 'Redo')
})

test('an OS close request cancels the close and flushes the dirty draft first', () => {
  const aux = auxSource()
  assert.ok(aux.includes('input.viewport().close_requested()'), 'the record editor inspects the viewport close request')
  assert.ok(aux.includes('ViewportCommand::CancelClose'), 'a dirty close request is cancelled until the save reply')
  const handler = blockAt(aux, '// OS close (Alt+F4', 1400)
  assert.ok(handler.includes('self.kind == "record-editor"'), 'only the record editor flushes the draft on OS close')
  assert.ok(handler.includes('.request_close(ctx.input(|input| input.time))'), 'the OS close reuses the Esc/Close request_close path')
  assert.ok(handler.includes('ctx.request_repaint();'), 'the queued draft save can run on the next frame')
  assert.ok(aux.includes('take_close_after_save()'), 'the save reply handler closes the window after the flush')
})

test('Back / Rerecord / Open in web editor flush a dirty draft before the action', () => {
  const editor = editorSource()
  assert.ok(editor.includes('pub pending_after_save: Option<RecordEditorAction>'))
  assert.ok(editor.includes('fn defer_action_when_dirty('), 'the dirty-draft gate is shared by the three actions')
  for (const action of ['Back', 'Rerecord', 'OpenWebView']) {
    assert.ok(
      editor.includes(`defer_action_when_dirty(state, now_s, RecordEditorAction::${action})`),
      `${action} goes through the draft flush gate`
    )
  }
  const gate = blockAt(editor, 'fn defer_action_when_dirty(', 900)
  assert.ok(gate.includes('if state.request_close(now_s) {'), 'a clean draft still emits the action immediately')
  assert.ok(gate.includes('state.pending_after_save = Some(action);'))
  assert.match(editor, /pending_after_save\.is_some\(\)\s*&&\s*!state\.has_unsaved_trim\(\)/)
  assert.ok(editor.includes('state.pending_after_save.take().unwrap_or_default()'))
  const aux = auxSource()
  assert.ok(
    aux.includes('self.record_editor_state.pending_after_save.is_none()'),
    'the save reply handler stays open for a deferred action instead of closing'
  )
})

test('the record editor is a normal document window and does not quit on blur', () => {
  const aux = auxSource()
  assert.ok(aux.includes('let quit_on_blur = quit_on_blur && kind != "record-editor";'), 'record-editor is excluded from blur-close')
  assert.match(aux, /let quit_on_blur = [^;]*kind != "capture-toolbar"[^;]*kind != "long-capture-controller";/)
})
