//! Pure geometry: toolbar anchoring, placement and button layout.
//!
//! Ported from `main/domains/selection/anchor.js` and `toolbar/toolbar-utils.js`
//! so the native strip lands exactly where the Electron one did:
//!   * the hook reports physical screen pixels and the anchor is converted to DIP
//!     exactly once (double-converting was a real mixed-DPI defect);
//!   * orientation comes from the first/last line bottoms;
//!   * placement clamps against the target monitor's work area;
//!   * the window width is computed by the main process, and the same per-button
//!     width formula is reproduced here so the buttons fill it without a layout
//!     pass that could disagree with it.
//!
//! Everything in this module is display-independent and unit tested.

use crate::protocol::{Point, ToolbarAction};

pub const HOOK_OFFSET_MOUSE_SINGLE: f64 = 16.0;
pub const HOOK_OFFSET_SELECTION_BOTTOM: f64 = 4.0;

// toolbar/toolbar.html box model, in DIP.
const BORDER: f64 = 1.0;
const PADDING_X: f64 = 6.0;
const PADDING_Y: f64 = 4.0;
const BUTTON_HEIGHT: f64 = 30.0;
const BUTTON_MIN_WIDTH: f64 = 70.0;
const BUTTON_MAX_WIDTH: f64 = 126.0;
const BUTTON_TEXT_COST: f64 = 46.0;
const BUTTON_CHAR_WIDTH: f64 = 14.0;
const LED_WIDTH: f64 = 6.0;
const LED_MARGIN_LEFT: f64 = 2.0;
const LED_MARGIN_RIGHT: f64 = 5.0;
const SEPARATOR_WIDTH: f64 = 1.0;
const SEPARATOR_MARGIN: f64 = 2.0;
const GAP: f64 = 3.0;
// The CSS gives a button a 62px flex-basis and this is the width the strip was
// budgeted with; the two differ because the width formula adds the icon cost.
const BUTTON_MIN_RENDERED: f64 = 70.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Orientation {
    BottomMiddle,
    BottomLeft,
    TopRight,
    BottomRight,
}

impl Orientation {
    pub fn as_str(self) -> &'static str {
        match self {
            Orientation::BottomMiddle => "bottomMiddle",
            Orientation::BottomLeft => "bottomLeft",
            Orientation::TopRight => "topRight",
            Orientation::BottomRight => "bottomRight",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AnchorSource {
    Hook,
    Cursor,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PointF {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RectI {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RectF {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Anchor {
    pub ref_point: PointF,
    pub orientation: Orientation,
    pub source: AnchorSource,
}

pub fn valid_coord(point: Point) -> bool {
    point.is_valid()
}

/// Mirrors `orientationFor` in anchor.js.
pub fn orientation_for(start_bottom: Point, end_bottom: Point, dead_zone: f64) -> Option<Orientation> {
    if !valid_coord(start_bottom) || !valid_coord(end_bottom) {
        return None;
    }
    let delta = f64::from(end_bottom.y) - f64::from(start_bottom.y);
    if delta > dead_zone {
        Some(Orientation::BottomLeft)
    } else if delta < -dead_zone {
        Some(Orientation::TopRight)
    } else {
        Some(Orientation::BottomRight)
    }
}

/// Mirrors `resolveSelectionAnchor` in anchor.js. The result is DIP.
pub fn resolve_anchor(
    pos_level: u32,
    start_bottom: Point,
    end_bottom: Point,
    mouse_pos_end: Point,
    cursor_phys: Point,
    scale: f64,
) -> Anchor {
    let cursor = PointF {
        x: f64::from(cursor_phys.x) / scale,
        y: f64::from(cursor_phys.y) / scale,
    };
    let mut anchor: Option<Point> = None;
    let mut orientation = Orientation::BottomMiddle;
    let mut offset_dip = 0.0;

    match pos_level {
        1 => {
            if valid_coord(mouse_pos_end) {
                anchor = Some(mouse_pos_end);
                offset_dip = HOOK_OFFSET_MOUSE_SINGLE;
            }
        }
        2 => {
            if valid_coord(mouse_pos_end) {
                anchor = Some(mouse_pos_end);
            }
            if let Some(next) = orientation_for(start_bottom, end_bottom, 10.0) {
                orientation = next;
            }
        }
        level if level > 2 => {
            if valid_coord(end_bottom) {
                anchor = Some(end_bottom);
                offset_dip = HOOK_OFFSET_SELECTION_BOTTOM;
            } else if valid_coord(mouse_pos_end) {
                anchor = Some(mouse_pos_end);
            }
            if let Some(next) = orientation_for(start_bottom, end_bottom, 0.0) {
                orientation = next;
            }
        }
        _ => {}
    }

    let Some(anchor) = anchor else {
        return Anchor { ref_point: cursor, orientation, source: AnchorSource::Cursor };
    };
    Anchor {
        ref_point: PointF {
            x: f64::from(anchor.x) / scale,
            y: f64::from(anchor.y) / scale + offset_dip,
        },
        orientation,
        source: AnchorSource::Hook,
    }
}

/// Mirrors `calculateToolbarPosition` in main/domains/selection/index.js.
/// The work area and the result are physical pixels; `scale` belongs to the
/// target monitor. The clamp runs in DIP exactly like the Electron path, then the
/// result is rounded back to physical pixels for `SetWindowPos`.
pub fn place_toolbar(
    anchor: &Anchor,
    width_dip: f64,
    height_dip: f64,
    work_area: RectI,
    scale: f64,
) -> Point {
    let mut x = anchor.ref_point.x - width_dip / 2.0;
    let mut y = anchor.ref_point.y;
    match anchor.orientation {
        Orientation::TopRight => {
            x = anchor.ref_point.x;
            y = anchor.ref_point.y - height_dip;
        }
        Orientation::BottomLeft => x = anchor.ref_point.x - width_dip,
        Orientation::BottomRight => x = anchor.ref_point.x,
        Orientation::BottomMiddle => {}
    }
    let area_x = f64::from(work_area.x) / scale;
    let area_y = f64::from(work_area.y) / scale;
    let area_w = f64::from(work_area.width) / scale;
    let area_h = f64::from(work_area.height) / scale;
    x = x.max(area_x).min(area_x + area_w - width_dip).round();
    y = y.max(area_y).min(area_y + area_h - height_dip).round();
    Point { x: (x * scale).round() as i32, y: (y * scale).round() as i32 }
}

/// Character count the width formula uses: `Array.from(label).length` on the JS
/// side, i.e. Unicode scalar values, not UTF-16 code units.
pub fn label_characters(label: &str) -> usize {
    label.chars().count()
}

pub fn button_width_dip(label: &str) -> f64 {
    BUTTON_TEXT_COST + label_characters(label) as f64 * BUTTON_CHAR_WIDTH
}

pub fn buttons_width_dip(actions: &[ToolbarAction]) -> f64 {
    actions.iter().map(|action| button_width_dip(&action.label).clamp(BUTTON_MIN_WIDTH, BUTTON_MAX_WIDTH)).sum()
}

/// Total strip width for an action list, byte-for-byte the arithmetic of
/// `getToolbarWidth` (which the main process uses to size the window).
pub fn toolbar_width_dip(actions: &[ToolbarAction]) -> f64 {
    if actions.is_empty() {
        return 0.0;
    }
    let count = actions.len() as f64;
    let chrome = 2.0 * BORDER + 2.0 * PADDING_X + LED_WIDTH + LED_MARGIN_LEFT + LED_MARGIN_RIGHT
        + (count - 1.0) * (SEPARATOR_WIDTH + 2.0 * SEPARATOR_MARGIN)
        + (2.0 * count - 1.0) * GAP;
    chrome + buttons_width_dip(actions)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ButtonRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolbarLayout {
    pub width: f64,
    pub height: f64,
    pub led: RectF,
    pub separators: Vec<RectF>,
    pub buttons: Vec<ButtonRect>,
}

impl ToolbarLayout {
    /// Hit test in DIP relative to the window origin.
    pub fn hit_test(&self, x: f64, y: f64) -> Option<usize> {
        self.buttons.iter().position(|button| {
            x >= button.x && x <= button.x + button.width && y >= button.y && y <= button.y + button.height
        })
    }

    pub fn button(&self, index: usize) -> Option<ButtonRect> {
        self.buttons.get(index).copied()
    }
}

/// Computes child rectangles in DIP. `width` is authoritative (the main process
/// sized the window); if the per-button formula and `width` ever disagree (a
/// stylesheet or formula change that forgot the native port), the difference is
/// absorbed by the last button instead of letting the strip overflow.
pub fn compute_layout(actions: &[ToolbarAction], width: f64, height: f64) -> ToolbarLayout {
    let mut buttons: Vec<ButtonRect> = Vec::with_capacity(actions.len());
    let mut separators: Vec<RectF> = Vec::new();
    if actions.is_empty() {
        return ToolbarLayout { width, height, led: RectF { x: 0.0, y: 0.0, width: 0.0, height: 0.0 }, separators, buttons };
    }
    // Vertical: border-box strip height, content centred.
    let content_top = BORDER + PADDING_Y;
    let content_height = height - 2.0 * BORDER - 2.0 * PADDING_Y;
    let button_height = BUTTON_HEIGHT.min(content_height.max(0.0));
    let button_y = content_top + (content_height - button_height) / 2.0;

    let mut cursor = BORDER + PADDING_X;
    // Status LED: margin-left 2, 6 wide, margin-right 5.
    cursor += LED_MARGIN_LEFT;
    let led_center_y = height / 2.0;
    let led = RectF { x: cursor, y: led_center_y - LED_WIDTH / 2.0, width: LED_WIDTH, height: LED_WIDTH };
    cursor += LED_WIDTH + LED_MARGIN_RIGHT;

    let target_buttons = width
        - 2.0 * BORDER
        - 2.0 * PADDING_X
        - LED_WIDTH
        - LED_MARGIN_LEFT
        - LED_MARGIN_RIGHT
        - (actions.len() as f64 - 1.0) * (SEPARATOR_WIDTH + 2.0 * SEPARATOR_MARGIN)
        - (2.0 * actions.len() as f64 - 1.0) * GAP;
    let formula: Vec<f64> = actions
        .iter()
        .map(|action| button_width_dip(&action.label).clamp(BUTTON_MIN_WIDTH, BUTTON_MAX_WIDTH).max(BUTTON_MIN_RENDERED))
        .collect();
    let formula_sum: f64 = formula.iter().sum();
    let mut widths = formula;
    if (formula_sum - target_buttons).abs() > 0.5 {
        let last = widths.len() - 1;
        widths[last] = (widths[last] + (target_buttons - formula_sum)).max(0.0);
    }
    for (index, button_width) in widths.iter().enumerate() {
        if index > 0 {
            // gap + separator (1 + 2 margins)
            cursor += GAP + SEPARATOR_MARGIN;
            separators.push(RectF {
                x: cursor,
                y: (height - 16.0) / 2.0,
                width: SEPARATOR_WIDTH,
                height: 16.0,
            });
            cursor += SEPARATOR_WIDTH + SEPARATOR_MARGIN;
        }
        cursor += GAP;
        buttons.push(ButtonRect { x: cursor, y: button_y, width: *button_width, height: button_height });
        cursor += button_width;
    }
    ToolbarLayout { width, height, led, separators, buttons }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn action(id: &str, label: &str) -> ToolbarAction {
        ToolbarAction { id: id.into(), label: label.into(), icon: id.into(), kind: "local".into() }
    }

    // toolbar-utils.test.js: the width formula is a compatibility contract with
    // the Electron renderer, so the native port is pinned to the same numbers.
    // toolbar-utils.test.js pins the JS numbers these must match.
    const TWENTY: &str = "toolbar.actions.copy";

    #[test]
    fn toolbar_width_matches_the_js_formula() {
        assert_eq!(toolbar_width_dip(&[]), 0.0);
        // A 20-character label hits the 126 DIP cap: 126 + 30 chrome.
        assert_eq!(toolbar_width_dip(&[action("copy", TWENTY)]), 156.0);
        let four = vec![
            action("copy", TWENTY),
            action("search", TWENTY),
            action("translate", TWENTY),
            action("explain", TWENTY),
        ];
        assert_eq!(toolbar_width_dip(&four), 567.0);
        // Two-character localised labels stay at the 70 DIP floor.
        let localised = vec![action("copy", "复制")];
        assert_eq!(toolbar_width_dip(&localised), 104.0);
    }

    #[test]
    fn short_labels_use_the_70_dip_floor_and_long_ones_the_126_cap() {
        assert_eq!(button_width_dip("复制"), 46.0 + 2.0 * 14.0);
        let long_label = "这是一个非常非常长的自定义功能名称";
        assert!(button_width_dip(long_label) > BUTTON_MAX_WIDTH);
        // Clamping happens in the layout functions, which is what the window width
        // contract uses.
        assert_eq!(buttons_width_dip(&[action("custom", long_label)]), BUTTON_MAX_WIDTH);
        assert_eq!(buttons_width_dip(&[action("copy", "短")]), BUTTON_MIN_WIDTH);
    }

    #[test]
    fn layout_fills_the_width_it_was_given() {
        let actions = vec![action("copy", "复制"), action("search", "搜索"), action("translate", "翻译"), action("explain", "解释")];
        let width = toolbar_width_dip(&actions);
        // Chrome for four actions: 27 fixed + 3 separators * 5 + 7 gaps * 3.
        assert_eq!(width, 74.0 * 4.0 + 27.0 + 3.0 * 5.0 + 7.0 * 3.0);
        assert_eq!(width, 359.0);
        let layout = compute_layout(&actions, width, 40.0);
        assert_eq!(layout.buttons.len(), 4);
        assert_eq!(layout.separators.len(), 3);
        // The last button must end inside the padding box.
        let last = layout.buttons.last().unwrap();
        assert!((last.x + last.width - (width - 7.0)).abs() < 0.51);
        // Hit testing is exclusive outside every button.
        assert_eq!(layout.hit_test(layout.buttons[0].x + 1.0, 20.0), Some(0));
        assert_eq!(layout.hit_test(0.5, 20.0), None);
        assert_eq!(layout.hit_test(width - 1.0, 20.0), None);
    }

    #[test]
    fn layout_absorbs_a_formula_mismatch_in_the_last_button() {
        let actions = vec![action("copy", "复制")];
        let layout = compute_layout(&actions, 200.0, 40.0);
        assert_eq!(layout.buttons.len(), 1);
        assert!((layout.buttons[0].width - 170.0).abs() < 0.01);
    }

    #[test]
    fn anchor_matches_the_js_contract() {
        // posLevel 3 on a 150% monitor: physical -> DIP, selection-bottom nudge.
        let anchor = resolve_anchor(3, Point { x: 6600, y: 600 }, Point { x: 6840, y: 660 }, Point::INVALID, Point { x: 0, y: 0 }, 1.5);
        assert_eq!(anchor.source, AnchorSource::Hook);
        assert!((anchor.ref_point.x - 4560.0).abs() < 0.01);
        assert!((anchor.ref_point.y - 444.0).abs() < 0.01);
        assert_eq!(anchor.orientation, Orientation::BottomLeft);
        // posLevel 1 gets the 16 DIP offset, posLevel 2 does not.
        let single = resolve_anchor(1, Point::INVALID, Point::INVALID, Point { x: 150, y: 300 }, Point::INVALID, 1.0);
        assert_eq!(single.ref_point, PointF { x: 150.0, y: 316.0 });
        let dual = resolve_anchor(2, Point::INVALID, Point::INVALID, Point { x: 150, y: 300 }, Point::INVALID, 1.0);
        assert_eq!(dual.ref_point, PointF { x: 150.0, y: 300.0 });
        // No usable hook geometry falls back to the cursor untouched.
        let cursor = resolve_anchor(0, Point::INVALID, Point::INVALID, Point::INVALID, Point { x: 100, y: 200 }, 2.0);
        assert_eq!(cursor.source, AnchorSource::Cursor);
        assert_eq!(cursor.ref_point, PointF { x: 50.0, y: 100.0 });
    }

    #[test]
    fn orientation_dead_zones_match_anchor_js() {
        let start = Point { x: 0, y: 200 };
        assert_eq!(orientation_for(start, Point { x: 0, y: 211 }, 10.0), Some(Orientation::BottomLeft));
        assert_eq!(orientation_for(start, Point { x: 0, y: 189 }, 10.0), Some(Orientation::TopRight));
        assert_eq!(orientation_for(start, Point { x: 0, y: 205 }, 10.0), Some(Orientation::BottomRight));
        assert_eq!(orientation_for(start, Point { x: 0, y: 201 }, 0.0), Some(Orientation::BottomLeft));
        assert_eq!(orientation_for(Point::INVALID, Point { x: 0, y: 1 }, 10.0), None);
    }

    #[test]
    fn placement_clamps_to_the_work_area_in_dip() {
        let anchor = Anchor { ref_point: PointF { x: 2200.0, y: 1300.0 }, orientation: Orientation::BottomMiddle, source: AnchorSource::Hook };
        let work = RectI { x: 0, y: 0, width: 3360, height: 2028 };
        let placed = place_toolbar(&anchor, 444.0, 40.0, work, 1.5);
        // 2200 - 222 = 1978; work area in DIP is 2240 x 1352; 1978 + 444 = 2422 > 2240 -> clamp.
        assert_eq!(placed, Point { x: 2694, y: 1950 });
        // Top-right orientation puts the strip above the anchor.
        let above = Anchor { ref_point: PointF { x: 500.0, y: 100.0 }, orientation: Orientation::TopRight, source: AnchorSource::Hook };
        let placed_above = place_toolbar(&above, 444.0, 40.0, work, 1.5);
        assert_eq!(placed_above.y, 90);
        assert_eq!(placed_above.x, 750);
    }
}

