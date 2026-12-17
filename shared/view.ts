// The arithmetic of the view, the same as in mac-helper's ViewState.swift. The helper owns the view. The glasses
// run this to move the picture the moment the wearer pans or zooms, and the next frame says where the view really is.
import { FRAME_VIEW_AT, NO_CURSOR, VIDEO, VIEW } from "./protocol.ts";

export type Size = { width: number; height: number };
export type Point = { x: number; y: number };
export type Crop = Point & Size; // points of the display, all even

const even = (value: number) => 2 * Math.round(value / 2);
const within = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

function clamp(crop: Crop, display: Size): Crop {
  return {
    x: within(even(crop.x), 0, display.width - crop.width),
    y: within(even(crop.y), 0, display.height - crop.height),
    width: crop.width,
    height: crop.height,
  };
}

// A drag: dx and dy are fractions of the crop.
export function panned(crop: Crop, display: Size, dx: number, dy: number): Crop {
  return clamp({ ...crop, x: crop.x + dx * crop.width, y: crop.y + dy * crop.height }, display);
}

// Closer for a factor above one. The point under the cursor keeps its place when the cursor is in the crop, else the center does.
export function zoomed(crop: Crop, display: Size, cursor: Point | null, by: number): Crop {
  const inside =
    cursor && cursor.x >= crop.x && cursor.x < crop.x + crop.width && cursor.y >= crop.y && cursor.y < crop.y + crop.height;
  const focus = inside ? cursor : { x: crop.x + crop.width / 2, y: crop.y + crop.height / 2 };
  const side = even(within(Math.max(crop.width, crop.height) / by, VIEW.minSide, Math.max(display.width, display.height)));
  const width = Math.min(side, display.width);
  const height = Math.min(side, display.height);
  return clamp(
    {
      x: focus.x - ((focus.x - crop.x) * width) / crop.width,
      y: focus.y - ((focus.y - crop.y) * height) / crop.height,
      width,
      height,
    },
    display,
  );
}

// Where a crop lands in the picture: aspect fit, centered, on even pixels.
export function fit(size: Size): Crop {
  const scale = Math.min(VIDEO.width / size.width, VIDEO.height / size.height);
  const width = Math.min(VIDEO.width, even(size.width * scale));
  const height = Math.min(VIDEO.height, even(size.height * scale));
  return { x: 2 * Math.floor((VIDEO.width - width) / 4), y: 2 * Math.floor((VIDEO.height - height) / 4), width, height };
}

// Where the picture of one crop belongs when the view is another: the rectangle of `shown` in a picture of `wanted`.
export function placed(shown: Crop, wanted: Crop): Crop {
  const frame = fit(wanted);
  const scale = Math.min(frame.width / wanted.width, frame.height / wanted.height);
  return {
    x: frame.x + (shown.x - wanted.x) * scale,
    y: frame.y + (shown.y - wanted.y) * scale,
    width: shown.width * scale,
    height: shown.height * scale,
  };
}

// A frame view: 12 bytes that start at `at`.
export function readView(bytes: DataView, at = 0): { crop: Crop; cursor: Point | null } {
  const u16 = (index: number) => bytes.getUint16(at + 2 * index, true);
  const cursor = { x: u16(4), y: u16(5) };
  return { crop: { x: u16(0), y: u16(1), width: u16(2), height: u16(3) }, cursor: cursor.x === NO_CURSOR ? null : cursor };
}

// The frame view of one binary video message.
export const frameView = (frame: DataView) => readView(frame, FRAME_VIEW_AT);

export const sameCrop = (a: Crop, b: Crop) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
