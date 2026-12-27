import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Application, Container, Graphics, Polygon, Text } from 'pixi.js';
import type { RoomState } from '@spatial-office/protocol';
import { STATUS_META, getStatusMeta, formatElapsed } from '../utils/format';
import { assignLocalFloorPositions, type FloorGroup } from '../utils/floors';
import {
  createCC0Sprite,
  loadCC0Sprites,
  type CC0SpriteAtlas,
} from './cc0Sprites';

type VisualStyle = 'cc0' | 'vector';
const VISUAL_STYLE_STORAGE_KEY = 'sas.visualStyle';
const ECO_MODE_STORAGE_KEY = 'sas.ecoMode';

function loadSavedVisualStyle(): VisualStyle {
  try {
    const saved = window.localStorage.getItem(VISUAL_STYLE_STORAGE_KEY);
    if (saved === 'vector' || saved === 'cc0') return saved;
  } catch {
    // ignore storage failures
  }
  return 'cc0';
}

function loadSavedEcoMode(): boolean {
  try {
    const saved = window.localStorage.getItem(ECO_MODE_STORAGE_KEY);
    if (saved === '0') return false;
    if (saved === '1') return true;
  } catch {
    // ignore storage failures
  }
  return true;
}

interface SpatialOfficeCanvasProps {
  rooms: RoomState[];
  selectedRoomId: string | null;
  onSelectRoom: (roomId: string) => void;
  nowMs: number;
  connectionStatus: string;
  floors?: FloorGroup[];
  activeFloorKey?: string;
  paused?: boolean;
  onSelectFloor?: (floorKey: string) => void;
  onAddFloor?: () => void;
  onAddRoomToFloor?: (cwd: string, floorKey?: string) => void;
}

type RoomTheme = 'studio' | 'lab' | 'lounge' | 'command';
type CommonZoneKind = 'living' | 'pantry' | 'meeting' | 'garden';

interface HouseBounds {
  minGx: number;
  maxGx: number;
  minGy: number;
  maxGy: number;
}

interface RenderedFloorPlan {
  key: string;
  floorNumber: number;
  label: string;
  cwd: string;
  rooms: RoomState[];
  bounds: HouseBounds;
  floorIndex: number;
  offsetY: number;
  workingCount: number;
  waitingCount: number;
  errorCount: number;
}

interface BuildingLayout {
  plans: RenderedFloorPlan[];
  isStackedBuilding: boolean;
  buildingBounds: HouseBounds;
  floorStackStep: number;
  totalRooms: number;
}

interface FloorRenderEntry {
  key: string;
  floorNumber: number;
  floorIndex: number;
  offsetY: number;
  waitingCount: number;
  hovered: boolean;
  isFocused: boolean;
  container: Container;
  loungeTiles: Map<string, Container>;
  signContainer: Container;
  signBg: Graphics;
  signBadgeText: Text;
  signLabelText: Text;
  signCountText: Text;
  lastBlinkStep?: number;
}

interface RoomRenderEntry {
  roomId: string;
  floorKey: string;
  version: number;
  adapter: string;
  status: RoomState['status'];
  selected: boolean;
  hovered: boolean;
  taskName: string | null;
  theme: RoomTheme;
  boundsKey: string;
  visualKey: string;
  isOuterBackLeft: boolean;
  lastBlinkBright?: boolean;
  staticDynamicDone?: boolean;
  container: Container;
  staticLayer: Graphics;
  cc0FloorLayer: Container;
  cc0MonitorLayer: Graphics;
  cc0ChairLayer: Container;
  dynamicLayer: Graphics;
  labelContainer: Container;
  labelBg: Graphics;
  nameText: Text;
  statusText: Text;
  subText: Text;
  isoX: number;
  isoY: number;
  worldX: number;
  worldY: number;
}

// Unified multi-room house isometric geometry (tiles sit flush side-by-side)
const TILE_W = 280;
const TILE_H = 148;
const HW = TILE_W / 2;
const HH = TILE_H / 2;
const WALL_H = 114;
const PART_H = 0.46; // Cutaway interior partition wall height (keeps all rooms visible)

const MIN_ZOOM = 0.28;
const MAX_ZOOM = 1.9;

const PALETTE = {
  // Warm walnut / oak wood tones
  woodTopLight: 0xc49065,
  woodTopMid: 0xb58055,
  woodTopWarm: 0xc9966b,
  woodTopDark: 0xa47148,
  woodEdgeLeft: 0x8a5b39,
  woodEdgeRight: 0x6c4429,
  woodBeamTop: 0xbe885c,
  woodBeamLeft: 0x93603b,
  woodBeamRight: 0x73492c,
  woodSlatA: 0xb78257,
  woodSlatB: 0x9b6842,

  // Deep matte indigo-navy walls & plinth
  wallLeft: 0x282d44,
  wallRight: 0x20253a,
  wallOuterLeft: 0x1a1e30,
  wallOuterRight: 0x151828,
  partLeft: 0x2d334d,
  partRight: 0x242940,
  plinthLeft: 0x1e2338,
  plinthRight: 0x151929,

  // Desk metal & accessories
  metalLight: 0x9aa4b8,
  metalMid: 0x677185,
  metalDark: 0x3b4254,
  bezelDark: 0x272c3a,
  screenDark: 0x262a38,
  laptopScreen: 0xd8c8ec,
  laptopScreenHighlight: 0xeee4fb,
  keyDark: 0x2f3442,
  keyTop: 0x454c5e,

  // Plants & ceramics
  potWhite: 0xf1f5f9,
  potShade: 0xcbd5e1,
  leafBright: 0x5ee083,
  leafMid: 0x36c264,
  leafDark: 0x22994c,

  // Window & blinds
  windowSky: 0xf6f8ff,
  blindLight: 0xd5d2eb,
  blindShade: 0xb0accb,

  // Warm LED neon & Edison lamp
  ledCore: 0xfff0c2,
  ledGlow: 0xffb347,
};

const CHAIR_THEMES: Record<RoomTheme, { bright: number; mid: number; dark: number }> = {
  studio: { bright: 0x4f7ee0, mid: 0x3963be, dark: 0x274791 }, // Cobalt blue
  lab: { bright: 0x2dd4bf, mid: 0x14b8a6, dark: 0x0f766e }, // Emerald teal
  lounge: { bright: 0xe87b56, mid: 0xc95d3b, dark: 0x993f24 }, // Warm terracotta
  command: { bright: 0xa78bfa, mid: 0x7c5ce0, dark: 0x5b3db5 }, // Soft plum violet
};

function isoToWorld(gx: number, gy: number): { x: number; y: number } {
  return {
    x: (gx - gy) * HW,
    y: (gx + gy) * HH,
  };
}

/**
 * Project normalized 3D tile coordinates (u, v, z) into 2D isometric coordinates.
 * u: 0 (back corner) -> 1 (front-left corner, +gy direction)
 * v: 0 (back corner) -> 1 (front-right corner, +gx direction)
 * z: 0 (floor)       -> 1 (top of exterior wall)
 */
function iso(u: number, v: number, z = 0): [number, number] {
  return [(v - u) * HW, (u + v - 1) * HH - z * WALL_H];
}

function drawIsoQuad(
  g: Graphics,
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  p3: [number, number],
  fill: number,
  alpha = 1,
  stroke?: { color: number; width: number; alpha?: number },
) {
  g.poly([p0[0], p0[1], p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]], true);
  g.fill({ color: fill, alpha });
  if (stroke) {
    g.stroke({ color: stroke.color, width: stroke.width, alpha: stroke.alpha ?? 1 });
  }
}

function drawIsoBox(
  g: Graphics,
  u0: number,
  v0: number,
  z0: number,
  u1: number,
  v1: number,
  z1: number,
  colors: { top: number; left: number; right: number },
  alpha = 1,
  stroke?: { color: number; width: number; alpha?: number },
) {
  // Front-left face (u = u1)
  drawIsoQuad(
    g,
    iso(u1, v0, z1),
    iso(u1, v1, z1),
    iso(u1, v1, z0),
    iso(u1, v0, z0),
    colors.left,
    alpha,
    stroke,
  );
  // Front-right face (v = v1)
  drawIsoQuad(
    g,
    iso(u0, v1, z1),
    iso(u1, v1, z1),
    iso(u1, v1, z0),
    iso(u0, v1, z0),
    colors.right,
    alpha,
    stroke,
  );
  // Top face (z = z1)
  drawIsoQuad(
    g,
    iso(u0, v0, z1),
    iso(u0, v1, z1),
    iso(u1, v1, z1),
    iso(u1, v0, z1),
    colors.top,
    alpha,
    stroke,
  );
}

function computeHouseBounds(rooms: RoomState[]): HouseBounds {
  if (rooms.length === 0) {
    return { minGx: 0, maxGx: 1, minGy: 0, maxGy: 1 };
  }
  let minGx = Infinity;
  let maxGx = -Infinity;
  let minGy = Infinity;
  let maxGy = -Infinity;
  for (const r of rooms) {
    minGx = Math.min(minGx, r.position.x);
    maxGx = Math.max(maxGx, r.position.x);
    minGy = Math.min(minGy, r.position.y);
    maxGy = Math.max(maxGy, r.position.y);
  }
  // Ensure at least a 2x2 unified house footprint when there are 2+ rooms
  if (rooms.length >= 2) {
    if (maxGx - minGx < 1) maxGx = minGx + 1;
    if (maxGy - minGy < 1) maxGy = minGy + 1;
  }
  return { minGx, maxGx, minGy, maxGy };
}

function getRoomTheme(room: RoomState, index: number): RoomTheme {
  const nameLower = room.name.toLowerCase();
  if (room.adapter === 'shell' || nameLower.includes('shell')) return 'studio';
  if (
    room.adapter === 'codex' ||
    nameLower.includes('build') ||
    nameLower.includes('worker') ||
    nameLower.includes('lab')
  ) {
    return 'lab';
  }
  if (
    room.adapter === 'claude' ||
    nameLower.includes('approval') ||
    nameLower.includes('review') ||
    nameLower.includes('gate')
  ) {
    return 'lounge';
  }
  if (room.adapter === 'gemini') return 'command';
  const cycle: RoomTheme[] = ['studio', 'lab', 'lounge', 'command'];
  return cycle[index % cycle.length] ?? 'studio';
}

function drawPottedPlant(g: Graphics, u: number, v: number, z: number, scale = 1) {
  const [cx, cy] = iso(u, v, z);
  const r = 7 * scale;
  const h = 11 * scale;

  g.ellipse(cx, cy + 1.5 * scale, r * 1.15, r * 0.6).fill({ color: 0x161826, alpha: 0.32 });
  g.roundRect(cx - r, cy - h, r * 2, h + 1.5 * scale, 3 * scale);
  g.fill({ color: PALETTE.potWhite });
  g.roundRect(cx, cy - h, r, h + 1.5 * scale, 2.5 * scale);
  g.fill({ color: PALETTE.potShade, alpha: 0.45 });
  g.ellipse(cx, cy - h + 0.5, r, r * 0.45).fill({ color: 0xe2e8f0 });
  g.ellipse(cx, cy - h + 0.5, r * 0.78, r * 0.34).fill({ color: 0x3f2e21 });

  const leaves: Array<{ dx: number; dy: number; w: number; color: number }> = [
    { dx: -13, dy: -16, w: 3.6, color: PALETTE.leafDark },
    { dx: 13, dy: -15, w: 3.6, color: PALETTE.leafDark },
    { dx: -9, dy: -22, w: 4.0, color: PALETTE.leafMid },
    { dx: 9, dy: -21, w: 4.0, color: PALETTE.leafMid },
    { dx: -3, dy: -26, w: 4.2, color: PALETTE.leafBright },
    { dx: 4, dy: -25, w: 4.0, color: PALETTE.leafBright },
    { dx: 0, dy: -18, w: 3.8, color: PALETTE.leafMid },
  ];
  const baseY = cy - h;
  for (const lf of leaves) {
    const tx = cx + lf.dx * scale;
    const ty = baseY + lf.dy * scale;
    const mx = (cx + tx) / 2;
    const my = (baseY + ty) / 2;
    g.poly(
      [cx, baseY, mx - lf.w * scale * 0.65, my, tx, ty, mx + lf.w * scale * 0.65, my],
      true,
    );
    g.fill({ color: lf.color, alpha: 0.96 });
  }
}

function drawFloorBook(
  g: Graphics,
  u0: number,
  v0: number,
  z0: number,
  du: number,
  dv: number,
  dz: number,
  coverTop: number,
  coverSide: number,
) {
  drawIsoBox(
    g,
    u0 + 0.008,
    v0 + 0.008,
    z0 + dz * 0.16,
    u0 + du - 0.004,
    v0 + dv - 0.004,
    z0 + dz * 0.84,
    { top: 0xeef2f7, left: 0xdbe2ec, right: 0xc2ccd9 },
  );
  drawIsoQuad(
    g,
    iso(u0, v0, z0 + dz),
    iso(u0, v0 + dv, z0 + dz),
    iso(u0 + du, v0 + dv, z0 + dz),
    iso(u0 + du, v0, z0 + dz),
    coverTop,
    1,
    { color: coverSide, width: 0.8, alpha: 0.7 },
  );
  drawIsoQuad(
    g,
    iso(u0 + du, v0, z0 + dz),
    iso(u0 + du, v0 + dv, z0 + dz),
    iso(u0 + du, v0 + dv, z0),
    iso(u0 + du, v0, z0),
    coverSide,
    1,
  );
}

/** Draw the unified studio shadow underneath the entire multi-room house footprint. */
function drawHouseShadow(g: Graphics, bounds: HouseBounds) {
  g.clear();
  const cols = bounds.maxGx - bounds.minGx + 1;
  const rows = bounds.maxGy - bounds.minGy + 1;
  const topCorner = isoToWorld(bounds.minGx, bounds.minGy);
  const rightCorner = isoToWorld(bounds.maxGx, bounds.minGy);
  const bottomCorner = isoToWorld(bounds.maxGx, bounds.maxGy);
  const leftCorner = isoToWorld(bounds.minGx, bounds.maxGy);

  const pTop: [number, number] = [topCorner.x, topCorner.y - HH];
  const pRight: [number, number] = [rightCorner.x + HW, rightCorner.y];
  const pBottom: [number, number] = [bottomCorner.x, bottomCorner.y + HH];
  const pLeft: [number, number] = [leftCorner.x - HW, leftCorner.y];

  // Delicate ambient studio grid lines around the house
  const padGrid = Math.max(cols, rows) + 2;
  for (let gx = bounds.minGx - 2; gx <= bounds.maxGx + 3; gx += 1) {
    const a = isoToWorld(gx, bounds.minGy - 2);
    const b = isoToWorld(gx, bounds.minGy + padGrid);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0xa5b4fc, width: 1, alpha: 0.05 });
  }
  for (let gy = bounds.minGy - 2; gy <= bounds.maxGy + 3; gy += 1) {
    const a = isoToWorld(bounds.minGx - 2, gy);
    const b = isoToWorld(bounds.minGx + padGrid, gy);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0xa5b4fc, width: 1, alpha: 0.05 });
  }

  // Layered soft drop shadow under the unified house
  const shadowLayers = [
    { pad: 24, yOff: 26, alpha: 0.14 },
    { pad: 13, yOff: 20, alpha: 0.24 },
    { pad: 4, yOff: 15, alpha: 0.36 },
  ];
  for (const s of shadowLayers) {
    g.poly(
      [
        pTop[0],
        pTop[1] + s.yOff - s.pad * 0.4,
        pRight[0] + s.pad,
        pRight[1] + s.yOff,
        pBottom[0],
        pBottom[1] + s.yOff + s.pad * 0.55,
        pLeft[0] - s.pad,
        pLeft[1] + s.yOff,
      ],
      true,
    );
    g.fill({ color: 0x090a14, alpha: s.alpha });
  }
}

/**
 * Draw the tile's floor slab + exterior plinth + exterior/interior walls seamlessly
 * as part of ONE unified house.
 */
function drawTileArchitecture(
  g: Graphics,
  gx: number,
  gy: number,
  bounds: HouseBounds,
  isClosed: boolean,
  floorAccentTint?: number,
) {
  const isOuterBackLeft = gx === bounds.minGx;
  const isOuterBackRight = gy === bounds.minGy;
  const isFrontLeftEdge = gy === bounds.maxGy;
  const isFrontRightEdge = gx === bounds.maxGx;

  // Unified dark navy plinth along outer front edges
  if (isFrontLeftEdge || isFrontRightEdge) {
    drawIsoBox(
      g,
      0.0,
      0.0,
      -0.145,
      isFrontLeftEdge ? 1.0 : 0.99,
      isFrontRightEdge ? 1.0 : 0.99,
      -0.052,
      { top: PALETTE.plinthLeft, left: PALETTE.plinthLeft, right: PALETTE.plinthRight },
    );
  }

  // Continuous warm wooden plank floor; staggered overhang planks along front-right exterior!
  const plankCount = 5;
  const plankTones = [
    PALETTE.woodTopWarm,
    PALETTE.woodTopMid,
    PALETTE.woodTopLight,
    PALETTE.woodTopDark,
    PALETTE.woodTopMid,
  ];
  const plankOverhangs = [1.03, 1.075, 1.02, 1.08, 1.04];

  for (let i = 0; i < plankCount; i += 1) {
    const u0 = i / plankCount;
    const u1 = (i + 1) / plankCount - (i === plankCount - 1 && !isFrontLeftEdge ? 0 : 0.004);
    const vEnd = isFrontRightEdge ? (plankOverhangs[i] ?? 1.04) : 1.003;
    const plankTone = plankTones[i] ?? PALETTE.woodTopMid;

    // Top surface of plank
    drawIsoQuad(
      g,
      iso(u0, 0, 0),
      iso(u0, vEnd, 0),
      iso(u1, vEnd, 0),
      iso(u1, 0, 0),
      isClosed ? 0x6c533e : plankTone,
      1,
      { color: 0x4b2e1b, width: 0.6, alpha: 0.28 },
    );

    // Front-left slab edge only on outer front-left boundary of the house
    if (isFrontLeftEdge && i === plankCount - 1) {
      drawIsoQuad(
        g,
        iso(u1, 0, 0),
        iso(u1, vEnd, 0),
        iso(u1, vEnd, -0.055),
        iso(u1, 0, -0.055),
        isClosed ? 0x523e2e : PALETTE.woodEdgeLeft,
        1,
      );
    }

    // Front-right staggered plank end cap on outer front-right boundary of the house
    if (isFrontRightEdge) {
      drawIsoQuad(
        g,
        iso(u0, vEnd, 0),
        iso(u1, vEnd, 0),
        iso(u1, vEnd, -0.055),
        iso(u0, vEnd, -0.055),
        isClosed ? 0x3e2d21 : PALETTE.woodEdgeRight,
        1,
      );
      // Small left side face of protruding plank
      if (vEnd > 1.005) {
        drawIsoQuad(
          g,
          iso(u1, 1.0, 0),
          iso(u1, vEnd, 0),
          iso(u1, vEnd, -0.055),
          iso(u1, 1.0, -0.055),
          isClosed ? 0x523e2e : PALETTE.woodEdgeLeft,
          1,
        );
      }
    }

    // Subtle wood grain streak
    const uMid = (u0 + u1) / 2;
    const gStart = iso(uMid, 0.08, 0.002);
    const gEnd = iso(uMid, vEnd - 0.06, 0.002);
    g.moveTo(gStart[0], gStart[1])
      .lineTo(gEnd[0], gEnd[1])
      .stroke({ color: 0xf7d7b5, width: 1.0, alpha: isClosed ? 0.04 : 0.14 });
  }

  // Subtle room mood floor tint / warm spill
  if (!isClosed && floorAccentTint !== undefined) {
    drawIsoQuad(
      g,
      iso(0.14, 0.12, 0.003),
      iso(0.14, 0.86, 0.003),
      iso(0.86, 0.86, 0.003),
      iso(0.86, 0.12, 0.003),
      floorAccentTint,
      0.09,
    );
  }

  // Walls!
  const wallT = 0.06;

  // Back-left wall (v = 0, runs along u = 0..1)
  if (isOuterBackLeft) {
    drawIsoBox(
      g,
      isOuterBackRight ? -wallT : 0.0,
      -wallT,
      0.0,
      1.004,
      0.0,
      0.96,
      {
        top: PALETTE.wallLeft,
        left: PALETTE.wallOuterLeft,
        right: isClosed ? 0x1c2030 : PALETTE.wallLeft,
      },
    );
    // Thick walnut exterior crown beam
    drawIsoBox(
      g,
      isOuterBackRight ? -wallT - 0.02 : 0.0,
      -wallT - 0.02,
      0.96,
      isFrontLeftEdge ? 1.02 : 1.004,
      0.04,
      1.09,
      {
        top: isClosed ? 0x765842 : PALETTE.woodBeamTop,
        left: isClosed ? 0x5c4230 : PALETTE.woodBeamLeft,
        right: isClosed ? 0x4b3526 : PALETTE.woodBeamRight,
      },
      1,
      { color: 0x3b2416, width: 0.6, alpha: 0.25 },
    );
  } else {
    // Interior cutaway partition wall with open wooden doorway connecting to room (gx - 1, gy)!
    // Segment A (u: 0.0..0.34)
    drawIsoBox(
      g,
      0.0,
      -0.025,
      0.0,
      0.34,
      0.02,
      PART_H,
      { top: PALETTE.woodBeamTop, left: PALETTE.partLeft, right: PALETTE.partLeft },
    );
    // Wooden doorway threshold on floor (u: 0.34..0.66)
    drawIsoBox(
      g,
      0.34,
      -0.02,
      0.0,
      0.66,
      0.02,
      0.015,
      { top: 0xd9a87e, left: PALETTE.woodEdgeLeft, right: PALETTE.woodEdgeRight },
    );
    // Doorframe vertical wood jambs
    drawIsoBox(
      g,
      0.32,
      -0.028,
      0.0,
      0.35,
      0.024,
      PART_H + 0.03,
      { top: PALETTE.woodBeamTop, left: PALETTE.woodBeamLeft, right: PALETTE.woodBeamRight },
    );
    drawIsoBox(
      g,
      0.65,
      -0.028,
      0.0,
      0.68,
      0.024,
      PART_H + 0.03,
      { top: PALETTE.woodBeamTop, left: PALETTE.woodBeamLeft, right: PALETTE.woodBeamRight },
    );
    // Segment B (u: 0.68..0.98)
    drawIsoBox(
      g,
      0.68,
      -0.025,
      0.0,
      0.98,
      0.02,
      PART_H,
      { top: PALETTE.woodBeamTop, left: PALETTE.partLeft, right: PALETTE.partLeft },
    );
  }

  // Back-right wall (u = 0, runs along v = 0..1)
  if (isOuterBackRight) {
    drawIsoBox(
      g,
      -wallT,
      isOuterBackLeft ? 0.0 : 0.0,
      0.0,
      0.0,
      1.004,
      0.96,
      {
        top: PALETTE.wallRight,
        left: isClosed ? 0x171b28 : PALETTE.wallRight,
        right: PALETTE.wallOuterRight,
      },
    );
    // Thick walnut exterior crown beam
    drawIsoBox(
      g,
      -wallT - 0.02,
      isOuterBackLeft ? 0.04 : 0.0,
      0.96,
      0.04,
      isFrontRightEdge ? 1.02 : 1.004,
      1.09,
      {
        top: isClosed ? 0x6e513c : PALETTE.woodTopMid,
        left: isClosed ? 0x533c2c : PALETTE.woodBeamLeft,
        right: isClosed ? 0x422f22 : PALETTE.woodBeamRight,
      },
      1,
      { color: 0x3b2416, width: 0.6, alpha: 0.25 },
    );
  } else {
    // Interior cutaway partition wall with open doorway connecting to room (gx, gy - 1)!
    drawIsoBox(
      g,
      -0.025,
      0.0,
      0.0,
      0.02,
      0.34,
      PART_H,
      { top: PALETTE.woodBeamTop, left: PALETTE.partRight, right: PALETTE.partRight },
    );
    drawIsoBox(
      g,
      -0.02,
      0.34,
      0.0,
      0.02,
      0.66,
      0.015,
      { top: 0xd9a87e, left: PALETTE.woodEdgeLeft, right: PALETTE.woodEdgeRight },
    );
    drawIsoBox(
      g,
      -0.028,
      0.32,
      0.0,
      0.024,
      0.35,
      PART_H + 0.03,
      { top: PALETTE.woodBeamTop, left: PALETTE.woodBeamLeft, right: PALETTE.woodBeamRight },
    );
    drawIsoBox(
      g,
      -0.028,
      0.65,
      0.0,
      0.024,
      0.68,
      PART_H + 0.03,
      { top: PALETTE.woodBeamTop, left: PALETTE.woodBeamLeft, right: PALETTE.woodBeamRight },
    );
    drawIsoBox(
      g,
      -0.025,
      0.68,
      0.0,
      0.02,
      0.98,
      PART_H,
      { top: PALETTE.woodBeamTop, left: PALETTE.partRight, right: PALETTE.partRight },
    );
  }
}

function getCommonZoneKind(gx: number, gy: number): CommonZoneKind {
  const kinds: CommonZoneKind[] = ['living', 'pantry', 'meeting', 'garden'];
  const idx = Math.abs(gx * 3 + gy * 5 - 8) % kinds.length;
  return kinds[idx] ?? 'living';
}

/** Draw diverse cozy shared spaces on unoccupied tiles inside the unified house footprint. */
function drawSharedCommonTile(
  g: Graphics,
  spriteLayer: Container,
  gx: number,
  gy: number,
  bounds: HouseBounds,
  cc0Atlas: CC0SpriteAtlas | null,
) {
  g.clear();
  for (const child of spriteLayer.removeChildren()) {
    child.destroy();
  }
  const kind = getCommonZoneKind(gx, gy);
  const floorMood =
    kind === 'garden'
      ? 0x86efac
      : kind === 'meeting'
        ? 0x93c5fd
        : kind === 'pantry'
          ? 0xfdba74
          : 0xffd29d;
  drawTileArchitecture(g, gx, gy, bounds, false, floorMood);

  // 3D CC0 Isometric Furniture Mode for Shared Common Zones
  if (cc0Atlas && Object.keys(cc0Atlas).length > 0) {
    const place = (
      key: Parameters<typeof createCC0Sprite>[1],
      u: number,
      v: number,
      z: number,
      scale: number,
      opts?: Parameters<typeof createCC0Sprite>[5],
    ) => {
      const [px, py] = iso(u, v, z);
      const sp = createCC0Sprite(cc0Atlas, key, px, py, scale, opts);
      if (sp) spriteLayer.addChild(sp);
    };

    if (kind === 'pantry') {
      place('kitchenBar', 0.22, 0.38, 0, 0.78, { anchorY: 0.78 });
      place('kitchenBar', 0.22, 0.64, 0, 0.78, { anchorY: 0.78 });
      place('coffeeMachine', 0.23, 0.42, 0.29, 0.74, { anchorY: 0.85 });
      place('tableRound', 0.64, 0.52, 0, 0.56, { anchorY: 0.76 });
      place('stoolBar', 0.54, 0.74, 0, 0.62, { anchorY: 0.84 });
      place('stoolBar', 0.78, 0.36, 0, 0.62, { anchorY: 0.84 });
      place('pottedPlant', 0.82, 0.80, 0, 0.74, { anchorY: 0.9 });
      return;
    }

    if (kind === 'meeting') {
      place('rugRectangle', 0.52, 0.52, 0, 0.56, { anchorY: 0.55, tint: 0x64748b, alpha: 0.78 });
      place('chairDeskSE', 0.30, 0.38, 0, 0.62, { anchorY: 0.8 });
      place('chairDeskSW', 0.30, 0.68, 0, 0.62, { anchorY: 0.8 });
      place('tableGlass', 0.54, 0.52, 0, 0.70, { anchorY: 0.74 });
      place('chairDeskNW', 0.76, 0.62, 0, 0.64, { anchorY: 0.8 });
      place('pottedPlant', 0.18, 0.84, 0, 0.76, { anchorY: 0.9 });
      return;
    }

    if (kind === 'garden') {
      place('rugRounded', 0.52, 0.52, 0, 0.58, { anchorY: 0.55, tint: 0x4ade80, alpha: 0.5 });
      place('pottedPlant', 0.22, 0.24, 0, 0.88, { anchorY: 0.9 });
      place('benchCushion', 0.36, 0.56, 0, 0.86, { anchorY: 0.8 });
      place('pottedPlant', 0.70, 0.26, 0, 0.78, { anchorY: 0.9 });
      place('lampFloor', 0.60, 0.52, 0, 0.62, { anchorY: 0.92 });
      place('pottedPlant', 0.78, 0.74, 0, 0.82, { anchorY: 0.9 });
      return;
    }

    // Default: Cozy Living Lounge with CC0 3D sofa, rug, coffee table, floor lamp & plant
    place('rugRounded', 0.52, 0.52, 0, 0.62, { anchorY: 0.55, tint: 0xe6c7a8, alpha: 0.86 });
    place('lampFloor', 0.18, 0.22, 0, 0.72, { anchorY: 0.92 });
    place('loungeSofa', 0.28, 0.62, 0, 0.72, { anchorY: 0.74 });
    place('tableCoffee', 0.60, 0.58, 0, 0.58, { anchorY: 0.76 });
    place('pottedPlant', 0.78, 0.22, 0, 0.80, { anchorY: 0.9 });
    place('books', 0.62, 0.58, 0.14, 0.72, { anchorY: 0.8 });
    return;
  }

  if (kind === 'pantry') {
    // Coffee Bar & Pantry Nook
    // Espresso counter along back-right side
    drawIsoBox(g, 0.14, 0.24, 0.0, 0.34, 0.80, 0.28, {
      top: PALETTE.woodTopLight,
      left: 0x262c42,
      right: 0x1d2236,
    });
    // Espresso machine
    drawIsoBox(g, 0.17, 0.34, 0.28, 0.30, 0.50, 0.44, {
      top: PALETTE.metalLight,
      left: PALETTE.metalDark,
      right: 0x1e2433,
    });
    // Espresso indicator LED & cup
    const [emX, emY] = iso(0.305, 0.42, 0.39);
    g.circle(emX, emY, 2).fill({ color: 0x4ade80 });
    const [mcX, mcY] = iso(0.24, 0.62, 0.29);
    g.roundRect(mcX - 3, mcY - 5, 6, 5.5, 1.5).fill({ color: 0xf8fafc });
    g.roundRect(mcX + 6, mcY - 2, 6, 5.5, 1.5).fill({ color: 0xe87b56 });

    // Round wooden bistro table + 2 stools
    const [btX, btY] = iso(0.64, 0.52, 0.01);
    const [btTopX, btTopY] = iso(0.64, 0.52, 0.24);
    g.ellipse(btX, btY, 10, 5.5).fill({ color: PALETTE.metalDark });
    g.moveTo(btX, btY).lineTo(btTopX, btTopY).stroke({ color: PALETTE.metalMid, width: 3.5 });
    g.ellipse(btTopX, btTopY, 24, 13).fill({ color: PALETTE.woodTopWarm });
    g.ellipse(btTopX, btTopY, 24, 13).stroke({ color: PALETTE.woodEdgeLeft, width: 1.4 });
    // Two bistro stools
    for (const [su, sv] of [
      [0.54, 0.72],
      [0.76, 0.36],
    ] as const) {
      const [sx, sy] = iso(su, sv, 0.01);
      const [stX, stY] = iso(su, sv, 0.16);
      g.moveTo(sx, sy).lineTo(stX, stY).stroke({ color: PALETTE.metalDark, width: 2.5 });
      g.ellipse(stX, stY, 9, 5).fill({ color: 0xe87b56 });
    }
    drawPottedPlant(g, 0.22, 0.72, 0.29, 0.65);
    drawPottedPlant(g, 0.80, 0.78, 0.02, 1.0);
    return;
  }

  if (kind === 'meeting') {
    // Team Meeting Nook with oval walnut conference table & blueprints
    drawIsoQuad(
      g,
      iso(0.20, 0.20, 0.006),
      iso(0.20, 0.82, 0.006),
      iso(0.82, 0.82, 0.006),
      iso(0.82, 0.20, 0.006),
      0x273549,
      0.86,
      { color: 0x60a5fa, width: 1.2, alpha: 0.45 },
    );
    // Conference table
    drawIsoBox(g, 0.34, 0.30, 0.0, 0.68, 0.72, 0.05, {
      top: PALETTE.metalMid,
      left: PALETTE.metalDark,
      right: PALETTE.metalDark,
    });
    drawIsoBox(g, 0.30, 0.26, 0.22, 0.72, 0.76, 0.27, {
      top: PALETTE.woodTopLight,
      left: PALETTE.woodEdgeLeft,
      right: PALETTE.woodEdgeRight,
    });
    // Architectural blueprint sheet on table
    drawIsoQuad(
      g,
      iso(0.40, 0.38, 0.275),
      iso(0.40, 0.64, 0.275),
      iso(0.62, 0.64, 0.275),
      iso(0.62, 0.38, 0.275),
      0xe0f2fe,
      0.92,
      { color: 0x38bdf8, width: 1 },
    );
    // 4 meeting chairs around table
    const chairs: Array<[number, number]> = [
      [0.24, 0.42],
      [0.24, 0.62],
      [0.78, 0.42],
      [0.78, 0.62],
    ];
    for (const [cu, cv] of chairs) {
      drawIsoBox(g, cu - 0.05, cv - 0.05, 0.14, cu + 0.05, cv + 0.05, 0.20, {
        top: 0x4f7ee0,
        left: 0x3963be,
        right: 0x274791,
      });
    }
    drawPottedPlant(g, 0.18, 0.84, 0.02, 1.05);
    return;
  }

  if (kind === 'garden') {
    // Indoor Zen Garden & Relaxation Nook
    // Warm light pebble/stone mat
    drawIsoQuad(
      g,
      iso(0.22, 0.22, 0.006),
      iso(0.22, 0.80, 0.006),
      iso(0.80, 0.80, 0.006),
      iso(0.80, 0.22, 0.006),
      0x2f3b3a,
      0.84,
      { color: 0x5ee083, width: 1.2, alpha: 0.45 },
    );
    // Wooden bench with cream cushion
    drawIsoBox(g, 0.26, 0.34, 0.0, 0.44, 0.74, 0.14, {
      top: PALETTE.woodTopLight,
      left: PALETTE.woodEdgeLeft,
      right: PALETTE.woodEdgeRight,
    });
    drawIsoBox(g, 0.28, 0.36, 0.14, 0.42, 0.72, 0.19, {
      top: 0xf3e5d0,
      left: 0xd6c3a9,
      right: 0xb8a388,
    });
    // Lush cluster of plants at varying heights
    drawPottedPlant(g, 0.24, 0.24, 0.02, 1.35);
    drawPottedPlant(g, 0.68, 0.26, 0.02, 1.15);
    drawPottedPlant(g, 0.76, 0.68, 0.02, 1.25);
    drawPottedPlant(g, 0.56, 0.78, 0.02, 0.85);
    // Warm floor lantern
    const [lnX, lnY] = iso(0.60, 0.52, 0.06);
    g.circle(lnX, lnY, 16).fill({ color: PALETTE.ledGlow, alpha: 0.18 });
    g.roundRect(lnX - 6, lnY - 12, 12, 16, 4).fill({ color: 0xffe4b5, alpha: 0.94 });
    return;
  }

  // Default: Cozy Living Lounge (sofa, woven rug, coffee table, floor lamp, welcome mat)
  drawIsoQuad(
    g,
    iso(0.24, 0.22, 0.006),
    iso(0.24, 0.80, 0.006),
    iso(0.80, 0.80, 0.006),
    iso(0.80, 0.22, 0.006),
    0xdcc7b0,
    0.92,
    { color: 0xb48464, width: 1.5, alpha: 0.7 },
  );
  drawIsoQuad(
    g,
    iso(0.32, 0.30, 0.008),
    iso(0.32, 0.72, 0.008),
    iso(0.72, 0.72, 0.008),
    iso(0.72, 0.30, 0.008),
    0xc87a58,
    0.45,
  );

  // Plush navy-indigo lounge sofa with walnut base & warm accent pillows
  drawIsoBox(
    g,
    0.16,
    0.42,
    0.0,
    0.38,
    0.86,
    0.08,
    { top: PALETTE.woodTopMid, left: PALETTE.woodEdgeLeft, right: PALETTE.woodEdgeRight },
  );
  drawIsoBox(
    g,
    0.18,
    0.44,
    0.08,
    0.37,
    0.84,
    0.18,
    { top: 0x3b4d7a, left: 0x2d3c63, right: 0x222e4d },
  );
  drawIsoBox(
    g,
    0.15,
    0.43,
    0.15,
    0.23,
    0.85,
    0.34,
    { top: 0x465b8f, left: 0x33446e, right: 0x263457 },
  );
  drawIsoBox(
    g,
    0.23,
    0.48,
    0.18,
    0.30,
    0.58,
    0.29,
    { top: 0xe87b56, left: 0xc95d3b, right: 0x9c4227 },
  );
  drawIsoBox(
    g,
    0.23,
    0.72,
    0.18,
    0.30,
    0.81,
    0.28,
    { top: 0xf3e5d0, left: 0xd6c3a9, right: 0xb8a388 },
  );

  // Low walnut coffee table in front of sofa
  drawIsoBox(
    g,
    0.47,
    0.44,
    0.0,
    0.66,
    0.74,
    0.04,
    { top: PALETTE.metalMid, left: PALETTE.metalDark, right: PALETTE.metalDark },
  );
  drawIsoBox(
    g,
    0.45,
    0.42,
    0.08,
    0.68,
    0.76,
    0.13,
    { top: PALETTE.woodTopLight, left: PALETTE.woodEdgeLeft, right: PALETTE.woodEdgeRight },
  );
  drawIsoQuad(
    g,
    iso(0.50, 0.56, 0.135),
    iso(0.50, 0.70, 0.135),
    iso(0.62, 0.70, 0.135),
    iso(0.62, 0.56, 0.135),
    0x60a5fa,
    0.9,
  );
  const [cupX, cupY] = iso(0.55, 0.49, 0.135);
  g.roundRect(cupX - 3.5, cupY - 6, 7, 6.5, 2).fill({ color: 0xf8fafc });

  // Warm standing floor lamp in back-left corner of lounge
  const [flBaseX, flBaseY] = iso(0.18, 0.22, 0.01);
  const [flTopX, flTopY] = iso(0.18, 0.22, 0.56);
  g.ellipse(flBaseX, flBaseY, 9, 5).fill({ color: PALETTE.metalDark });
  g.moveTo(flBaseX, flBaseY)
    .lineTo(flTopX, flTopY)
    .stroke({ color: PALETTE.metalLight, width: 2.5 });
  g.circle(flTopX, flTopY + 2, 18).fill({ color: PALETTE.ledGlow, alpha: 0.16 });
  g.poly(
    [flTopX - 8, flTopY - 6, flTopX + 8, flTopY - 6, flTopX + 12, flTopY + 8, flTopX - 12, flTopY + 8],
    true,
  );
  g.fill({ color: 0xffe4b5, alpha: 0.94 });

  drawPottedPlant(g, 0.78, 0.22, 0.02, 1.25);

  drawIsoQuad(
    g,
    iso(0.84, 0.52, 0.006),
    iso(0.84, 0.80, 0.006),
    iso(0.95, 0.80, 0.006),
    iso(0.95, 0.52, 0.006),
    0x8b5a3c,
    0.95,
    { color: 0xd9a87e, width: 1.2, alpha: 0.8 },
  );
}

/** Draw the curved ultrawide monitor frame & stand (shared between Vector and 3D CC0 modes). */
function drawCurvedUltrawideMonitor(
  g: Graphics,
  room: RoomState,
  deskV0: number,
  isClosed: boolean,
) {
  const meta = getStatusMeta(room.status);
  drawIsoBox(g, 0.53, deskV0 + 0.07, 0.325, 0.63, deskV0 + 0.16, 0.345, {
    top: PALETTE.metalLight,
    left: PALETTE.metalMid,
    right: PALETTE.metalDark,
  });
  drawIsoBox(g, 0.565, deskV0 + 0.08, 0.345, 0.595, deskV0 + 0.11, 0.42, {
    top: PALETTE.metalMid,
    left: PALETTE.metalMid,
    right: PALETTE.metalDark,
  });
  const monU0 = 0.41;
  const monU1 = 0.75;
  const monV = deskV0 + 0.085;
  drawIsoQuad(
    g,
    iso(monU0, monV, 0.65),
    iso(monU1, monV, 0.65),
    iso(monU1, monV, 0.39),
    iso(monU0, monV, 0.39),
    PALETTE.bezelDark,
    1,
    { color: 0x475569, width: 1.1 },
  );
  const screenTint = isClosed
    ? 0x191d29
    : room.status === 'ERROR'
      ? 0x3b1f27
      : room.status === 'WAITING_INPUT'
        ? 0x3a2e1e
        : PALETTE.screenDark;
  drawIsoQuad(
    g,
    iso(monU0 + 0.015, monV + 0.006, 0.632),
    iso(monU1 - 0.015, monV + 0.006, 0.632),
    iso(monU1 - 0.015, monV + 0.006, 0.408),
    iso(monU0 + 0.015, monV + 0.006, 0.408),
    screenTint,
    1,
  );
  if (!isClosed) {
    drawIsoQuad(
      g,
      iso(monU0 + 0.025, monV + 0.01, 0.43),
      iso(monU1 - 0.025, monV + 0.01, 0.43),
      iso(monU1 - 0.025, monV + 0.01, 0.414),
      iso(monU0 + 0.025, monV + 0.01, 0.414),
      meta.accentHex,
      0.88,
    );
  }
}

/** Populate 3D CC0 isometric furniture sprites for an office room (with curved monitor & mascot on top). */
function populateCC0RoomFurniture(
  cc0FloorLayer: Container,
  cc0MonitorLayer: Graphics,
  cc0ChairLayer: Container,
  room: RoomState,
  theme: RoomTheme,
  bounds: HouseBounds,
  atlas: CC0SpriteAtlas,
) {
  for (const child of cc0FloorLayer.removeChildren()) child.destroy();
  for (const child of cc0ChairLayer.removeChildren()) child.destroy();
  cc0MonitorLayer.clear();

  const isClosed = room.status === 'CLOSED';
  const isOuterBackLeft = room.position.x === bounds.minGx;
  const isOuterBackRight = room.position.y === bounds.minGy;
  const deskV0 = isOuterBackLeft ? 0.07 : 0.14;
  const deskV1 = deskV0 + 0.31;
  const spriteAlpha = isClosed ? 0.58 : 1;
  const closedTint = isClosed ? 0x94a3b8 : 0xffffff;

  const placeOn = (
    target: Container,
    key: Parameters<typeof createCC0Sprite>[1],
    u: number,
    v: number,
    z: number,
    scale: number,
    opts?: Parameters<typeof createCC0Sprite>[5],
  ) => {
    const [px, py] = iso(u, v, z);
    const sp = createCC0Sprite(atlas, key, px, py, scale, {
      alpha: spriteAlpha,
      tint: closedTint,
      ...opts,
    });
    if (sp) target.addChild(sp);
  };

  // 1. Optional theme rug on floor
  if (theme === 'lounge') {
    placeOn(cc0FloorLayer, 'rugRounded', 0.56, 0.52, 0, 0.56, {
      anchorY: 0.55,
      tint: isClosed ? 0x64748b : 0xe6c7a8,
      alpha: isClosed ? 0.38 : 0.78,
    });
  } else if (theme === 'command') {
    placeOn(cc0FloorLayer, 'rugRectangle', 0.56, 0.54, 0, 0.50, {
      anchorY: 0.55,
      tint: isClosed ? 0x475569 : 0x7c5ce0,
      alpha: isClosed ? 0.38 : 0.62,
    });
  }

  // 2. Back-right wall credenza / bookcase / plant
  if (isOuterBackRight) {
    if (theme === 'lab') {
      placeOn(cc0FloorLayer, 'sideTable', 0.16, 0.46, 0, 0.68, { anchorY: 0.78 });
      placeOn(cc0FloorLayer, 'plantSmall', 0.16, 0.46, 0.25, 0.92, { anchorY: 0.88 });
    } else if (theme === 'command') {
      placeOn(cc0FloorLayer, 'bookcaseTall', 0.14, 0.54, 0, 0.66, { anchorY: 0.84 });
      placeOn(cc0FloorLayer, 'pottedPlant', 0.16, 0.84, 0, 0.68, { anchorY: 0.9 });
    } else {
      placeOn(cc0FloorLayer, 'bookcaseLow', 0.16, 0.52, 0, 0.76, { anchorY: 0.78 });
      placeOn(cc0FloorLayer, 'pottedPlant', 0.16, 0.54, 0.24, 0.54, { anchorY: 0.9 });
    }
  } else if (theme === 'lounge' || theme === 'studio') {
    placeOn(cc0FloorLayer, 'pottedPlant', 0.16, 0.82, 0, 0.74, { anchorY: 0.9 });
  }

  // 3. 3D CC0 Isometric Workstation Desk (desk_SE faces down-right toward chair!)
  placeOn(cc0FloorLayer, 'desk', 0.58, deskV0 + 0.16, 0, 0.98, { anchorY: 0.72 });

  // 4. Desk accessories: laptop, keyboard, table lamp, mini desk succulent, wastebasket
  placeOn(cc0FloorLayer, 'laptop', 0.34, deskV0 + 0.16, 0.33, 0.56, { anchorY: 0.78 });
  placeOn(cc0FloorLayer, 'plantSmall', 0.44, deskV0 + 0.16, 0.33, 0.92, { anchorY: 0.88 });
  placeOn(cc0FloorLayer, 'keyboard', 0.58, deskV0 + 0.24, 0.33, 0.62, { anchorY: 0.68 });
  placeOn(cc0FloorLayer, 'lampTable', 0.83, deskV0 + 0.11, 0.33, 0.68, { anchorY: 0.88 });
  placeOn(cc0FloorLayer, 'trashcan', 0.90, deskV1 + 0.05, 0, 0.44, { anchorY: 0.86 });

  // 5. Foreground books accent for studio / lounge
  if (theme === 'studio' || theme === 'lounge') {
    placeOn(cc0FloorLayer, 'books', 0.82, 0.52, 0, 0.82, { anchorY: 0.8 });
  }

  // 6. Curved Ultrawide Main Monitor mounted cleanly ON TOP of the 3D CC0 desk
  drawCurvedUltrawideMonitor(cc0MonitorLayer, room, deskV0, isClosed);

  // 7. 3D CC0 Ergonomic Office Chair (behind mascot so mascot sits IN the 3D chair!)
  const chairTint = isClosed
    ? 0x64748b
    : theme === 'studio'
      ? 0x93c5fd
      : theme === 'lab'
        ? 0x5eead4
        : theme === 'command'
          ? 0xc4b5fd
          : 0xffffff;
  placeOn(cc0ChairLayer, 'chairDeskNW', 0.59, deskV1 + 0.17, 0, 0.86, {
    anchorY: 0.78,
    tint: chairTint,
  });
}

/** Draw a room's full static interior customized by its RoomTheme + status lighting. */
function drawStaticRoom(
  g: Graphics,
  cc0FloorLayer: Container,
  cc0MonitorLayer: Graphics,
  cc0ChairLayer: Container,
  room: RoomState,
  theme: RoomTheme,
  bounds: HouseBounds,
  selected: boolean,
  hovered: boolean,
  cc0Atlas: CC0SpriteAtlas | null,
) {
  g.clear();
  const useCC0 = Boolean(cc0Atlas && Object.keys(cc0Atlas).length > 0);
  if (!useCC0) {
    for (const child of cc0FloorLayer.removeChildren()) child.destroy();
    for (const child of cc0ChairLayer.removeChildren()) child.destroy();
    cc0MonitorLayer.clear();
  }
  const meta = getStatusMeta(room.status);
  const isClosed = room.status === 'CLOSED';
  const gx = room.position.x;
  const gy = room.position.y;
  const isOuterBackLeft = gx === bounds.minGx;
  const isOuterBackRight = gy === bounds.minGy;

  // Mood-matched ambient floor glow
  const floorMood =
    room.status === 'WAITING_INPUT'
      ? 0xfbbf24
      : room.status === 'ERROR'
        ? 0xf87171
        : room.status === 'DONE'
          ? 0x4ade80
          : theme === 'lab'
            ? 0x60a5fa
            : theme === 'command'
              ? 0xc084fc
              : PALETTE.ledGlow;

  // 1. Unified floor + walls + doorways
  drawTileArchitecture(g, gx, gy, bounds, isClosed, floorMood);

  // 2. Theme-specific floor rug (Vector mode only — CC0 mode uses 3D CC0 rugs)
  if (!useCC0) {
    if (theme === 'lounge') {
      const [rx, ry] = iso(0.56, 0.50, 0.005);
      g.ellipse(rx, ry, 58, 30).fill({ color: 0xe6d3be, alpha: isClosed ? 0.35 : 0.78 });
      g.ellipse(rx, ry, 46, 23).stroke({ color: 0xc95d3b, width: 2, alpha: isClosed ? 0.2 : 0.65 });
    } else if (theme === 'command') {
      drawIsoQuad(
        g,
        iso(0.32, 0.32, 0.005),
        iso(0.32, 0.78, 0.005),
        iso(0.80, 0.78, 0.005),
        iso(0.80, 0.32, 0.005),
        0x312e54,
        isClosed ? 0.45 : 0.82,
        { color: 0xa78bfa, width: 1.2, alpha: 0.45 },
      );
    }
  }

  // 3. Exterior Back-Left Wall Decor (when room borders outer back-left wall)
  const ledColor =
    room.status === 'ERROR'
      ? 0xf87171
      : room.status === 'WAITING_INPUT'
        ? 0xfbbf24
        : room.status === 'DONE'
          ? 0x4ade80
          : theme === 'lab'
            ? 0x38bdf8
            : theme === 'command'
              ? 0xc084fc
              : PALETTE.ledGlow;

  if (isOuterBackLeft) {
    if (theme === 'studio' || theme === 'command') {
      // Vertical wood slat panel + glowing LED neon arch (signature reference look!)
      const slatU0 = 0.42;
      const slatU1 = 0.88;
      drawIsoQuad(
        g,
        iso(slatU0, 0.008, 0.84),
        iso(slatU1, 0.008, 0.84),
        iso(slatU1, 0.008, 0.02),
        iso(slatU0, 0.008, 0.02),
        isClosed ? 0x543c2c : PALETTE.woodSlatB,
        1,
      );
      for (let s = 0; s < 8; s += 1) {
        const su0 = slatU0 + ((slatU1 - slatU0) * s) / 8 + 0.006;
        const su1 = slatU0 + ((slatU1 - slatU0) * (s + 1)) / 8 - 0.006;
        drawIsoQuad(
          g,
          iso(su0, 0.015, 0.83),
          iso(su1, 0.015, 0.83),
          iso(su1, 0.015, 0.02),
          iso(su0, 0.015, 0.02),
          isClosed ? 0x654936 : PALETTE.woodSlatA,
          1,
        );
      }
      // Glowing LED arch
      const ledBL = iso(0.83, 0.022, 0.32);
      const ledTL = iso(0.83, 0.022, 0.77);
      const ledTR = iso(0.47, 0.022, 0.77);
      const ledBR = iso(0.47, 0.022, 0.32);
      if (!isClosed) {
        g.moveTo(ledBL[0], ledBL[1]).lineTo(ledTL[0], ledTL[1]).lineTo(ledTR[0], ledTR[1]).lineTo(ledBR[0], ledBR[1])
          .stroke({ color: ledColor, width: 8, alpha: 0.22, cap: 'round', join: 'round' });
        g.moveTo(ledBL[0], ledBL[1]).lineTo(ledTL[0], ledTL[1]).lineTo(ledTR[0], ledTR[1]).lineTo(ledBR[0], ledBR[1])
          .stroke({ color: ledColor, width: 4, alpha: 0.55, cap: 'round', join: 'round' });
        g.moveTo(ledBL[0], ledBL[1]).lineTo(ledTL[0], ledTL[1]).lineTo(ledTR[0], ledTR[1]).lineTo(ledBR[0], ledBR[1])
          .stroke({ color: PALETTE.ledCore, width: 1.9, alpha: 0.96, cap: 'round', join: 'round' });
      }
      // Square white analog wall clock
      drawIsoBox(g, 0.25, 0.0, 0.66, 0.38, 0.04, 0.85, {
        top: 0xe2e8f0,
        left: 0xcbd5e1,
        right: 0xf8fafc,
      });
      const clkC = iso(0.315, 0.042, 0.755);
      const clkH = iso(0.315, 0.042, 0.81);
      const clkM = iso(0.285, 0.042, 0.765);
      g.moveTo(clkC[0], clkC[1]).lineTo(clkH[0], clkH[1]).moveTo(clkC[0], clkC[1]).lineTo(clkM[0], clkM[1])
        .stroke({ color: 0x334155, width: 1.6, cap: 'round' });
    } else if (theme === 'lounge') {
      // Large illuminated Kanban / Review Whiteboard with colorful sticky notes!
      drawIsoBox(g, 0.34, 0.0, 0.44, 0.86, 0.035, 0.84, {
        top: 0xcbd5e1,
        left: 0x94a3b8,
        right: 0xf8fafc,
      });
      // Sticky notes on the whiteboard
      const notes = [
        { u: 0.76, z: 0.74, c: 0xfde047 },
        { u: 0.66, z: 0.74, c: 0x93c5fd },
        { u: 0.56, z: 0.74, c: 0x86efac },
        { u: 0.76, z: 0.60, c: 0xfda4af },
        { u: 0.66, z: 0.60, c: 0xfdba74 },
        { u: 0.44, z: 0.68, c: 0xc4b5fd },
      ];
      for (const n of notes) {
        drawIsoQuad(
          g,
          iso(n.u - 0.06, 0.04, n.z),
          iso(n.u, 0.04, n.z),
          iso(n.u, 0.04, n.z - 0.08),
          iso(n.u - 0.06, 0.04, n.z - 0.08),
          n.c,
          isClosed ? 0.4 : 0.95,
        );
      }
      // Warm LED picture bar above whiteboard
      if (!isClosed) {
        const bL = iso(0.84, 0.04, 0.87);
        const bR = iso(0.36, 0.04, 0.87);
        g.moveTo(bL[0], bL[1]).lineTo(bR[0], bR[1]).stroke({ color: ledColor, width: 5, alpha: 0.35, cap: 'round' });
        g.moveTo(bL[0], bL[1]).lineTo(bR[0], bR[1]).stroke({ color: PALETTE.ledCore, width: 2, alpha: 0.95, cap: 'round' });
      }
    } else {
      // Lab pegboard + cyan LED bar
      drawIsoBox(g, 0.38, 0.0, 0.42, 0.86, 0.03, 0.82, {
        top: 0x334155,
        left: 0x1e293b,
        right: 0x2d3748,
      });
      if (!isClosed) {
        const bL = iso(0.84, 0.036, 0.84);
        const bR = iso(0.40, 0.036, 0.84);
        g.moveTo(bL[0], bL[1]).lineTo(bR[0], bR[1]).stroke({ color: ledColor, width: 5.5, alpha: 0.38, cap: 'round' });
        g.moveTo(bL[0], bL[1]).lineTo(bR[0], bR[1]).stroke({ color: 0xe0f2fe, width: 2, alpha: 0.95, cap: 'round' });
      }
    }

    // Corner floating wooden shelves + potted succulent when outer corner exists
    if (isOuterBackRight) {
      drawIsoBox(g, 0.01, 0.01, 0.53, 0.22, 0.21, 0.58, {
        top: PALETTE.woodTopMid,
        left: PALETTE.woodEdgeLeft,
        right: PALETTE.woodEdgeRight,
      });
      drawIsoBox(g, 0.01, 0.01, 0.75, 0.22, 0.21, 0.8, {
        top: PALETTE.woodTopLight,
        left: PALETTE.woodEdgeLeft,
        right: PALETTE.woodEdgeRight,
      });
      drawPottedPlant(g, 0.11, 0.11, 0.81, 0.85);
    }
  }

  // 4. Exterior Back-Right Wall Decor (when room borders outer back-right wall)
  if (isOuterBackRight) {
    // Recessed window with Venetian blinds + wooden sill
    drawIsoQuad(
      g,
      iso(0.008, 0.24, 0.84),
      iso(0.008, 0.68, 0.84),
      iso(0.008, 0.68, 0.36),
      iso(0.008, 0.24, 0.36),
      0x161a2a,
      1,
    );
    drawIsoQuad(
      g,
      iso(0.012, 0.27, 0.81),
      iso(0.012, 0.65, 0.81),
      iso(0.012, 0.65, 0.39),
      iso(0.012, 0.27, 0.39),
      isClosed ? 0x1f2740 : PALETTE.windowSky,
      1,
    );
    for (let b = 0; b < 5; b += 1) {
      const bzTop = 0.81 - b * 0.048;
      const bzBot = bzTop - 0.036;
      drawIsoQuad(
        g,
        iso(0.018, 0.27, bzTop),
        iso(0.018, 0.65, bzTop),
        iso(0.018, 0.65, bzBot),
        iso(0.018, 0.27, bzBot),
        isClosed ? 0x353c59 : b % 2 === 0 ? PALETTE.blindLight : PALETTE.blindShade,
        0.96,
        { color: 0x8f8bb0, width: 0.6, alpha: 0.45 },
      );
    }
    drawIsoBox(g, 0.0, 0.22, 0.34, 0.075, 0.7, 0.395, {
      top: PALETTE.woodTopLight,
      left: PALETTE.woodEdgeLeft,
      right: PALETTE.woodEdgeRight,
    });

    // Wall poster or telemetry panel on right edge
    if (theme === 'lab') {
      // Telemetry / Server rack tower on back-right wall!
      drawIsoBox(g, 0.04, 0.72, 0.0, 0.22, 0.94, 0.62, {
        top: 0x334155,
        left: 0x1e293b,
        right: 0x141b29,
      });
      // Rack unit horizontal slots & LEDs
      for (let r = 0; r < 4; r += 1) {
        const rz = 0.50 - r * 0.11;
        drawIsoQuad(
          g,
          iso(0.224, 0.75, rz + 0.05),
          iso(0.224, 0.91, rz + 0.05),
          iso(0.224, 0.91, rz),
          iso(0.224, 0.75, rz),
          0x0f172a,
          0.95,
        );
        if (!isClosed) {
          const [lx, ly] = iso(0.226, 0.78, rz + 0.025);
          g.circle(lx, ly, 2).fill({ color: r === 0 ? meta.accentHex : 0x38bdf8 });
        }
      }
    } else {
      // White framed wall art / poster
      drawIsoBox(g, 0.0, 0.77, 0.34, 0.035, 0.96, 0.72, {
        top: 0xe2e8f0,
        left: 0xf8fafc,
        right: 0xcbd5e1,
      });
      const p1a = iso(0.038, 0.81, 0.6);
      const p1b = iso(0.038, 0.92, 0.6);
      const p2a = iso(0.038, 0.81, 0.5);
      const p2b = iso(0.038, 0.9, 0.5);
      g.moveTo(p1a[0], p1a[1]).lineTo(p1b[0], p1b[1]).moveTo(p2a[0], p2a[1]).lineTo(p2b[0], p2b[1])
        .stroke({ color: 0x94a3b8, width: 2.2, alpha: 0.45, cap: 'round' });
    }
  }

  if (useCC0 && cc0Atlas) {
    populateCC0RoomFurniture(
      cc0FloorLayer,
      cc0MonitorLayer,
      cc0ChairLayer,
      room,
      theme,
      bounds,
      cc0Atlas,
    );
  } else {
  // Side credenza / bookshelf (for studio, lounge, command) when space is clear of doorway
  if (theme !== 'lab' && isOuterBackRight) {
    drawIsoBox(g, 0.04, 0.28, 0.0, 0.24, 0.78, 0.24, {
      top: PALETTE.woodTopLight,
      left: PALETTE.woodEdgeLeft,
      right: PALETTE.woodEdgeRight,
    });
    drawIsoQuad(
      g,
      iso(0.242, 0.32, 0.2),
      iso(0.242, 0.74, 0.2),
      iso(0.242, 0.74, 0.04),
      iso(0.242, 0.32, 0.04),
      0x1c1e2e,
      0.96,
    );
    const shelfBooks = [
      { v0: 0.34, v1: 0.41, z1: 0.18, color: 0x38bdf8 },
      { v0: 0.42, v1: 0.47, z1: 0.16, color: 0x64748b },
      { v0: 0.55, v1: 0.60, z1: 0.17, color: 0x3b82f6 },
      { v0: 0.61, v1: 0.66, z1: 0.18, color: 0x60a5fa },
      { v0: 0.67, v1: 0.72, z1: 0.18, color: 0xa855f7 },
    ];
    for (const bk of shelfBooks) {
      drawIsoQuad(
        g,
        iso(0.244, bk.v0, bk.z1),
        iso(0.244, bk.v1, bk.z1),
        iso(0.244, bk.v1, 0.045),
        iso(0.244, bk.v0, 0.045),
        bk.color,
        0.94,
      );
    }
    drawPottedPlant(g, 0.14, 0.55, 0.25, 0.96);
  } else if (theme === 'lounge' && !isOuterBackRight) {
    // Tall indoor plant in back-right corner of interior lounge room
    drawPottedPlant(g, 0.16, 0.82, 0.02, 1.15);
  } else if (theme === 'lab' && isOuterBackRight) {
    // Compact lab equipment shelf under window
    drawIsoBox(g, 0.05, 0.28, 0.0, 0.22, 0.66, 0.22, {
      top: 0x475569,
      left: 0x334155,
      right: 0x1e293b,
    });
    drawPottedPlant(g, 0.13, 0.48, 0.23, 0.85);
  }

  // 5. Workstation Desk (placed neatly inside each room without blocking interior doorways)
  const deskV0 = isOuterBackLeft ? 0.07 : 0.14;
  const deskV1 = deskV0 + 0.31;
  // Metallic pedestal legs
  drawIsoBox(g, 0.77, deskV0 + 0.04, 0.0, 0.84, deskV1 - 0.03, 0.04, {
    top: PALETTE.metalLight,
    left: PALETTE.metalMid,
    right: PALETTE.metalDark,
  });
  drawIsoBox(g, 0.785, deskV0 + 0.13, 0.04, 0.825, deskV0 + 0.19, 0.28, {
    top: PALETTE.metalMid,
    left: PALETTE.metalLight,
    right: PALETTE.metalDark,
  });
  drawIsoBox(g, 0.30, deskV0 + 0.13, 0.0, 0.34, deskV0 + 0.19, 0.28, {
    top: PALETTE.metalMid,
    left: PALETTE.metalMid,
    right: PALETTE.metalDark,
  });
  // Thick walnut desktop
  drawIsoBox(
    g,
    0.26,
    deskV0,
    0.27,
    0.90,
    deskV1,
    0.325,
    {
      top: isClosed ? 0x765842 : PALETTE.woodTopWarm,
      left: isClosed ? 0x5c4230 : PALETTE.woodEdgeLeft,
      right: isClosed ? 0x4b3526 : PALETTE.woodEdgeRight,
    },
    1,
    { color: 0x3b2416, width: 0.65, alpha: 0.3 },
  );

  // Retro Edison bulb desk lamp
  drawIsoBox(g, 0.81, deskV0 + 0.03, 0.325, 0.88, deskV0 + 0.12, 0.355, {
    top: PALETTE.woodTopLight,
    left: PALETTE.woodEdgeLeft,
    right: PALETTE.woodEdgeRight,
  });
  const lampBase = iso(0.85, deskV0 + 0.06, 0.355);
  const lampTop = iso(0.85, deskV0 + 0.06, 0.56);
  const lampHead = iso(0.82, deskV0 + 0.10, 0.55);
  const lampBulb = iso(0.82, deskV0 + 0.10, 0.48);
  g.moveTo(lampBase[0], lampBase[1])
    .lineTo(lampTop[0], lampTop[1])
    .lineTo(lampHead[0], lampHead[1])
    .lineTo(lampBulb[0], lampBulb[1])
    .stroke({ color: PALETTE.metalMid, width: 2.1, cap: 'round', join: 'round' });
  if (!isClosed) {
    g.circle(lampBulb[0], lampBulb[1] + 2, 10).fill({ color: PALETTE.ledGlow, alpha: 0.24 });
    g.circle(lampBulb[0], lampBulb[1] + 2, 5).fill({ color: PALETTE.ledGlow, alpha: 0.65 });
    g.circle(lampBulb[0], lampBulb[1] + 2, 3).fill({ color: PALETTE.ledCore, alpha: 1 });
  } else {
    g.circle(lampBulb[0], lampBulb[1] + 2, 3).fill({ color: 0x64748b, alpha: 0.7 });
  }

  // Drawing tablet / notebook on desk
  drawIsoBox(g, 0.71, deskV0 + 0.13, 0.325, 0.80, deskV0 + 0.25, 0.34, {
    top: 0x262c3d,
    left: 0x1a1e2c,
    right: 0x161926,
  });
  drawIsoQuad(
    g,
    iso(0.725, deskV0 + 0.15, 0.342),
    iso(0.725, deskV0 + 0.23, 0.342),
    iso(0.785, deskV0 + 0.23, 0.342),
    iso(0.785, deskV0 + 0.15, 0.342),
    0xe2e8f0,
    0.85,
  );

  // Secondary screen: vertical code monitor for Lab, silver laptop for others
  if (theme === 'lab') {
    drawIsoBox(g, 0.28, deskV0 + 0.08, 0.325, 0.39, deskV0 + 0.12, 0.60, {
      top: PALETTE.bezelDark,
      left: PALETTE.bezelDark,
      right: 0x1e2433,
    });
    drawIsoQuad(
      g,
      iso(0.29, deskV0 + 0.124, 0.585),
      iso(0.38, deskV0 + 0.124, 0.585),
      iso(0.38, deskV0 + 0.124, 0.35),
      iso(0.29, deskV0 + 0.124, 0.35),
      isClosed ? 0x161b26 : 0x172536,
      1,
    );
    if (!isClosed) {
      for (let ln = 0; ln < 5; ln += 1) {
        const lz = 0.55 - ln * 0.04;
        const a = iso(0.365, deskV0 + 0.128, lz);
        const b = iso(0.305 + (ln % 2) * 0.02, deskV0 + 0.128, lz);
        g.moveTo(a[0], a[1]).lineTo(b[0], b[1]).stroke({
          color: ln % 2 === 0 ? 0x38bdf8 : 0x4ade80,
          width: 1.5,
          alpha: 0.85,
        });
      }
    }
  } else {
    drawIsoBox(g, 0.27, deskV0 + 0.10, 0.325, 0.38, deskV0 + 0.24, 0.36, {
      top: PALETTE.metalLight,
      left: PALETTE.metalMid,
      right: PALETTE.metalDark,
    });
    drawIsoQuad(
      g,
      iso(0.27, deskV0 + 0.08, 0.54),
      iso(0.38, deskV0 + 0.08, 0.54),
      iso(0.38, deskV0 + 0.11, 0.36),
      iso(0.27, deskV0 + 0.11, 0.36),
      PALETTE.metalLight,
      1,
      { color: PALETTE.metalDark, width: 0.8 },
    );
    drawIsoQuad(
      g,
      iso(0.282, deskV0 + 0.088, 0.525),
      iso(0.368, deskV0 + 0.088, 0.525),
      iso(0.368, deskV0 + 0.112, 0.375),
      iso(0.282, deskV0 + 0.112, 0.375),
      isClosed ? 0x1f2433 : PALETTE.laptopScreen,
      1,
    );
  }

  // Curved Ultrawide Main Monitor
  drawCurvedUltrawideMonitor(g, room, deskV0, isClosed);

  // Mini desk plant + mechanical keyboard + white mouse
  drawPottedPlant(g, 0.43, deskV0 + 0.16, 0.33, 0.48);
  drawIsoBox(g, 0.49, deskV0 + 0.19, 0.325, 0.66, deskV0 + 0.275, 0.345, {
    top: PALETTE.keyTop,
    left: PALETTE.keyDark,
    right: 0x202430,
  });
  const [mx, my] = iso(0.44, deskV0 + 0.23, 0.335);
  g.ellipse(mx, my, 4.2, 2.6).fill({ color: 0xf1f5f9 });

  // 6. Theme-colored Ergonomic Office Chair
  const chairColors = CHAIR_THEMES[theme];
  const chairU = 0.59;
  const chairV = deskV1 + 0.17;
  const [baseX, baseY] = iso(chairU, chairV, 0.01);
  const spokeOffsets: Array<[number, number]> = [
    [-15, -4],
    [15, -4],
    [-11, 8],
    [11, 8],
    [0, -9],
  ];
  for (const [dx, dy] of spokeOffsets) {
    g.moveTo(baseX, baseY)
      .lineTo(baseX + dx, baseY + dy)
      .stroke({ color: PALETTE.metalMid, width: 2.5, cap: 'round' });
    g.circle(baseX + dx, baseY + dy + 1.5, 2.2).fill({ color: 0x1e2433 });
  }
  const [cylTopX, cylTopY] = iso(chairU, chairV, 0.18);
  g.moveTo(baseX, baseY).lineTo(cylTopX, cylTopY).stroke({ color: PALETTE.metalDark, width: 4.2 });

  drawIsoBox(g, chairU - 0.1, chairV - 0.09, 0.18, chairU + 0.09, chairV + 0.09, 0.23, {
    top: chairColors.bright,
    left: chairColors.mid,
    right: chairColors.dark,
  });
  drawIsoBox(g, chairU + 0.07, chairV - 0.07, 0.23, chairU + 0.11, chairV + 0.06, 0.31, {
    top: chairColors.bright,
    left: chairColors.mid,
    right: chairColors.dark,
  });
  drawIsoBox(g, chairU - 0.11, chairV - 0.07, 0.23, chairU - 0.07, chairV + 0.06, 0.31, {
    top: chairColors.bright,
    left: chairColors.mid,
    right: chairColors.dark,
  });
  drawIsoBox(g, chairU - 0.09, chairV + 0.05, 0.22, chairU + 0.08, chairV + 0.1, 0.52, {
    top: chairColors.bright,
    left: chairColors.mid,
    right: chairColors.dark,
  });

  // 7. Foreground Book Stacks (for studio & lounge)
  if (theme === 'studio' || theme === 'lounge') {
    drawFloorBook(g, 0.80, 0.44, 0.0, 0.09, 0.12, 0.034, 0x6788b5, 0x3b5984);
    drawFloorBook(g, 0.81, 0.45, 0.034, 0.09, 0.11, 0.034, 0x7fa1cf, 0x4a6b9a);
  }
  } // end vector-only furniture branch

  // 8. Selection / Hover Floor Frame Highlight (cleanly hugs the room tile!)
  if (selected || hovered) {
    drawIsoQuad(
      g,
      iso(0.03, 0.03, 0.008),
      iso(0.03, 0.97, 0.008),
      iso(0.97, 0.97, 0.008),
      iso(0.97, 0.03, 0.008),
      selected ? 0x60a5fa : 0xc4b5fd,
      selected ? 0.11 : 0.06,
      {
        color: selected ? 0x93c5fd : 0xc4b5fd,
        width: selected ? 2.4 : 1.4,
        alpha: selected ? 0.95 : 0.6,
      },
    );
  }
}

function drawRoomLabelPill(
  g: Graphics,
  status: RoomState['status'],
  selected: boolean,
  hovered: boolean,
  phase?: number,
) {
  g.clear();
  const meta = getStatusMeta(status);
  if (status === 'WAITING_INPUT') {
    const flash = 0.5 + 0.5 * Math.sin((phase ?? 0) * 6.5);
    // Outer red glow halo
    g.roundRect(-80, -19, 160, 39, 10);
    g.fill({ color: 0xef4444, alpha: 0.12 + 0.24 * flash });
    // Main pill flashing dark crimson -> bright red border
    g.roundRect(-76, -15, 152, 31, 8);
    g.fill({ color: flash > 0.5 ? 0x3f0d12 : 0x260c14, alpha: 0.96 });
    g.stroke({
      color: flash > 0.5 ? 0xf87171 : 0xef4444,
      width: 1.8 + 0.9 * flash,
      alpha: 0.8 + 0.2 * flash,
    });
    return;
  }
  g.roundRect(-76, -15, 152, 31, 8);
  g.fill({ color: 0x171929, alpha: selected ? 0.94 : 0.8 });
  g.stroke({
    color: selected ? 0x93c5fd : hovered ? 0xc4b5fd : meta.accentHex,
    width: selected ? 1.8 : 1.1,
    alpha: selected ? 0.98 : 0.78,
  });
}

type ScreenProjector = (sx: number, sy: number) => [number, number];
type ScreenQuadFn = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  fill: number,
  alpha?: number,
) => void;

const AI_AGENT_ADAPTERS = new Set(['claude', 'gemini', 'codex']);

/** Draw animated brand logo of the active AI agent on the curved monitor. */
function drawAgentLogoOnScreen(
  g: Graphics,
  scr: ScreenProjector,
  scrQuad: ScreenQuadFn,
  adapter: string,
  status: RoomState['status'],
  phase: number,
) {
  const pulse = 0.5 + 0.5 * Math.sin(phase * (status === 'WORKING' ? 5.0 : 2.4));
  const [cx, cy] = scr(0.5, 0.52);

  if (adapter === 'claude') {
    // Claude / Anthropic warm terracotta sunburst spark!
    scrQuad(0, 0, 1, 1, 0x261813, 0.98);
    g.circle(cx, cy, 10 + pulse * 2).fill({ color: 0xe87b56, alpha: 0.18 });
    const rot = phase * (status === 'WORKING' ? 1.4 : 0.45);
    const rays = 8;
    for (let i = 0; i < rays; i += 1) {
      const a = rot + (i * Math.PI * 2) / rays;
      const len = i % 2 === 0 ? 0.30 : 0.22;
      const pEnd = scr(0.5 + Math.cos(a) * len, 0.52 + Math.sin(a) * len * 1.15);
      g.moveTo(cx, cy)
        .lineTo(pEnd[0], pEnd[1])
        .stroke({ color: i % 2 === 0 ? 0xf4a261 : 0xe07a5f, width: 2.2, cap: 'round' });
    }
    g.circle(cx, cy, 3.0).fill({ color: 0xfef3c7 });
  } else if (adapter === 'gemini') {
    // Gemini 4-point sparkling star!
    scrQuad(0, 0, 1, 1, 0x101830, 0.98);
    const s = 0.28 + pulse * 0.05;
    g.circle(cx, cy, 10 + pulse * 2.5).fill({ color: 0x60a5fa, alpha: 0.18 });
    const top = scr(0.5, 0.52 + s * 1.25);
    const bot = scr(0.5, 0.52 - s * 1.25);
    const lft = scr(0.5 - s, 0.52);
    const rgt = scr(0.5 + s, 0.52);
    const m1 = scr(0.5 - s * 0.26, 0.52 + s * 0.32);
    const m2 = scr(0.5 + s * 0.26, 0.52 + s * 0.32);
    const m3 = scr(0.5 + s * 0.26, 0.52 - s * 0.32);
    const m4 = scr(0.5 - s * 0.26, 0.52 - s * 0.32);
    g.poly(
      [
        top[0], top[1], m2[0], m2[1], rgt[0], rgt[1], m3[0], m3[1],
        bot[0], bot[1], m4[0], m4[1], lft[0], lft[1], m1[0], m1[1],
      ],
      true,
    );
    g.fill({ color: 0x93c5fd, alpha: 0.96 });
    g.stroke({ color: 0xc084fc, width: 1.2, alpha: 0.9 });
  } else {
    // Codex / OpenAI rotating geometric hex-knot
    scrQuad(0, 0, 1, 1, 0x0e1f1c, 0.98);
    g.circle(cx, cy, 9.5 + pulse * 2).fill({ color: 0x10b981, alpha: 0.16 });
    const rot = phase * (status === 'WORKING' ? 1.5 : 0.5);
    const pts: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const a = rot + (i * Math.PI * 2) / 6;
      const p = scr(0.5 + Math.cos(a) * 0.24, 0.52 + Math.sin(a) * 0.28);
      pts.push(p[0], p[1]);
    }
    g.poly(pts, true).stroke({ color: 0x34d399, width: 2.2, join: 'round' });
    g.circle(cx, cy, 3.2).stroke({ color: 0xf8fafc, width: 1.4 });
  }

  // Subtle animated activity bar along bottom of monitor when WORKING
  if (status === 'WORKING') {
    const prog = 0.2 + 0.72 * ((phase * 0.45) % 1);
    scrQuad(0.08, 0.06, 0.92, 0.12, 0x1e293b, 0.9);
    scrQuad(0.08, 0.06, 0.08 + prog * 0.84, 0.12, 0x60a5fa, 0.95);
  }
}

/** Play a lively animated mini Chicken Invaders ("Bắn Gà") arcade video when room is idle/free! */
function drawChickenInvadersVideo(
  g: Graphics,
  scr: ScreenProjector,
  scrQuad: ScreenQuadFn,
  phase: number,
) {
  // Deep arcade space background
  scrQuad(0, 0, 1, 1, 0x0a0d1f, 0.98);

  // Scrolling starfield moving downward
  const starSeeds = [
    [0.12, 0.1],
    [0.28, 0.55],
    [0.46, 0.3],
    [0.67, 0.78],
    [0.84, 0.22],
    [0.92, 0.65],
  ] as const;
  for (let i = 0; i < starSeeds.length; i += 1) {
    const [sx, sy0] = starSeeds[i]!;
    const sy = (sy0 - phase * 0.22 + 10) % 1;
    const [px, py] = scr(sx, sy);
    g.circle(px, py, 0.9).fill({ color: 0xcbd5e1, alpha: 0.65 });
  }

  // Row of 4 animated space chickens swaying left-right & flapping wings!
  const sway = Math.sin(phase * 1.9) * 0.09;
  const flap = Math.sin(phase * 12) * 0.04;
  // Determine which chicken is currently targeted by the laser cycle
  const shotCycle = (phase * 1.6) % 1;
  const targetIdx = Math.floor(phase * 1.6) % 4;
  const hitFlash = shotCycle > 0.78;

  for (let c = 0; c < 4; c += 1) {
    const cxNorm = 0.20 + c * 0.20 + sway;
    const cyNorm = 0.72 + (c % 2 === 0 ? 0.06 : -0.04) + Math.sin(phase * 3 + c) * 0.03;

    if (c === targetIdx && hitFlash) {
      // Mini explosion starburst when laser hits the chicken!
      const [ex, ey] = scr(cxNorm, cyNorm);
      const r = 3.5 + (shotCycle - 0.78) * 18;
      g.circle(ex, ey, r).fill({ color: 0xf97316, alpha: 0.85 });
      g.circle(ex, ey, r * 0.55).fill({ color: 0xfef08a, alpha: 0.98 });
      continue;
    }

    const [bx, by] = scr(cxNorm, cyNorm);
    // Flapping white wings
    const [wlX, wlY] = scr(cxNorm - 0.065, cyNorm + flap);
    const [wrX, wrY] = scr(cxNorm + 0.065, cyNorm + flap);
    g.moveTo(wlX, wlY).lineTo(bx, by).lineTo(wrX, wrY).stroke({ color: 0xf1f5f9, width: 2.0, cap: 'round' });
    // Plump white chicken body
    g.circle(bx, by, 3.0).fill({ color: 0xffffff });
    // Red comb on top & orange beak
    const [combX, combY] = scr(cxNorm, cyNorm + 0.065);
    g.circle(combX, combY, 1.3).fill({ color: 0xef4444 });
    const [beakX, beakY] = scr(cxNorm, cyNorm - 0.04);
    g.circle(beakX, beakY, 1.1).fill({ color: 0xf59e0b });
  }

  // Player spaceship gliding smoothly at bottom toward the target chicken
  const shipX = 0.20 + targetIdx * 0.20 + sway;
  const shipY = 0.16;
  const sNose = scr(shipX, shipY + 0.10);
  const sLeft = scr(shipX - 0.07, shipY - 0.04);
  const sRight = scr(shipX + 0.07, shipY - 0.04);
  g.poly([sNose[0], sNose[1], sRight[0], sRight[1], sLeft[0], sLeft[1]], true);
  g.fill({ color: 0x38bdf8, alpha: 0.98 });
  g.stroke({ color: 0xe0f2fe, width: 0.9 });

  // Laser bolt shooting upward from spaceship!
  if (!hitFlash) {
    const laserY0 = shipY + 0.12 + shotCycle * 0.62;
    const laserY1 = Math.min(0.86, laserY0 + 0.11);
    const lA = scr(shipX, laserY0);
    const lB = scr(shipX, laserY1);
    g.moveTo(lA[0], lA[1])
      .lineTo(lB[0], lB[1])
      .stroke({ color: 0xfef08a, width: 2.0, cap: 'round' });
  }
}

/**
 * Render lively animated visuals on the curved ultrawide monitor:
 * - Active AI agent room -> displays that agent's animated logo
 * - Idle / non-agent room -> plays animated mini Chicken Invaders ("Bắn Gà") arcade video!
 */
function drawMonitorVideo(
  g: Graphics,
  adapter: string,
  status: RoomState['status'],
  deskV0: number,
  phase: number,
) {
  const monU0 = 0.425;
  const monU1 = 0.735;
  const monV = deskV0 + 0.094;
  const monZ0 = 0.432;
  const monZ1 = 0.630;

  const scr: ScreenProjector = (sx, sy) => {
    const u = monU1 - sx * (monU1 - monU0);
    const z = monZ0 + sy * (monZ1 - monZ0);
    return iso(u, monV, z);
  };

  const scrQuad: ScreenQuadFn = (x0, y0, x1, y1, fill, alpha = 1) => {
    drawIsoQuad(g, scr(x0, y1), scr(x1, y1), scr(x1, y0), scr(x0, y0), fill, alpha);
  };

  if (status === 'CLOSED') {
    const [dx, dy] = scr(0.88, 0.14);
    const breathe = 0.35 + 0.35 * Math.sin(phase * 1.8);
    g.circle(dx, dy, 2.0).fill({ color: 0x64748b, alpha: breathe });
    return;
  }

  if (status === 'WAITING_INPUT') {
    const pulse = 0.5 + 0.5 * Math.sin(phase * 5.2);
    scrQuad(0, 0, 1, 1, 0x3b260c, 0.96);
    scrQuad(0.05, 0.08, 0.95, 0.92, 0xf59e0b, 0.16 + 0.18 * pulse);
    const scanY = 0.15 + 0.7 * ((phase * 0.65) % 1);
    scrQuad(0.06, scanY, 0.94, Math.min(0.92, scanY + 0.08), 0xfde68a, 0.55);
    const bounce = Math.sin(phase * 6) * 0.05;
    scrQuad(0.45, 0.38 + bounce, 0.55, 0.80 + bounce, 0xfef08a, 0.96);
    scrQuad(0.45, 0.18 + bounce, 0.55, 0.30 + bounce, 0xfef08a, 0.96);
    return;
  }

  if (status === 'ERROR') {
    const flash = 0.5 + 0.5 * Math.sin(phase * 6);
    scrQuad(0, 0, 1, 1, 0x38131a, 0.96);
    scrQuad(0.08, 0.12, 0.92, 0.88, 0xef4444, 0.18 + 0.2 * flash);
    const p1 = scr(0.32, 0.22);
    const p2 = scr(0.68, 0.78);
    const p3 = scr(0.68, 0.22);
    const p4 = scr(0.32, 0.78);
    g.moveTo(p1[0], p1[1])
      .lineTo(p2[0], p2[1])
      .moveTo(p3[0], p3[1])
      .lineTo(p4[0], p4[1])
      .stroke({ color: 0xfca5a5, width: 2.6, cap: 'round' });
    return;
  }

  // If this room uses an AI agent (claude, gemini, codex), show its brand logo!
  if (AI_AGENT_ADAPTERS.has(adapter)) {
    drawAgentLogoOnScreen(g, scr, scrQuad, adapter, status, phase);
    return;
  }

  // If non-agent room (shell / mock) is actively working -> scrolling code; otherwise -> Chicken Invaders!
  if (status === 'WORKING') {
    scrQuad(0, 0, 1, 1, 0x131a2c, 0.98);
    const lineColors = [0x38bdf8, 0x4ade80, 0xfbbf24, 0xc084fc, 0xf472b6, 0x60a5fa];
    const scroll = (phase * 1.4) % 1;
    for (let i = 0; i < 6; i += 1) {
      const y = ((i / 6 + scroll) % 1) * 0.78 + 0.16;
      const indent = ((i * 3) % 3) * 0.06 + 0.06;
      const len = 0.26 + (((i * 7 + 3) % 5) / 5) * 0.44;
      const color = lineColors[i % lineColors.length] ?? 0x38bdf8;
      scrQuad(indent, y, Math.min(0.94, indent + len), Math.min(0.95, y + 0.065), color, 0.88);
    }
    const prog = 0.2 + 0.72 * ((phase * 0.35) % 1);
    scrQuad(0.06, 0.05, 0.94, 0.11, 0x1e293b, 0.95);
    scrQuad(0.06, 0.05, 0.06 + prog * 0.88, 0.11, 0x38bdf8, 0.95);
    return;
  }

  // Free / Idle room -> Play Chicken Invaders ("Bắn Gà") arcade video!
  drawChickenInvadersVideo(g, scr, scrQuad, phase);
}

/**
 * Draw an adorable animated mascot seated in the chair!
 * - studio  -> Orange Tabby Cat (Mèo Cam) with headphones & swishing tail
 * - command -> Golden Shiba / Fox (Cáo / Shiba) with fluffy cheeks & wagging tail
 * - lab     -> Cozy Red Panda (Gấu Trúc Đỏ) with cream ear tufts & striped tail
 * - lounge  -> Fluffy Cream Bunny (Thỏ Trắng) with tall bouncing ears
 */
function drawMascot(
  g: Graphics,
  status: RoomState['status'],
  theme: RoomTheme,
  chairV: number,
  phase: number,
  pulse: number,
) {
  const [cx, cy] = iso(0.57, chairV - 0.06, 0.36);
  const bob =
    status === 'WORKING'
      ? Math.sin(phase * 8.0) * 1.6
      : status === 'WAITING_INPUT'
        ? Math.sin(phase * 4.8) * 2.2
        : Math.sin(phase * 1.8) * 0.8;

  const isBlinking = Math.sin(phase * 1.4) > 0.96 && status !== 'DONE';
  const earTwitch = Math.sin(phase * (status === 'WORKING' ? 9 : 2.8)) * 1.6;
  const tailWag = Math.sin(phase * (status === 'WORKING' ? 7 : 2.6)) * 4.5;

  const mascotPalette: Record<
    RoomTheme,
    { fur: number; belly: number; innerEar: number; hoodie: number; accent: number }
  > = {
    studio: { fur: 0xf59e42, belly: 0xfff3db, innerEar: 0xf9a8d4, hoodie: 0x3b82f6, accent: 0x1e293b },
    command: { fur: 0xe88b3a, belly: 0xfef3c7, innerEar: 0xfda4af, hoodie: 0x7c3aed, accent: 0x312e81 },
    lab: { fur: 0xc2542d, belly: 0xfef2e8, innerEar: 0xfef3c7, hoodie: 0x0d9488, accent: 0x451a03 },
    lounge: { fur: 0xf8f4ec, belly: 0xffffff, innerEar: 0xf9a8d4, hoodie: 0xe06a48, accent: 0x7c2d12 },
  };
  const pal = mascotPalette[theme];
  const headY = cy - 16 + bob;

  // Swishing / wagging cute tail behind mascot
  if (theme === 'lounge') {
    // Fluffy cotton bunny tail
    g.circle(cx + 10, cy + 5 + bob * 0.5, 4.2).fill({ color: 0xffffff });
  } else {
    g.moveTo(cx + 7, cy + 6 + bob * 0.5)
      .lineTo(cx + 16 + tailWag * 0.6, cy + 1 + bob * 0.5 - Math.abs(tailWag) * 0.4)
      .stroke({ color: pal.fur, width: 4.5, cap: 'round' });
    if (theme === 'lab' || theme === 'command') {
      g.circle(cx + 16 + tailWag * 0.6, cy + 1 + bob * 0.5 - Math.abs(tailWag) * 0.4, 2.5).fill({
        color: pal.belly,
      });
    }
  }

  // Cozy hoodie torso
  g.roundRect(cx - 8.5, cy - 6 + bob, 17, 17, 7);
  g.fill({ color: pal.hoodie, alpha: 0.98 });
  g.stroke({ color: 0x161926, width: 1.2 });
  // Hoodie front pocket / belly patch
  g.roundRect(cx - 5, cy + 1 + bob, 10, 6, 3).fill({ color: pal.belly, alpha: 0.35 });

  // Mascot Ears (unique per mascot!)
  if (theme === 'lounge') {
    // Tall bouncing bunny ears!
    g.ellipse(cx - 5, headY - 12 - earTwitch * 0.5, 3.2, 8.5).fill({ color: pal.fur });
    g.ellipse(cx - 5, headY - 12 - earTwitch * 0.5, 1.6, 5.5).fill({ color: pal.innerEar });
    g.ellipse(cx + 4.5, headY - 12 + earTwitch * 0.5, 3.2, 8.5).fill({ color: pal.fur });
    g.ellipse(cx + 4.5, headY - 12 + earTwitch * 0.5, 1.6, 5.5).fill({ color: pal.innerEar });
  } else if (theme === 'lab') {
    // Round fuzzy red panda ears with cream rims
    g.circle(cx - 7.5, headY - 6.5 - earTwitch * 0.3, 4.2).fill({ color: pal.accent });
    g.circle(cx - 7.5, headY - 6.5 - earTwitch * 0.3, 2.4).fill({ color: pal.belly });
    g.circle(cx + 7.5, headY - 6.5 + earTwitch * 0.3, 4.2).fill({ color: pal.accent });
    g.circle(cx + 7.5, headY - 6.5 + earTwitch * 0.3, 2.4).fill({ color: pal.belly });
  } else {
    // Pointy Cat / Fox ears
    g.poly(
      [cx - 9, headY - 3, cx - 7 - earTwitch * 0.3, headY - 14, cx - 2, headY - 7],
      true,
    ).fill({ color: pal.fur });
    g.poly(
      [cx - 7.5, headY - 4.5, cx - 6.5 - earTwitch * 0.2, headY - 11.5, cx - 3.5, headY - 6.5],
      true,
    ).fill({ color: pal.innerEar });

    g.poly(
      [cx + 9, headY - 3, cx + 7 + earTwitch * 0.3, headY - 14, cx + 2, headY - 7],
      true,
    ).fill({ color: pal.fur });
    g.poly(
      [cx + 7.5, headY - 4.5, cx + 6.5 + earTwitch * 0.2, headY - 11.5, cx + 3.5, headY - 6.5],
      true,
    ).fill({ color: pal.innerEar });
  }

  // Cute round mascot head
  g.ellipse(cx, headY, 9.5, 8.4).fill({ color: pal.fur });
  g.ellipse(cx, headY, 9.5, 8.4).stroke({ color: 0x1e2433, width: 1.1 });

  // Soft cream muzzle / cheeks (facing slightly left toward monitor)
  g.ellipse(cx - 2.5, headY + 2.5, 5.5, 3.6).fill({ color: pal.belly, alpha: 0.92 });
  // Rosy blush cheeks
  g.circle(cx - 6.2, headY + 2.0, 1.8).fill({ color: 0xfb7185, alpha: 0.55 });
  g.circle(cx + 2.2, headY + 2.0, 1.8).fill({ color: 0xfb7185, alpha: 0.55 });

  // Expressive Eyes & tiny nose
  if (status === 'DONE') {
    // Happy ^ ^ eyes
    g.moveTo(cx - 6.2, headY - 0.5)
      .lineTo(cx - 4.5, headY - 2.4)
      .lineTo(cx - 2.8, headY - 0.5)
      .moveTo(cx - 0.5, headY - 0.5)
      .lineTo(cx + 1.2, headY - 2.4)
      .lineTo(cx + 2.9, headY - 0.5)
      .stroke({ color: 0x1e2433, width: 1.5, cap: 'round', join: 'round' });
  } else if (isBlinking) {
    g.moveTo(cx - 6.0, headY - 1.0)
      .lineTo(cx - 3.2, headY - 1.0)
      .moveTo(cx - 0.4, headY - 1.0)
      .lineTo(cx + 2.4, headY - 1.0)
      .stroke({ color: 0x1e2433, width: 1.5, cap: 'round' });
  } else {
    g.circle(cx - 4.6, headY - 1.2, 1.65).fill({ color: 0x161926 });
    g.circle(cx + 1.0, headY - 1.2, 1.65).fill({ color: 0x161926 });
    // Tiny eye sparkles
    g.circle(cx - 5.0, headY - 1.7, 0.55).fill({ color: 0xffffff });
    g.circle(cx + 0.6, headY - 1.7, 0.55).fill({ color: 0xffffff });
  }
  // Cute tiny nose
  g.circle(cx - 2.0, headY + 1.2, 1.1).fill({ color: theme === 'lounge' ? 0xf472b6 : 0x1e2433 });

  // Cozy gamer headphones for studio cat!
  if (theme === 'studio') {
    g.circle(cx + 8.5, headY + 0.5, 3.0).fill({ color: 0x334155 });
    g.circle(cx + 8.5, headY + 0.5, 1.6).fill({ color: 0x60a5fa });
  }

  // Animated cute paws based on room state
  if (status === 'WORKING') {
    const lTap = Math.sin(phase * 15) * 2.6;
    const rTap = Math.cos(phase * 15) * 2.6;
    g.moveTo(cx - 6, cy + bob)
      .lineTo(cx - 16, cy - 3 + lTap)
      .moveTo(cx + 3, cy + bob)
      .lineTo(cx - 9, cy - 7 + rTap)
      .stroke({ color: pal.fur, width: 3.4, cap: 'round' });
    g.circle(cx - 16, cy - 3 + lTap, 2.2).fill({ color: pal.belly });
    g.circle(cx - 9, cy - 7 + rTap, 2.2).fill({ color: pal.belly });
  } else if (status === 'WAITING_INPUT') {
    const wave = Math.sin(phase * 6.5) * 3.0;
    g.moveTo(cx - 6, cy + bob)
      .lineTo(cx - 13, cy - 3 + bob)
      .moveTo(cx + 6, cy - 2 + bob)
      .lineTo(cx + 16 + wave, cy - 23 + bob)
      .stroke({ color: pal.fur, width: 3.4, cap: 'round' });
    g.circle(cx + 16 + wave, cy - 23 + bob, 2.5).fill({ color: pal.belly });

    // Floating amber attention badge (!)
    const alertY = headY - 26 + Math.sin(phase * 5) * 2.5;
    g.circle(cx, alertY, 14 + pulse * 3).fill({ color: 0xf59e0b, alpha: 0.2 * pulse });
    g.roundRect(cx - 10, alertY - 9, 20, 18, 6);
    g.fill({ color: 0xf59e0b, alpha: 0.98 });
    g.stroke({ color: 0x161926, width: 1.4 });
    g.moveTo(cx, alertY - 5.5).lineTo(cx, alertY + 1).stroke({ color: 0x161926, width: 2.3 });
    g.circle(cx, alertY + 5, 1.4).fill({ color: 0x161926 });
  } else if (status === 'DONE') {
    g.moveTo(cx - 6, cy - 1 + bob)
      .lineTo(cx - 15, cy - 14 + bob)
      .moveTo(cx + 6, cy - 1 + bob)
      .lineTo(cx + 15, cy - 14 + bob)
      .stroke({ color: pal.fur, width: 3.4, cap: 'round' });
  } else if (status === 'ERROR') {
    g.moveTo(cx - 6, cy + bob)
      .lineTo(cx - 14, cy - 10 + bob)
      .moveTo(cx + 6, cy + bob)
      .lineTo(cx + 14, cy - 10 + bob)
      .stroke({ color: 0xfca5a5, width: 3.4, cap: 'round' });
  } else {
    g.moveTo(cx - 6, cy + bob)
      .lineTo(cx - 13, cy + 5 + bob)
      .moveTo(cx + 6, cy + bob)
      .lineTo(cx + 13, cy + 5 + bob)
      .stroke({ color: pal.fur, width: 3.2, cap: 'round' });
  }
}

function drawDynamicAgentAndBeacon(
  g: Graphics,
  adapter: string,
  status: RoomState['status'],
  theme: RoomTheme,
  isOuterBackLeft: boolean,
  phase: number,
) {
  g.clear();
  const isClosed = status === 'CLOSED';
  const deskV0 = isOuterBackLeft ? 0.07 : 0.14;
  const deskV1 = deskV0 + 0.31;
  const chairV = deskV1 + 0.17;

  const pulse = 0.55 + 0.45 * Math.sin(phase * (status === 'WAITING_INPUT' ? 5.2 : 2.8));

  // 1. Live animated monitor screen (Agent logo when using an AI agent, Chicken Invaders when idle/shell!)
  drawMonitorVideo(g, adapter, status, deskV0, phase);

  // 1b. Pulsing red floor alert border when waiting for user confirmation
  if (status === 'WAITING_INPUT') {
    const redFlash = 0.5 + 0.5 * Math.sin(phase * 6.5);
    drawIsoQuad(
      g,
      iso(0.03, 0.03, 0.01),
      iso(0.03, 0.97, 0.01),
      iso(0.97, 0.97, 0.01),
      iso(0.97, 0.03, 0.01),
      0xef4444,
      0.04 + 0.08 * redFlash,
      { color: 0xef4444, width: 1.8 + 1.0 * redFlash, alpha: 0.45 + 0.5 * redFlash },
    );
  }

  // 2. Warm breathing Edison lamp halo
  if (!isClosed) {
    const [lx, ly] = iso(0.82, deskV0 + 0.10, 0.48);
    g.circle(lx, ly + 2, 12 + pulse * 3).fill({ color: PALETTE.ledGlow, alpha: 0.09 * pulse });
  }

  // 3. Cute animated mascot seated in the ergonomic chair
  if (!isClosed) {
    drawMascot(g, status, theme, chairV, phase, pulse);
  }
}

/** Compute a floor's isometric grid bounds, always at least 2x2 so empty/1-room floors feel cozy and align in stacks. */
function computeFloorBounds(rooms: RoomState[]): HouseBounds {
  if (rooms.length === 0) {
    return { minGx: 0, maxGx: 1, minGy: 0, maxGy: 1 };
  }
  let minGx = 0;
  let maxGx = 1;
  let minGy = 0;
  let maxGy = 1;
  for (const r of rooms) {
    minGx = Math.min(minGx, r.position.x);
    maxGx = Math.max(maxGx, r.position.x);
    minGy = Math.min(minGy, r.position.y);
    maxGy = Math.max(maxGy, r.position.y);
  }
  return { minGx, maxGx, minGy, maxGy };
}

/**
 * Dynamic vertical stack spacing between adjacent floors so upper floor slabs sit cleanly
 * above lower floors with zero clipping of desks, monitors, mascots, or waiting badges.
 */
function computeFloorStackStep(bounds: HouseBounds): number {
  const cols = bounds.maxGx - bounds.minGx + 1;
  const rows = bounds.maxGy - bounds.minGy + 1;
  return Math.round((cols + rows) * HH + 56);
}

/** Build the complete floor-by-floor render layout for either Stacked Building View or Single Floor Focus View. */
function computeBuildingLayout(
  rooms: RoomState[],
  floors: FloorGroup[],
  activeFloorKey: string,
): BuildingLayout {
  const isBuildingKey = activeFloorKey === 'BUILDING' || activeFloorKey === 'ALL';

  // Fallback when caller does not supply floors (e.g. standalone/legacy canvas usage)
  if (floors.length === 0) {
    const bounds = computeHouseBounds(rooms);
    const step = computeFloorStackStep(bounds);
    const plan: RenderedFloorPlan = {
      key: 'default',
      floorNumber: 1,
      label: 'Office',
      cwd: '',
      rooms,
      bounds,
      floorIndex: 0,
      offsetY: 0,
      workingCount: rooms.filter((r) => r.status === 'WORKING').length,
      waitingCount: rooms.filter((r) => r.status === 'WAITING_INPUT').length,
      errorCount: rooms.filter((r) => r.status === 'ERROR').length,
    };
    return {
      plans: [plan],
      isStackedBuilding: false,
      buildingBounds: bounds,
      floorStackStep: step,
      totalRooms: rooms.length,
    };
  }

  // Stacked Multi-Story Building View (all floors stacked 1F -> 2F -> 3F...)
  if (isBuildingKey) {
    const localLists = floors.map((f) => assignLocalFloorPositions(f.rooms));
    let minGx = 0;
    let maxGx = 1;
    let minGy = 0;
    let maxGy = 1;
    for (const list of localLists) {
      const b = computeFloorBounds(list);
      minGx = Math.min(minGx, b.minGx);
      maxGx = Math.max(maxGx, b.maxGx);
      minGy = Math.min(minGy, b.minGy);
      maxGy = Math.max(maxGy, b.maxGy);
    }
    const buildingBounds: HouseBounds = { minGx, maxGx, minGy, maxGy };
    const floorStackStep = computeFloorStackStep(buildingBounds);

    let totalRooms = 0;
    const plans: RenderedFloorPlan[] = floors.map((f, idx) => {
      const localRooms = localLists[idx] ?? [];
      totalRooms += localRooms.length;
      return {
        key: f.key,
        floorNumber: f.floorNumber,
        label: f.label,
        cwd: f.cwd,
        rooms: localRooms,
        bounds: buildingBounds,
        floorIndex: idx,
        offsetY: -idx * floorStackStep,
        workingCount: f.workingCount,
        waitingCount: f.waitingCount,
        errorCount: f.errorCount,
      };
    });

    return {
      plans,
      isStackedBuilding: plans.length > 1,
      buildingBounds,
      floorStackStep,
      totalRooms,
    };
  }

  // Single Floor Focus View
  const target = floors.find((f) => f.key === activeFloorKey) ?? floors[0]!;
  const localRooms = assignLocalFloorPositions(target.rooms);
  const bounds = computeFloorBounds(localRooms);
  const floorStackStep = computeFloorStackStep(bounds);
  const plan: RenderedFloorPlan = {
    key: target.key,
    floorNumber: target.floorNumber,
    label: target.label,
    cwd: target.cwd,
    rooms: localRooms,
    bounds,
    floorIndex: 0,
    offsetY: 0,
    workingCount: target.workingCount,
    waitingCount: target.waitingCount,
    errorCount: target.errorCount,
  };

  return {
    plans: [plan],
    isStackedBuilding: false,
    buildingBounds: bounds,
    floorStackStep,
    totalRooms: localRooms.length,
  };
}

/**
 * Draw vertical dark-steel structural columns & a sleek glass elevator/stairwell shaft
 * connecting all stacked stories in Multi-Story Building View.
 */
function drawBuildingConnectors(
  g: Graphics,
  bounds: HouseBounds,
  floorCount: number,
  step: number,
) {
  g.clear();
  if (floorCount <= 1) return;

  const leftCorner = isoToWorld(bounds.minGx, bounds.maxGy);
  const rightCorner = isoToWorld(bounds.maxGx, bounds.minGy);
  const frontCorner = isoToWorld(bounds.maxGx, bounds.maxGy);

  const xL = leftCorner.x - HW;
  const yL = leftCorner.y;
  const xR = rightCorner.x + HW;
  const yR = rightCorner.y;
  const xF = frontCorner.x;
  const yF = frontCorner.y + HH;

  const topOffset = -(floorCount - 1) * step;

  // 1. Left & Right Exterior Dark-Steel Structural H-Columns
  const drawSteelColumn = (cx: number, baseY: number, topY: number, width: number, alpha = 1) => {
    const hw = width / 2;
    // Main column body
    g.rect(cx - hw, topY, width, baseY - topY).fill({ color: 0x1a2033, alpha });
    // Left lit flange
    g.rect(cx - hw, topY, width * 0.28, baseY - topY).fill({ color: 0x3b4561, alpha });
    // Right shaded flange
    g.rect(cx + hw - width * 0.24, topY, width * 0.24, baseY - topY).fill({ color: 0x0f1320, alpha });
    // Subtle metallic edge highlight
    g.moveTo(cx - hw + 1.5, topY)
      .lineTo(cx - hw + 1.5, baseY)
      .stroke({ color: 0x64748b, width: 1, alpha: 0.45 * alpha });
  };

  drawSteelColumn(xL - 3, yL + 18, yL + topOffset - WALL_H * 0.96, 12, 0.96);
  drawSteelColumn(xR + 3, yR + 18, yR + topOffset - WALL_H * 0.96, 12, 0.96);

  // Subtle front-corner architectural tension column (translucent so it never blocks rooms/mascots)
  drawSteelColumn(xF, yF + 14, yF + topOffset, 7, 0.34);

  // Horizontal steel floor-slab collar brackets at each story
  for (let i = 0; i < floorCount; i += 1) {
    const offY = -i * step;
    g.roundRect(xL - 11, yL + offY - 4, 16, 12, 2).fill({ color: 0x2b344d, alpha: 0.95 });
    g.roundRect(xL - 11, yL + offY - 4, 16, 12, 2).stroke({ color: 0x64748b, width: 0.9, alpha: 0.65 });

    g.roundRect(xR - 5, yR + offY - 4, 16, 12, 2).fill({ color: 0x2b344d, alpha: 0.95 });
    g.roundRect(xR - 5, yR + offY - 4, 16, 12, 2).stroke({ color: 0x64748b, width: 0.9, alpha: 0.65 });
  }

  // 2. Sleek Glass Elevator & Stairwell Shaft on the Right Exterior Flank
  const shaftX = xR + 34;
  const shaftW = 34;
  const shaftHalf = shaftW / 2;
  const shaftBottom = yR + 22;
  const shaftTop = yR + topOffset - WALL_H - 22;
  const shaftH = shaftBottom - shaftTop;

  // Drop shadow under elevator shaft
  g.ellipse(shaftX, shaftBottom + 6, 24, 10).fill({ color: 0x090a14, alpha: 0.38 });

  // Horizontal frosted glass skybridge walkways connecting shaft to each floor
  for (let i = 0; i < floorCount; i += 1) {
    const fy = yR - i * step;
    g.rect(xR + 6, fy - 4, shaftX - shaftHalf - (xR + 6) + 2, 10).fill({
      color: 0x252d45,
      alpha: 0.95,
    });
    g.rect(xR + 6, fy - 4, shaftX - shaftHalf - (xR + 6) + 2, 3).fill({
      color: 0x64748b,
      alpha: 0.6,
    });
    // Glass railing on skybridge
    g.rect(xR + 8, fy - 18, shaftX - shaftHalf - (xR + 8), 14).fill({
      color: 0x38bdf8,
      alpha: 0.14,
    });
    g.moveTo(xR + 8, fy - 18)
      .lineTo(shaftX - shaftHalf, fy - 18)
      .stroke({ color: 0x94a3b8, width: 1.3, alpha: 0.75 });
  }

  // Main frosted glass shaft body
  g.roundRect(shaftX - shaftHalf, shaftTop, shaftW, shaftH, 6);
  g.fill({ color: 0x111827, alpha: 0.86 });
  g.stroke({ color: 0x475569, width: 1.8, alpha: 0.9 });

  // Inner cyan-tinted architectural glass sheen
  g.roundRect(shaftX - shaftHalf + 3, shaftTop + 8, shaftW - 6, shaftH - 14, 4);
  g.fill({ color: 0x38bdf8, alpha: 0.08 });

  // Vertical steel guide rails inside shaft
  g.moveTo(shaftX - 7, shaftTop + 10)
    .lineTo(shaftX - 7, shaftBottom - 6)
    .moveTo(shaftX + 7, shaftTop + 10)
    .lineTo(shaftX + 7, shaftBottom - 6)
    .stroke({ color: 0x64748b, width: 1.2, alpha: 0.45 });

  // Diagonal architectural stairwell zig-zag hints & glass reflection streaks
  for (let i = 0; i < floorCount - 1; i += 1) {
    const y0 = yR - i * step;
    const y1 = yR - (i + 1) * step;
    const midY = (y0 + y1) / 2;
    g.moveTo(shaftX - shaftHalf + 4, y0 - 8)
      .lineTo(shaftX + shaftHalf - 4, midY)
      .lineTo(shaftX - shaftHalf + 4, y1 + 8)
      .stroke({ color: 0x94a3b8, width: 1.1, alpha: 0.25 });
  }

  // Rooftop elevator mechanical penthouse cap
  g.roundRect(shaftX - shaftHalf - 4, shaftTop - 10, shaftW + 8, 14, 4);
  g.fill({ color: 0x1e253b, alpha: 0.98 });
  g.stroke({ color: PALETTE.woodBeamTop, width: 1.4, alpha: 0.85 });
}

/**
 * Draw animated glass elevator car + glowing floor-level indicator dots (flashing red on waiting floors).
 */
function drawElevatorDynamic(
  g: Graphics,
  bounds: HouseBounds,
  plans: RenderedFloorPlan[],
  step: number,
  phase: number,
) {
  g.clear();
  if (plans.length <= 1) return;

  const rightCorner = isoToWorld(bounds.maxGx, bounds.minGy);
  const xR = rightCorner.x + HW;
  const yR = rightCorner.y;
  const shaftX = xR + 34;

  // Smoothly gliding glowing elevator car between 1F and top floor
  const minCarY = yR - (plans.length - 1) * step - 18;
  const maxCarY = yR - 18;
  const t = 0.5 - 0.5 * Math.cos(phase * 0.55);
  const carY = maxCarY + (minCarY - maxCarY) * t;

  g.roundRect(shaftX - 10, carY - 12, 20, 24, 3);
  g.fill({ color: 0x1e3a5f, alpha: 0.92 });
  g.stroke({ color: 0x7dd3fc, width: 1.2, alpha: 0.85 });
  g.roundRect(shaftX - 6, carY - 7, 12, 12, 2).fill({ color: 0xfef3c7, alpha: 0.55 });

  // Floor-level glowing indicator dots on the right exterior edge of the elevator shaft
  const redFlash = 0.5 + 0.5 * Math.sin(phase * 6.5);
  for (const plan of plans) {
    const fy = yR + plan.offsetY - 6;
    const hasWait = plan.waitingCount > 0;
    const isWorking = plan.workingCount > 0;
    const dotX = shaftX + 24;

    if (hasWait) {
      g.circle(dotX, fy, 7 + 4.5 * redFlash).fill({ color: 0xef4444, alpha: 0.22 + 0.28 * redFlash });
      g.circle(dotX, fy, 4.8).fill({ color: redFlash > 0.5 ? 0xfca5a5 : 0xef4444, alpha: 0.98 });
      g.circle(dotX, fy, 4.8).stroke({ color: 0x7f1d1d, width: 1.1 });
    } else if (isWorking) {
      g.circle(dotX, fy, 6.5).fill({ color: 0x38bdf8, alpha: 0.2 });
      g.circle(dotX, fy, 4.0).fill({ color: 0x60a5fa, alpha: 0.95 });
    } else {
      g.circle(dotX, fy, 3.6).fill({ color: 0x4ade80, alpha: 0.78 });
    }
  }
}

/** Draw an architectural in-world floor sign plaque mounted on the front-left exterior facade. */
function drawFloorSignPlaque(
  g: Graphics,
  waitingCount: number,
  isFocused: boolean,
  hovered: boolean,
  phase?: number,
) {
  g.clear();
  const w = 152;
  const h = 26;
  const hw = w / 2;
  const hh = h / 2;

  if (waitingCount > 0) {
    const fl = 0.5 + 0.5 * Math.sin((phase ?? 0) * 6.5);
    g.roundRect(-hw - 4, -hh - 4, w + 8, h + 8, 9);
    g.fill({ color: 0xef4444, alpha: 0.16 + 0.26 * fl });
    g.roundRect(-hw, -hh, w, h, 7);
    g.fill({ color: fl > 0.5 ? 0x450a0a : 0x260c14, alpha: 0.96 });
    g.stroke({
      color: fl > 0.5 ? 0xfca5a5 : 0xef4444,
      width: 1.8 + 0.8 * fl,
      alpha: 0.95,
    });
  } else {
    g.roundRect(-hw, -hh, w, h, 7);
    g.fill({ color: hovered ? 0x222842 : 0x161a2c, alpha: 0.94 });
    g.stroke({
      color: hovered ? 0x93c5fd : isFocused ? 0x60a5fa : PALETTE.woodBeamTop,
      width: hovered || isFocused ? 1.8 : 1.3,
      alpha: 0.94,
    });
  }

  // Golden floor number pill on left of plaque
  g.roundRect(-hw + 5, -hh + 4, 28, h - 8, 4);
  g.fill({ color: waitingCount > 0 ? 0xfca5a5 : 0xf3c89c, alpha: 0.96 });
}

export const SpatialOfficeCanvas = memo(function SpatialOfficeCanvas({
  rooms,
  selectedRoomId,
  onSelectRoom,
  nowMs,
  connectionStatus,
  floors = [],
  activeFloorKey = 'BUILDING',
  paused = false,
  onSelectFloor,
  onAddFloor,
  onAddRoomToFloor,
}: SpatialOfficeCanvasProps) {
  const layout = useMemo(
    () => computeBuildingLayout(rooms, floors, activeFloorKey),
    [rooms, floors, activeFloorKey],
  );
  const layoutRef = useRef<BuildingLayout>(layout);
  layoutRef.current = layout;
  const nowMsRef = useRef<number>(nowMs);
  nowMsRef.current = nowMs;
  const pausedRef = useRef<boolean>(paused);
  pausedRef.current = paused;
  const windowFocusedRef = useRef<boolean>(
    typeof document !== 'undefined' ? document.hasFocus() : true,
  );
  const [ecoMode, setEcoMode] = useState<boolean>(loadSavedEcoMode);
  const ecoModeRef = useRef<boolean>(ecoMode);
  ecoModeRef.current = ecoMode;
  const hasActiveAnimRooms = useMemo(
    () =>
      rooms.some(
        (r) =>
          r.status === 'WORKING' ||
          r.status === 'WAITING_INPUT' ||
          r.status === 'STARTING',
      ),
    [rooms],
  );
  const hasActiveAnimRoomsRef = useRef<boolean>(hasActiveAnimRooms);
  hasActiveAnimRoomsRef.current = hasActiveAnimRooms;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const appRef = useRef<Application | null>(null);
  const worldRef = useRef<Container | null>(null);
  const backdropRef = useRef<Graphics | null>(null);
  const connectorsStaticRef = useRef<Graphics | null>(null);
  const connectorsDynamicRef = useRef<Graphics | null>(null);
  const hubDisplayRef = useRef<{
    container: Container;
    frame: Graphics;
    anim: Graphics;
    floorTag: Text;
    titleText: Text;
    clockText: Text;
    statsText: Text;
    tickerText: Text;
  } | null>(null);
  const floorEntriesRef = useRef<Map<string, FloorRenderEntry>>(new Map());
  const roomEntriesRef = useRef<Map<string, RoomRenderEntry>>(new Map());
  const roomWorldPosRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const roomByIdRef = useRef<Map<string, RoomState>>(new Map());
  const hubPosRef = useRef<{ scrX: number; scrY: number }>({ scrX: 0, scrY: -180 });
  const hubWaitingRef = useRef<boolean>(false);

  const selectedRef = useRef<string | null>(selectedRoomId);
  selectedRef.current = selectedRoomId;
  const onSelectRoomRef = useRef(onSelectRoom);
  onSelectRoomRef.current = onSelectRoom;
  const onSelectFloorRef = useRef(onSelectFloor);
  onSelectFloorRef.current = onSelectFloor;

  const [camera, setCamera] = useState({ zoom: 1, panX: 0, panY: 0 });
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const camAnimRef = useRef<number | null>(null);

  const cancelCameraAnim = useCallback(() => {
    if (camAnimRef.current !== null) {
      window.cancelAnimationFrame(camAnimRef.current);
      camAnimRef.current = null;
    }
  }, []);

  const [roomHitPoints, setRoomHitPoints] = useState<Record<string, string>>({});
  const [rendererReady, setRendererReady] = useState(false);
  const [visualStyle, setVisualStyle] = useState<VisualStyle>(loadSavedVisualStyle);
  const [cc0Ready, setCc0Ready] = useState(false);
  const cc0AtlasRef = useRef<CC0SpriteAtlas | null>(null);
  const activeAtlasRef = useRef<CC0SpriteAtlas | null>(null);
  activeAtlasRef.current =
    visualStyle === 'cc0' && cc0Ready ? cc0AtlasRef.current : null;

  useEffect(() => {
    if (cc0Ready) return;
    let alive = true;
    void loadCC0Sprites().then((atlas) => {
      if (!alive) return;
      cc0AtlasRef.current = atlas;
      if (Object.keys(atlas).length > 0) {
        setCc0Ready(true);
      }
    });
    return () => {
      alive = false;
    };
  }, [cc0Ready, connectionStatus]);

  const toggleVisualStyle = useCallback(() => {
    setVisualStyle((prev) => {
      const next: VisualStyle = prev === 'cc0' ? 'vector' : 'cc0';
      try {
        window.localStorage.setItem(VISUAL_STYLE_STORAGE_KEY, next);
      } catch {
        // ignore storage failures
      }
      return next;
    });
  }, []);

  const syncTickerPowerState = useCallback(() => {
    const app = appRef.current;
    if (!app) return;
    if (document.hidden || pausedRef.current) {
      if (app.ticker.started) {
        app.ticker.stop();
      }
      return;
    }
    const targetFps = !windowFocusedRef.current
      ? 4
      : ecoModeRef.current
        ? hasActiveAnimRoomsRef.current
          ? 10
          : 6
        : 30;
    app.ticker.maxFPS = targetFps;
    if (!app.ticker.started) {
      app.ticker.start();
    }
  }, []);

  const toggleEcoMode = useCallback(() => {
    setEcoMode((prev) => {
      const next = !prev;
      ecoModeRef.current = next;
      try {
        window.localStorage.setItem(ECO_MODE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage failures
      }
      syncTickerPowerState();
      return next;
    });
  }, [syncTickerPowerState]);

  useEffect(() => {
    syncTickerPowerState();
  }, [paused, ecoMode, hasActiveAnimRooms, rendererReady, syncTickerPowerState]);

  const computeDefaultCamera = useCallback(
    (curLayout: BuildingLayout, width: number, height: number) => {
      if (width <= 0 || height <= 0) {
        return { zoom: 1, panX: 0, panY: 0 };
      }
      const b = curLayout.buildingBounds;
      const topFloorOffsetY =
        curLayout.plans.length > 0
          ? -(curLayout.plans.length - 1) * curLayout.floorStackStep
          : 0;
      const rightPad = curLayout.isStackedBuilding ? 72 : 24;

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;

      for (let gx = b.minGx; gx <= b.maxGx; gx += 1) {
        for (let gy = b.minGy; gy <= b.maxGy; gy += 1) {
          const p = isoToWorld(gx, gy);
          minX = Math.min(minX, p.x - HW - 32);
          maxX = Math.max(maxX, p.x + HW + rightPad);
          // Rooftop Jumbotron sits atop the highest floor
          minY = Math.min(minY, topFloorOffsetY + p.y - HH - WALL_H - 122);
          // Ground plinth sits under 1F
          maxY = Math.max(maxY, p.y + HH + 54);
        }
      }

      const contentW = Math.max(320, maxX - minX);
      const contentH = Math.max(260, maxY - minY);
      const topReserve = 64;
      const bottomReserve = 48;
      const availH = Math.max(160, height - topReserve - bottomReserve);
      const fitZoom = Math.min(
        MAX_ZOOM,
        Math.max(MIN_ZOOM, Math.min((width - 48) / contentW, availH / contentH)),
      );
      const roundedZoom = Math.round(fitZoom * 100) / 100;
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      return {
        zoom: roundedZoom,
        panX: Math.round(width / 2 - cx * roundedZoom),
        panY: Math.round(topReserve + availH / 2 - cy * roundedZoom),
      };
    },
    [],
  );

  const syncWorldTransform = useCallback((nextCam: { zoom: number; panX: number; panY: number }) => {
    const world = worldRef.current;
    if (world) {
      world.scale.set(nextCam.zoom);
      world.position.set(nextCam.panX, nextCam.panY);
    }
    const hits: Record<string, string> = {};
    for (const [roomId, wp] of roomWorldPosRef.current.entries()) {
      const sx = Math.round(wp.x * nextCam.zoom + nextCam.panX);
      const sy = Math.round(wp.y * nextCam.zoom + nextCam.panY);
      hits[roomId] = `${sx},${sy}`;
    }
    setRoomHitPoints((prev) => {
      const prevKeys = Object.keys(prev);
      const nextKeys = Object.keys(hits);
      if (
        prevKeys.length === nextKeys.length &&
        nextKeys.every((k) => prev[k] === hits[k])
      ) {
        return prev;
      }
      return hits;
    });
  }, []);

  const animateCameraTo = useCallback(
    (target: { zoom: number; panX: number; panY: number }, durationMs = 340) => {
      cancelCameraAnim();
      const start = { ...cameraRef.current };
      const t0 = performance.now();
      const step = (now: number) => {
        const raw = Math.min(1, (now - t0) / durationMs);
        const ease = 1 - Math.pow(1 - raw, 3);
        const cur = {
          zoom: Math.round((start.zoom + (target.zoom - start.zoom) * ease) * 100) / 100,
          panX: Math.round(start.panX + (target.panX - start.panX) * ease),
          panY: Math.round(start.panY + (target.panY - start.panY) * ease),
        };
        cameraRef.current = cur;
        setCamera(cur);
        syncWorldTransform(cur);
        if (raw < 1) {
          camAnimRef.current = window.requestAnimationFrame(step);
        } else {
          camAnimRef.current = null;
        }
      };
      camAnimRef.current = window.requestAnimationFrame(step);
    },
    [cancelCameraAnim, syncWorldTransform],
  );

  const focusRoom = useCallback(
    (roomId: string) => {
      const host = hostRef.current;
      const wp = roomWorldPosRef.current.get(roomId);
      if (!host || !wp || host.clientWidth <= 0 || host.clientHeight <= 0) return;
      const targetZoom = Math.min(MAX_ZOOM, Math.max(1.2, cameraRef.current.zoom));
      const target = {
        zoom: Math.round(targetZoom * 100) / 100,
        panX: Math.round(host.clientWidth / 2 - wp.x * targetZoom),
        panY: Math.round(host.clientHeight / 2 - (wp.y - WALL_H * 0.2) * targetZoom),
      };
      animateCameraTo(target, 340);
    },
    [animateCameraTo],
  );

  const resetView = useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    const next = computeDefaultCamera(layoutRef.current, host.clientWidth, host.clientHeight);
    animateCameraTo(next, 320);
  }, [animateCameraTo, computeDefaultCamera]);

  const zoomBy = useCallback(
    (factor: number) => {
      cancelCameraAnim();
      const host = hostRef.current;
      if (!host) return;
      const cur = cameraRef.current;
      const nextZoom =
        Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, cur.zoom * factor)) * 100) / 100;
      const cx = host.clientWidth / 2;
      const cy = host.clientHeight / 2;
      const worldX = (cx - cur.panX) / cur.zoom;
      const worldY = (cy - cur.panY) / cur.zoom;
      const next = {
        zoom: nextZoom,
        panX: Math.round(cx - worldX * nextZoom),
        panY: Math.round(cy - worldY * nextZoom),
      };
      cameraRef.current = next;
      setCamera(next);
      syncWorldTransform(next);
    },
    [cancelCameraAnim, syncWorldTransform],
  );

  // Initialize PixiJS Application once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let app: Application | null = null;
    let phase = 0;

    const initPixi = async () => {
      const nextApp = new Application();
      await nextApp.init({
        backgroundAlpha: 0,
        antialias: true,
        powerPreference: 'low-power',
        resolution: Math.min(window.devicePixelRatio || 1, 1.5),
        autoDensity: true,
        resizeTo: host,
      });

      if (cancelled) {
        nextApp.destroy(true, { children: true });
        return;
      }

      app = nextApp;
      appRef.current = nextApp;
      nextApp.canvas.style.display = 'block';
      nextApp.canvas.style.width = '100%';
      nextApp.canvas.style.height = '100%';
      nextApp.canvas.setAttribute('data-testid', 'spatial-pixi-canvas');
      host.appendChild(nextApp.canvas);

      const world = new Container();
      world.sortableChildren = true;
      worldRef.current = world;
      nextApp.stage.addChild(world);

      const backdrop = new Graphics();
      backdrop.zIndex = -1000;
      backdropRef.current = backdrop;
      world.addChild(backdrop);

      const connectorsStatic = new Graphics();
      connectorsStatic.zIndex = -200;
      connectorsStaticRef.current = connectorsStatic;
      world.addChild(connectorsStatic);

      const connectorsDynamic = new Graphics();
      connectorsDynamic.zIndex = -150;
      connectorsDynamicRef.current = connectorsDynamic;
      world.addChild(connectorsDynamic);

      // Central Command Jumbotron Screen (mounted atop the highest floor's rooftop)
      const hubContainer = new Container();
      hubContainer.zIndex = 50000;
      hubContainer.eventMode = 'none';
      const hubFrame = new Graphics();
      const hubAnim = new Graphics();
      const hubFloorTag = new Text({
        text: '1F',
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 12,
          fontWeight: '800',
          fill: 0x1e1b2e,
        },
      });
      hubFloorTag.anchor.set(0.5, 0.5);

      const hubTitleText = new Text({
        text: 'CENTRAL OVERVIEW',
        style: {
          fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
          fontSize: 12,
          fontWeight: '800',
          fill: 0xf8fafc,
          letterSpacing: 0.4,
        },
      });
      hubTitleText.anchor.set(0, 0.5);

      const hubClockText = new Text({
        text: '00:00:00',
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 10.5,
          fontWeight: '700',
          fill: 0x93c5fd,
        },
      });
      hubClockText.anchor.set(1, 0.5);

      const hubStatsText = new Text({
        text: 'Rooms: 0 · Work: 0 · Wait: 0 · Idle: 0',
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 10.5,
          fontWeight: '700',
          fill: 0xe2e8f0,
        },
      });
      hubStatsText.anchor.set(0.5, 0.5);

      const hubTickerText = new Text({
        text: 'All terminals nominal',
        style: {
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          fontSize: 9.5,
          fill: 0xa5b4cf,
        },
      });
      hubTickerText.anchor.set(0.5, 0.5);

      hubContainer.addChild(
        hubFrame,
        hubAnim,
        hubFloorTag,
        hubTitleText,
        hubClockText,
        hubStatsText,
        hubTickerText,
      );
      world.addChild(hubContainer);
      hubDisplayRef.current = {
        container: hubContainer,
        frame: hubFrame,
        anim: hubAnim,
        floorTag: hubFloorTag,
        titleText: hubTitleText,
        clockText: hubClockText,
        statsText: hubStatsText,
        tickerText: hubTickerText,
      };

      const onVisibility = () => {
        syncTickerPowerState();
      };
      const onFocus = () => {
        windowFocusedRef.current = true;
        syncTickerPowerState();
      };
      const onBlur = () => {
        windowFocusedRef.current = false;
        syncTickerPowerState();
      };
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onBlur);

      let lastHubAnimStep = -1;
      syncTickerPowerState();

      nextApp.ticker.add((ticker) => {
        if (document.hidden || pausedRef.current) return;
        phase += Math.min(ticker.deltaMS, 250) / 1000;
        const curLayout = layoutRef.current;

        for (const entry of roomEntriesRef.current.values()) {
          if (entry.status === 'CLOSED' && entry.staticDynamicDone) {
            continue;
          }
          drawDynamicAgentAndBeacon(
            entry.dynamicLayer,
            entry.adapter,
            entry.status,
            entry.theme,
            entry.isOuterBackLeft,
            phase,
          );
          entry.staticDynamicDone = entry.status === 'CLOSED';
          if (entry.status === 'WAITING_INPUT') {
            const bright = Math.sin(phase * 6.5) > 0;
            if (entry.lastBlinkBright !== bright) {
              entry.lastBlinkBright = bright;
              drawRoomLabelPill(entry.labelBg, entry.status, entry.selected, entry.hovered, phase);
              entry.statusText.style.fill = bright ? '#fecaca' : '#f87171';
            }
          }
        }

        const floorBlinkStep = Math.floor(phase * 4);
        for (const flEntry of floorEntriesRef.current.values()) {
          if (flEntry.waitingCount > 0 && flEntry.lastBlinkStep !== floorBlinkStep) {
            flEntry.lastBlinkStep = floorBlinkStep;
            drawFloorSignPlaque(
              flEntry.signBg,
              flEntry.waitingCount,
              flEntry.isFocused,
              flEntry.hovered,
              phase,
            );
          }
        }

        if (connectorsDynamicRef.current) {
          if (curLayout.plans.length > 1) {
            drawElevatorDynamic(
              connectorsDynamicRef.current,
              curLayout.buildingBounds,
              curLayout.plans,
              curLayout.floorStackStep,
              phase,
            );
          } else {
            connectorsDynamicRef.current.clear();
          }
        }

        const hub = hubDisplayRef.current;
        const hubStep = Math.floor(phase * 5);
        if (hub && hubStep !== lastHubAnimStep) {
          lastHubAnimStep = hubStep;
          const { scrX, scrY } = hubPosRef.current;
          const g = hub.anim;
          g.clear();
          const hasWait = hubWaitingRef.current;
          if (hasWait) {
            const fl = 0.5 + 0.5 * Math.sin(phase * 6.5);
            g.roundRect(scrX - 134, scrY - 48, 268, 96, 12);
            g.stroke({
              color: fl > 0.5 ? 0xf87171 : 0xef4444,
              width: 2.2 + fl * 1.2,
              alpha: 0.85,
            });
          }
          const barCount = 18;
          const startX = scrX - 108;
          const baseY = scrY + 37;
          for (let i = 0; i < barCount; i += 1) {
            const h = 3 + 7 * (0.5 + 0.5 * Math.sin(phase * (2.6 + (i % 5) * 0.4) + i * 0.7));
            g.roundRect(startX + i * 12.2, baseY - h, 7, h, 2).fill({
              color: hasWait
                ? 0xf87171
                : i % 3 === 0
                  ? 0x60a5fa
                  : i % 3 === 1
                    ? 0x2dd4bf
                    : 0xa78bfa,
              alpha: 0.65,
            });
          }
        }
      });

      const initialCam = computeDefaultCamera(
        layoutRef.current,
        host.clientWidth,
        host.clientHeight,
      );
      cameraRef.current = initialCam;
      setCamera(initialCam);
      syncWorldTransform(initialCam);
      setRendererReady(true);

      (nextApp as unknown as { __cleanupVis?: () => void }).__cleanupVis = () => {
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('blur', onBlur);
      };
    };

    void initPixi();

    const resizeObserver = new ResizeObserver(() => {
      if (!appRef.current || !hostRef.current) return;
      const w = hostRef.current.clientWidth;
      const h = hostRef.current.clientHeight;
      if (w <= 0 || h <= 0) return;
      cancelCameraAnim();
      appRef.current.resize();
      const next = computeDefaultCamera(layoutRef.current, w, h);
      cameraRef.current = next;
      setCamera(next);
      syncWorldTransform(next);
    });
    resizeObserver.observe(host);

    return () => {
      cancelled = true;
      cancelCameraAnim();
      resizeObserver.disconnect();
      roomEntriesRef.current.clear();
      floorEntriesRef.current.clear();
      roomWorldPosRef.current.clear();
      roomByIdRef.current.clear();
      worldRef.current = null;
      backdropRef.current = null;
      connectorsStaticRef.current = null;
      connectorsDynamicRef.current = null;
      hubDisplayRef.current = null;
      if (app) {
        const cleanupVis = (app as unknown as { __cleanupVis?: () => void }).__cleanupVis;
        cleanupVis?.();
        app.destroy(true, { children: true });
        appRef.current = null;
      }
      setRendererReady(false);
    };
  }, [cancelCameraAnim, computeDefaultCamera, syncWorldTransform]);

  // Delta-driven multi-story building synchronization
  const hasCenteredRoomsRef = useRef(false);
  useEffect(() => {
    const world = worldRef.current;
    const backdrop = backdropRef.current;
    const connectorsStatic = connectorsStaticRef.current;
    if (!world || !backdrop || !connectorsStatic || !rendererReady) return;

    const { plans, isStackedBuilding, buildingBounds, floorStackStep } = layout;
    const activeAtlas = visualStyle === 'cc0' && cc0Ready ? cc0AtlasRef.current : null;
    activeAtlasRef.current = activeAtlas;
    const currentVisualKey = activeAtlas ? 'cc0' : 'vector';

    // 1. Ground shadow & studio grid beneath 1F
    drawHouseShadow(backdrop, buildingBounds);

    // 2. Multi-story architectural steel columns & side glass elevator shaft
    drawBuildingConnectors(connectorsStatic, buildingBounds, plans.length, floorStackStep);

    // 3. Synchronize each floor's Pixi Container, common zones, rooms, and clickable floor sign plaque
    const floorEntries = floorEntriesRef.current;
    const roomEntries = roomEntriesRef.current;
    const seenFloors = new Set<string>();
    const seenRooms = new Set<string>();
    const nextWorldPositions = new Map<string, { x: number; y: number }>();
    const nextRoomById = new Map<string, RoomState>();

    const allRenderedRooms: RoomState[] = [];

    for (const plan of plans) {
      seenFloors.add(plan.key);
      const bounds = plan.bounds;
      const boundsKey = `${bounds.minGx},${bounds.maxGx},${bounds.minGy},${bounds.maxGy}`;
      const isFocused = !isStackedBuilding && activeFloorKey === plan.key;

      let flEntry = floorEntries.get(plan.key);
      if (!flEntry) {
        const container = new Container();
        container.sortableChildren = true;

        // Clickable In-World Floor Sign Plaque mounted on front-left exterior facade
        const signContainer = new Container();
        signContainer.zIndex = 900;
        signContainer.eventMode = 'static';
        signContainer.cursor = 'pointer';

        const signBg = new Graphics();
        const signBadgeText = new Text({
          text: `${plan.floorNumber}F`,
          style: {
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: 10.5,
            fontWeight: '800',
            fill: 0x161926,
          },
        });
        signBadgeText.anchor.set(0.5, 0.5);
        signBadgeText.position.set(-57, 0);

        const signLabelText = new Text({
          text: plan.label,
          style: {
            fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
            fontSize: 10.5,
            fontWeight: '700',
            fill: 0xf1f5f9,
          },
        });
        signLabelText.anchor.set(0, 0.5);
        signLabelText.position.set(-38, 0);

        const signCountText = new Text({
          text: '0',
          style: {
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: 9.5,
            fontWeight: '700',
            fill: 0x94a3b8,
          },
        });
        signCountText.anchor.set(1, 0.5);
        signCountText.position.set(69, 0);

        signContainer.addChild(signBg, signBadgeText, signLabelText, signCountText);
        container.addChild(signContainer);

        const floorKeyForClick = plan.key;
        let signDown: { pointerId: number; x: number; y: number } | null = null;
        signContainer.on('pointerdown', (e) => {
          if (activePointersRef.current.size > 1 || gestureSuppressedClickRef.current) {
            signDown = null;
            return;
          }
          signDown = { pointerId: e.pointerId, x: e.global.x, y: e.global.y };
        });
        signContainer.on('pointerup', (e) => {
          if (!signDown || signDown.pointerId !== e.pointerId) return;
          const dist = Math.hypot(e.global.x - signDown.x, e.global.y - signDown.y);
          signDown = null;
          if (
            dist < 8 &&
            !gestureSuppressedClickRef.current &&
            activePointersRef.current.size <= 1 &&
            onSelectFloorRef.current
          ) {
            onSelectFloorRef.current(floorKeyForClick);
          }
        });
        signContainer.on('pointerover', () => {
          const cur = floorEntries.get(floorKeyForClick);
          if (cur && !cur.hovered) {
            cur.hovered = true;
            drawFloorSignPlaque(cur.signBg, cur.waitingCount, cur.isFocused, true);
          }
        });
        signContainer.on('pointerout', () => {
          const cur = floorEntries.get(floorKeyForClick);
          if (cur && cur.hovered) {
            cur.hovered = false;
            drawFloorSignPlaque(cur.signBg, cur.waitingCount, cur.isFocused, false);
          }
        });

        world.addChild(container);
        flEntry = {
          key: plan.key,
          floorNumber: plan.floorNumber,
          floorIndex: plan.floorIndex,
          offsetY: plan.offsetY,
          waitingCount: plan.waitingCount,
          hovered: false,
          isFocused,
          container,
          loungeTiles: new Map(),
          signContainer,
          signBg,
          signBadgeText,
          signLabelText,
          signCountText,
        };
        floorEntries.set(plan.key, flEntry);
      }

      // Position floor container at stacked elevation & zIndex
      flEntry.floorNumber = plan.floorNumber;
      flEntry.floorIndex = plan.floorIndex;
      flEntry.offsetY = plan.offsetY;
      flEntry.waitingCount = plan.waitingCount;
      flEntry.isFocused = isFocused;
      flEntry.container.position.set(0, plan.offsetY);
      flEntry.container.zIndex = plan.floorIndex * 1000;

      // Position & update in-world floor sign plaque on the front-left exterior facade
      const leftCorner = isoToWorld(bounds.minGx, bounds.maxGy);
      const botCorner = isoToWorld(bounds.maxGx, bounds.maxGy);
      const signX = Math.round((leftCorner.x - HW + botCorner.x) / 2 - 28);
      const signY = Math.round((leftCorner.y + botCorner.y + HH) / 2 + 24);
      flEntry.signContainer.position.set(signX, signY);
      flEntry.signBadgeText.text = `${plan.floorNumber}F`;
      flEntry.signLabelText.text = plan.label.slice(0, 12);
      flEntry.signCountText.text =
        plan.waitingCount > 0 ? `! ${plan.rooms.length}` : `${plan.rooms.length}`;
      flEntry.signCountText.style.fill = plan.waitingCount > 0 ? 0xfca5a5 : 0x94a3b8;
      drawFloorSignPlaque(flEntry.signBg, plan.waitingCount, isFocused, flEntry.hovered);

      // Common zones on unoccupied tiles of this floor
      const occupied = new Set<string>();
      for (const r of plan.rooms) {
        occupied.add(`${r.position.x},${r.position.y}`);
      }
      const neededLounges = new Set<string>();
      for (let gx = bounds.minGx; gx <= bounds.maxGx; gx += 1) {
        for (let gy = bounds.minGy; gy <= bounds.maxGy; gy += 1) {
          const cellKey = `${gx},${gy}`;
          if (!occupied.has(cellKey)) {
            neededLounges.add(cellKey);
            let tileContainer = flEntry.loungeTiles.get(cellKey);
            if (!tileContainer) {
              tileContainer = new Container();
              const g = new Graphics();
              const spriteLayer = new Container();
              tileContainer.addChild(g, spriteLayer);
              flEntry.container.addChild(tileContainer);
              flEntry.loungeTiles.set(cellKey, tileContainer);
            }
            const wp = isoToWorld(gx, gy);
            tileContainer.position.set(wp.x, wp.y);
            tileContainer.zIndex = Math.round((gx + gy) * 100);
            const g = tileContainer.children[0] as Graphics;
            const spriteLayer = tileContainer.children[1] as Container;
            drawSharedCommonTile(g, spriteLayer, gx, gy, bounds, activeAtlas);
          }
        }
      }
      for (const [key, tileContainer] of flEntry.loungeTiles.entries()) {
        if (!neededLounges.has(key)) {
          flEntry.container.removeChild(tileContainer);
          tileContainer.destroy({ children: true });
          flEntry.loungeTiles.delete(key);
        }
      }

      // Rooms on this floor
      for (let idx = 0; idx < plan.rooms.length; idx += 1) {
        const room = plan.rooms[idx]!;
        seenRooms.add(room.roomId);
        allRenderedRooms.push(room);
        nextRoomById.set(room.roomId, room);

        const isSelected = room.roomId === selectedRoomId;
        const meta = getStatusMeta(room.status);
        const theme = getRoomTheme(room, idx);
        const localPos = isoToWorld(room.position.x, room.position.y);
        const worldX = localPos.x;
        const worldY = localPos.y + plan.offsetY;
        nextWorldPositions.set(room.roomId, { x: worldX, y: worldY });

        const isOuterBackLeft = room.position.x === bounds.minGx;
        const elapsed = formatElapsed(room.task.startedAt ?? room.process.startedAt, nowMsRef.current);
        const taskLabel = room.task.name ? `${room.task.name} · ${elapsed}` : `Elapsed ${elapsed}`;

        let entry = roomEntries.get(room.roomId);
        // If room moved to a different floor container, recreate cleanly inside the new floor
        if (entry && entry.floorKey !== plan.key) {
          entry.container.parent?.removeChild(entry.container);
          entry.labelContainer.parent?.removeChild(entry.labelContainer);
          entry.container.destroy({ children: true });
          entry.labelContainer.destroy({ children: true });
          roomEntries.delete(room.roomId);
          entry = undefined;
        }

        if (!entry) {
          const container = new Container();
          container.position.set(localPos.x, localPos.y);
          container.zIndex = Math.round((room.position.x + room.position.y) * 100);
          container.eventMode = 'static';
          container.cursor = 'pointer';
          container.hitArea = new Polygon([
            0,
            -HH - WALL_H * 0.65,
            HW,
            -WALL_H * 0.25,
            HW,
            8,
            0,
            HH,
            -HW,
            8,
            -HW,
            -WALL_H * 0.25,
          ]);

          const staticLayer = new Graphics();
          const cc0FloorLayer = new Container();
          const cc0MonitorLayer = new Graphics();
          const cc0ChairLayer = new Container();
          const dynamicLayer = new Graphics();
          container.addChild(
            staticLayer,
            cc0FloorLayer,
            cc0MonitorLayer,
            cc0ChairLayer,
            dynamicLayer,
          );

          const labelContainer = new Container();
          labelContainer.position.set(localPos.x, localPos.y + HH - 28);
          labelContainer.zIndex = 850;
          labelContainer.eventMode = 'static';
          labelContainer.cursor = 'pointer';

          const labelBg = new Graphics();
          const nameText = new Text({
            text: room.name,
            style: {
              fontFamily: 'system-ui, -apple-system, Segoe UI, sans-serif',
              fontSize: 10,
              fontWeight: '700',
              fill: 0xf1f5f9,
            },
          });
          nameText.anchor.set(0, 0);
          nameText.position.set(-68, -11);

          const statusText = new Text({
            text: `${meta.glyph} ${meta.shortCode}`,
            style: {
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 9.5,
              fontWeight: '700',
              fill: meta.accentCss,
            },
          });
          statusText.anchor.set(1, 0);
          statusText.position.set(68, -10.5);

          const subText = new Text({
            text: taskLabel,
            style: {
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: 8.8,
              fill: 0xa5b4cf,
            },
          });
          subText.anchor.set(0, 0);
          subText.position.set(-68, 2);

          labelContainer.addChild(labelBg, nameText, statusText, subText);
          flEntry.container.addChild(container, labelContainer);

          let downState: { pointerId: number; x: number; y: number } | null = null;
          const roomIdForClick = room.roomId;
          const bindClick = (target: Container) => {
            target.on('pointerdown', (e) => {
              if (activePointersRef.current.size > 1 || gestureSuppressedClickRef.current) {
                downState = null;
                return;
              }
              downState = { pointerId: e.pointerId, x: e.global.x, y: e.global.y };
            });
            target.on('pointerup', (e) => {
              if (!downState || downState.pointerId !== e.pointerId) return;
              const dist = Math.hypot(e.global.x - downState.x, e.global.y - downState.y);
              downState = null;
              if (
                dist < 8 &&
                !gestureSuppressedClickRef.current &&
                activePointersRef.current.size <= 1
              ) {
                onSelectRoomRef.current(roomIdForClick);
              }
            });
            target.on('pointerover', () => {
              const cur = roomEntries.get(roomIdForClick);
              const latestRoom = roomByIdRef.current.get(roomIdForClick);
              const curPlan = layoutRef.current.plans.find((p) => p.key === cur?.floorKey);
              if (cur && !cur.hovered && latestRoom && curPlan) {
                cur.hovered = true;
                drawStaticRoom(
                  cur.staticLayer,
                  cur.cc0FloorLayer,
                  cur.cc0MonitorLayer,
                  cur.cc0ChairLayer,
                  latestRoom,
                  cur.theme,
                  curPlan.bounds,
                  cur.selected,
                  true,
                  activeAtlasRef.current,
                );
                drawRoomLabelPill(cur.labelBg, latestRoom.status, cur.selected, true);
              }
            });
            target.on('pointerout', () => {
              const cur = roomEntries.get(roomIdForClick);
              const latestRoom = roomByIdRef.current.get(roomIdForClick);
              const curPlan = layoutRef.current.plans.find((p) => p.key === cur?.floorKey);
              if (cur && cur.hovered && latestRoom && curPlan) {
                cur.hovered = false;
                drawStaticRoom(
                  cur.staticLayer,
                  cur.cc0FloorLayer,
                  cur.cc0MonitorLayer,
                  cur.cc0ChairLayer,
                  latestRoom,
                  cur.theme,
                  curPlan.bounds,
                  cur.selected,
                  false,
                  activeAtlasRef.current,
                );
                drawRoomLabelPill(cur.labelBg, latestRoom.status, cur.selected, false);
              }
            });
          };
          bindClick(container);
          bindClick(labelContainer);

          entry = {
            roomId: room.roomId,
            floorKey: plan.key,
            version: -1,
            adapter: room.adapter,
            status: room.status,
            selected: isSelected,
            hovered: false,
            taskName: room.task.name,
            theme,
            boundsKey: '',
            visualKey: '',
            isOuterBackLeft,
            container,
            staticLayer,
            cc0FloorLayer,
            cc0MonitorLayer,
            cc0ChairLayer,
            dynamicLayer,
            labelContainer,
            labelBg,
            nameText,
            statusText,
            subText,
            isoX: localPos.x,
            isoY: localPos.y,
            worldX,
            worldY,
          };
          roomEntries.set(room.roomId, entry);
        }

        const posChanged = entry.isoX !== localPos.x || entry.isoY !== localPos.y;
        entry.worldX = worldX;
        entry.worldY = worldY;
        entry.isOuterBackLeft = isOuterBackLeft;

        if (
          entry.version !== room.version ||
          entry.status !== room.status ||
          entry.selected !== isSelected ||
          entry.theme !== theme ||
          entry.boundsKey !== boundsKey ||
          entry.visualKey !== currentVisualKey ||
          posChanged
        ) {
          entry.version = room.version;
          entry.adapter = room.adapter;
          entry.status = room.status;
          entry.selected = isSelected;
          entry.taskName = room.task.name;
          entry.theme = theme;
          entry.boundsKey = boundsKey;
          entry.visualKey = currentVisualKey;
          entry.isoX = localPos.x;
          entry.isoY = localPos.y;
          entry.staticDynamicDone = false;
          entry.lastBlinkBright = undefined;
          entry.container.position.set(localPos.x, localPos.y);
          entry.container.zIndex = Math.round((room.position.x + room.position.y) * 100);
          entry.labelContainer.position.set(localPos.x, localPos.y + HH - 28);
          drawStaticRoom(
            entry.staticLayer,
            entry.cc0FloorLayer,
            entry.cc0MonitorLayer,
            entry.cc0ChairLayer,
            room,
            theme,
            bounds,
            isSelected,
            entry.hovered,
            activeAtlas,
          );
          drawRoomLabelPill(entry.labelBg, room.status, isSelected, entry.hovered);
          entry.nameText.text = room.name;
          entry.statusText.text = `${meta.glyph} ${meta.shortCode}`;
          entry.statusText.style.fill = meta.accentCss;
        }

        if (entry.subText.text !== taskLabel) {
          entry.subText.text = taskLabel;
        }
      }
    }

    // Remove stale rooms
    for (const [id, entry] of roomEntries.entries()) {
      if (!seenRooms.has(id)) {
        entry.container.parent?.removeChild(entry.container);
        entry.labelContainer.parent?.removeChild(entry.labelContainer);
        entry.container.destroy({ children: true });
        entry.labelContainer.destroy({ children: true });
        roomEntries.delete(id);
      }
    }

    // Remove stale floors
    for (const [key, flEntry] of floorEntries.entries()) {
      if (!seenFloors.has(key)) {
        world.removeChild(flEntry.container);
        flEntry.container.destroy({ children: true });
        floorEntries.delete(key);
      }
    }

    roomWorldPosRef.current = nextWorldPositions;
    roomByIdRef.current = nextRoomById;

    // 4. Update Central Overview Jumbotron Screen (268 x 96) atop highest floor's rooftop
    const hub = hubDisplayRef.current;
    if (hub) {
      const topFloorOffsetY =
        plans.length > 0 ? -(plans.length - 1) * floorStackStep : 0;
      const topC = isoToWorld(buildingBounds.minGx, buildingBounds.minGy);
      const scrX = topC.x;
      const scrY = topFloorOffsetY + topC.y - HH - WALL_H - 66;
      const beamY = topFloorOffsetY + topC.y - HH - WALL_H - 6;
      hubPosRef.current = { scrX, scrY };

      const singlePlan = plans.length === 1 ? plans[0]! : null;
      const floorCode = isStackedBuilding
        ? `${plans.length}F`
        : singlePlan
          ? `${singlePlan.floorNumber}F`
          : '1F';
      const floorTitle = isStackedBuilding
        ? `BUILDING · ${plans.length}F`
        : singlePlan
          ? `${singlePlan.floorNumber}F · ${singlePlan.label.toUpperCase().slice(0, 14)}`
          : 'CENTRAL OVERVIEW';

      const workCnt = allRenderedRooms.filter((r) => r.status === 'WORKING').length;
      const waitCnt = allRenderedRooms.filter((r) => r.status === 'WAITING_INPUT').length;
      const idleCnt = allRenderedRooms.filter((r) => r.status === 'IDLE').length;
      const errCnt = allRenderedRooms.filter((r) => r.status === 'ERROR').length;
      hubWaitingRef.current = waitCnt > 0;

      const g = hub.frame;
      g.clear();
      // Twin dark-metal architectural mounting struts anchored into highest floor's walnut crown beam
      g.moveTo(scrX - 54, scrY + 46)
        .lineTo(scrX - 38, beamY)
        .moveTo(scrX + 54, scrY + 46)
        .lineTo(scrX + 38, beamY)
        .stroke({ color: PALETTE.metalMid, width: 4.5, cap: 'round' });
      // Outer walnut architectural bezel
      g.roundRect(scrX - 134, scrY - 48, 268, 96, 12);
      g.fill({ color: 0x151828, alpha: 0.96 });
      g.stroke({
        color: waitCnt > 0 ? 0xef4444 : PALETTE.woodBeamTop,
        width: 2.2,
        alpha: 0.92,
      });
      // Inner screen glass panel
      g.roundRect(scrX - 126, scrY - 41, 252, 82, 8);
      g.fill({ color: 0x0e1322, alpha: 0.96 });
      // Top header divider line
      g.moveTo(scrX - 118, scrY - 17)
        .lineTo(scrX + 118, scrY - 17)
        .stroke({ color: 0x334155, width: 1, alpha: 0.8 });
      // Golden floor badge pill inside top-left of screen
      g.roundRect(scrX - 118, scrY - 37, 36, 16, 4);
      g.fill({ color: 0xf3c89c, alpha: 0.96 });

      hub.floorTag.text = floorCode;
      hub.floorTag.position.set(scrX - 100, scrY - 29);

      hub.titleText.text = floorTitle;
      hub.titleText.position.set(scrX - 75, scrY - 29);

      const d = new Date(nowMsRef.current);
      const pad2 = (n: number) => String(n).padStart(2, '0');
      hub.clockText.text = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      hub.clockText.position.set(scrX + 118, scrY - 29);

      const errPart = errCnt > 0 ? ` · ✕ Err ${errCnt}` : '';
      hub.statsText.text = `Rooms ${allRenderedRooms.length} · ⚙ Work ${workCnt} · ▲ Wait ${waitCnt} · ● Idle ${idleCnt}${errPart}`;
      hub.statsText.style.fill = waitCnt > 0 ? 0xfecaca : 0xe2e8f0;
      hub.statsText.position.set(scrX, scrY - 2);

      const summary =
        waitCnt > 0
          ? `⚠ ${waitCnt} terminal(s) waiting for confirmation!`
          : allRenderedRooms.length === 0
            ? 'Empty floor — click + Terminal'
            : isStackedBuilding
              ? plans
                  .map((p) => `${p.floorNumber}F ${p.label} (${p.rooms.length})`)
                  .join(' · ')
                  .slice(0, 44)
              : allRenderedRooms
                  .slice(0, 3)
                  .map((r) => `${r.name} [${r.adapter}]`)
                  .join('  ·  ')
                  .slice(0, 44);
      hub.tickerText.text = summary;
      hub.tickerText.style.fill = waitCnt > 0 ? 0xf87171 : 0x94a3b8;
      hub.tickerText.position.set(scrX, scrY + 15);
    }

    if (!hasCenteredRoomsRef.current && (allRenderedRooms.length > 0 || plans.length > 0) && hostRef.current) {
      hasCenteredRoomsRef.current = true;
      const next = computeDefaultCamera(
        layout,
        hostRef.current.clientWidth,
        hostRef.current.clientHeight,
      );
      cameraRef.current = next;
      setCamera(next);
      syncWorldTransform(next);
    } else {
      syncWorldTransform(cameraRef.current);
    }
  }, [
    layout,
    selectedRoomId,
    rendererReady,
    activeFloorKey,
    visualStyle,
    cc0Ready,
    computeDefaultCamera,
    syncWorldTransform,
  ]);

  // Lightweight text-only clock & elapsed duration updater (ZERO geometry/building redraws!)
  useEffect(() => {
    if (!rendererReady || paused) return;
    const hub = hubDisplayRef.current;
    if (hub) {
      const d = new Date(nowMs);
      const pad2 = (n: number) => String(n).padStart(2, '0');
      const nextClock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
      if (hub.clockText.text !== nextClock) {
        hub.clockText.text = nextClock;
      }
    }
    for (const entry of roomEntriesRef.current.values()) {
      const room = roomByIdRef.current.get(entry.roomId);
      if (!room) continue;
      const elapsed = formatElapsed(room.task.startedAt ?? room.process.startedAt, nowMs);
      const nextSub = room.task.name
        ? `${room.task.name} · ${elapsed}`
        : `Elapsed ${elapsed}`;
      if (entry.subText.text !== nextSub) {
        entry.subText.text = nextSub;
      }
    }
  }, [nowMs, rendererReady, paused]);

  // Re-center smoothly when switching between Building View and Floor Focus View, or when floor count changes
  const prevFloorKeyRef = useRef<string>(activeFloorKey);
  const prevPlanCountRef = useRef<number>(layout.plans.length);
  useEffect(() => {
    if (!rendererReady || !hostRef.current) return;
    if (
      activeFloorKey !== prevFloorKeyRef.current ||
      layout.plans.length !== prevPlanCountRef.current
    ) {
      prevFloorKeyRef.current = activeFloorKey;
      prevPlanCountRef.current = layout.plans.length;
      const next = computeDefaultCamera(
        layout,
        hostRef.current.clientWidth,
        hostRef.current.clientHeight,
      );
      animateCameraTo(next, 320);
    }
  }, [activeFloorKey, layout, rendererReady, computeDefaultCamera, animateCameraTo]);

  // Smoothly focus camera onto newly selected room when selection changes
  const prevSelectedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!rendererReady) return;
    if (selectedRoomId && selectedRoomId !== prevSelectedRef.current) {
      focusRoom(selectedRoomId);
    }
    prevSelectedRef.current = selectedRoomId;
  }, [selectedRoomId, rendererReady, focusRoom]);

  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const gestureSuppressedClickRef = useRef(false);
  const pinchStateRef = useRef<{
    id0: number;
    id1: number;
    dist: number;
    midX: number;
    midY: number;
    zoom: number;
    panX: number;
    panY: number;
  } | null>(null);
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  }>({ active: false, startX: 0, startY: 0, origPanX: 0, origPanY: 0 });

  const anchorPinchFromPointers = useCallback(() => {
    const entries = Array.from(activePointersRef.current.entries());
    if (entries.length < 2) {
      pinchStateRef.current = null;
      return;
    }
    const [id0, p0] = entries[0]!;
    const [id1, p1] = entries[1]!;
    const rect = hostRef.current?.getBoundingClientRect();
    const dist = Math.max(10, Math.hypot(p1.x - p0.x, p1.y - p0.y));
    const midX = (p0.x + p1.x) / 2 - (rect?.left ?? 0);
    const midY = (p0.y + p1.y) / 2 - (rect?.top ?? 0);
    pinchStateRef.current = {
      id0,
      id1,
      dist,
      midX,
      midY,
      zoom: cameraRef.current.zoom,
      panX: cameraRef.current.panX,
      panY: cameraRef.current.panY,
    };
  }, []);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cancelCameraAnim();
    const pointers = activePointersRef.current;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.size === 1) {
      gestureSuppressedClickRef.current = false;
      pinchStateRef.current = null;
      dragStateRef.current = {
        active: true,
        startX: e.clientX,
        startY: e.clientY,
        origPanX: cameraRef.current.panX,
        origPanY: cameraRef.current.panY,
      };
    } else if (pointers.size >= 2) {
      gestureSuppressedClickRef.current = true;
      dragStateRef.current.active = false;
      anchorPinchFromPointers();
    }
  };

  // Global window pointermove/up/cancel while dragging or pinching so dragging across toolbars/edges never snaps
  useEffect(() => {
    const onWindowPointerMove = (e: PointerEvent) => {
      const pointers = activePointersRef.current;
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size >= 2) {
        if (!pinchStateRef.current) {
          anchorPinchFromPointers();
        }
        const pinch = pinchStateRef.current;
        if (!pinch) return;
        const p0 = pointers.get(pinch.id0);
        const p1 = pointers.get(pinch.id1);
        if (!p0 || !p1) {
          anchorPinchFromPointers();
          return;
        }
        const rect = hostRef.current?.getBoundingClientRect();
        const curDist = Math.max(10, Math.hypot(p1.x - p0.x, p1.y - p0.y));
        const curMidX = (p0.x + p1.x) / 2 - (rect?.left ?? 0);
        const curMidY = (p0.y + p1.y) / 2 - (rect?.top ?? 0);
        const rawZoom = pinch.zoom * (curDist / pinch.dist);
        const nextZoom = Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, rawZoom)) * 100) / 100;
        const worldX = (pinch.midX - pinch.panX) / pinch.zoom;
        const worldY = (pinch.midY - pinch.panY) / pinch.zoom;
        const next = {
          zoom: nextZoom,
          panX: Math.round(curMidX - worldX * nextZoom),
          panY: Math.round(curMidY - worldY * nextZoom),
        };
        cameraRef.current = next;
        setCamera(next);
        syncWorldTransform(next);
        return;
      }

      const drag = dragStateRef.current;
      if (!drag.active) return;
      const dx = e.clientX - drag.startX;
      const dy = e.clientY - drag.startY;
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      if (Math.hypot(dx, dy) >= 8) {
        gestureSuppressedClickRef.current = true;
      }
      const next = {
        zoom: cameraRef.current.zoom,
        panX: Math.round(drag.origPanX + dx),
        panY: Math.round(drag.origPanY + dy),
      };
      cameraRef.current = next;
      setCamera(next);
      syncWorldTransform(next);
    };

    const onWindowPointerEnd = (e: PointerEvent) => {
      const pointers = activePointersRef.current;
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (pointers.size >= 2) {
        anchorPinchFromPointers();
      } else {
        pinchStateRef.current = null;
      }
      if (pointers.size === 1) {
        const remaining = Array.from(pointers.values())[0]!;
        dragStateRef.current = {
          active: true,
          startX: remaining.x,
          startY: remaining.y,
          origPanX: cameraRef.current.panX,
          origPanY: cameraRef.current.panY,
        };
      } else if (pointers.size === 0) {
        dragStateRef.current.active = false;
        window.setTimeout(() => {
          if (activePointersRef.current.size === 0) {
            gestureSuppressedClickRef.current = false;
          }
        }, 0);
      }
    };

    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerEnd);
    window.addEventListener('pointercancel', onWindowPointerEnd);
    return () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', onWindowPointerEnd);
      window.removeEventListener('pointercancel', onWindowPointerEnd);
    };
  }, [anchorPinchFromPointers, syncWorldTransform]);

  // Native non-passive wheel listener to zoom smoothly without passive preventDefault console warnings
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      zoomBy(factor);
    };
    host.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      host.removeEventListener('wheel', onWheel);
    };
  }, [zoomBy]);

  const hitDataAttrs: Record<string, string> = {};
  for (const [roomId, coords] of Object.entries(roomHitPoints)) {
    hitDataAttrs[`data-room-hit-${roomId}`] = coords;
  }

  const isBuildingTabActive = activeFloorKey === 'BUILDING' || activeFloorKey === 'ALL';
  const totalBuildingWaiting = floors.reduce((acc, f) => acc + f.waitingCount, 0);
  const focusedFloor = !isBuildingTabActive
    ? floors.find((f) => f.key === activeFloorKey) ?? null
    : null;

  return (
    <section className="spatial-stage" aria-label="Spatial Office Floorplan">
      <div
        ref={hostRef}
        className="spatial-canvas-host"
        data-testid="spatial-canvas-host"
        data-zoom={camera.zoom.toFixed(2)}
        data-pan-x={String(camera.panX)}
        data-pan-y={String(camera.panY)}
        data-rendered-rooms={String(layout.totalRooms)}
        data-visual-style={visualStyle}
        data-cc0-loaded={cc0Ready ? 'true' : 'false'}
        {...hitDataAttrs}
        onPointerDown={handlePointerDown}
      />

      <div className="canvas-top-bar">
      {(floors.length > 0 || onAddFloor) && (
        <div className="floor-switcher" role="tablist" aria-label="Building floors by project">
          {floors.length > 1 && onSelectFloor && (
            <button
              type="button"
              role="tab"
              aria-selected={isBuildingTabActive}
              className={`floor-btn floor-btn-building ${isBuildingTabActive ? 'active' : ''} ${totalBuildingWaiting > 0 ? 'has-waiting' : ''}`}
              onClick={() => onSelectFloor('BUILDING')}
              title="View all stacked building floors"
              data-testid="floor-tab-building"
            >
              <span>Building ({floors.length}F)</span>
              {totalBuildingWaiting > 0 && <span className="floor-alert-dot">!</span>}
            </button>
          )}
          {onSelectFloor &&
            floors.map((fl) => (
              <button
                key={fl.key}
                type="button"
                role="tab"
                aria-selected={activeFloorKey === fl.key}
                className={`floor-btn ${activeFloorKey === fl.key ? 'active' : ''} ${fl.waitingCount > 0 ? 'has-waiting' : ''}`}
                onClick={() => onSelectFloor(fl.key)}
                title={fl.cwd}
                data-testid={`floor-tab-${fl.floorNumber}`}
              >
                <span className="floor-pill-num">{fl.floorNumber}F</span>
                <span className="floor-pill-label">· {fl.label}</span>
                <span className="floor-pill-count">{fl.rooms.length}</span>
                {fl.waitingCount > 0 && <span className="floor-alert-dot">!</span>}
              </button>
            ))}
          {onAddFloor && (
            <button
              type="button"
              className="floor-btn floor-btn-new-floor"
              onClick={onAddFloor}
              title="Add a new floor for a project directory"
              data-testid="btn-canvas-add-floor"
            >
              + Add Floor
            </button>
          )}
          {onAddRoomToFloor && focusedFloor && (
            <button
              type="button"
              className="floor-btn floor-btn-add"
              onClick={() => onAddRoomToFloor(focusedFloor.cwd, focusedFloor.key)}
              title={`Add a terminal to ${focusedFloor.floorNumber}F · ${focusedFloor.label}`}
              data-testid="btn-add-floor-terminal"
            >
              + Terminal
            </button>
          )}
        </div>
      )}

      <div className="canvas-toolbar" role="toolbar" aria-label="Floorplan camera controls">
        <button
          type="button"
          onClick={() => zoomBy(1.18)}
          aria-label="Zoom in"
          data-testid="btn-zoom-in"
          title="Zoom in"
        >
          +
        </button>
        <span className="zoom-readout" data-testid="zoom-readout">
          {Math.round(camera.zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => zoomBy(0.85)}
          aria-label="Zoom out"
          data-testid="btn-zoom-out"
          title="Zoom out"
        >
          −
        </button>
        <button
          type="button"
          onClick={toggleVisualStyle}
          data-testid="btn-toggle-visual-style"
          data-visual-style={visualStyle}
          className={visualStyle === 'cc0' ? 'btn-style-active' : undefined}
          title={
            visualStyle === 'cc0'
              ? '3D CC0 Isometric Furniture (click to switch to Vector)'
              : 'Vector Isometric Style (click to switch to 3D CC0)'
          }
        >
          {visualStyle === 'cc0' ? '3D CC0' : 'Vector'}
        </button>
        <button
          type="button"
          onClick={toggleEcoMode}
          data-testid="btn-toggle-eco-mode"
          data-eco-mode={ecoMode ? 'true' : 'false'}
          className={ecoMode ? 'btn-style-active' : undefined}
          title={
            ecoMode
              ? 'Eco Power Mode ON (adaptive 6-10 FPS to keep CPU/GPU cool — click for 30 FPS Smooth)'
              : 'Smooth Mode (30 FPS — click to enable Eco Power Mode)'
          }
        >
          {ecoMode ? 'Eco' : '30Hz'}
        </button>
        <button
          type="button"
          onClick={resetView}
          data-testid="btn-reset-view"
          title="Reset camera view"
        >
          Reset
        </button>
        {selectedRoomId && (
          <button
            type="button"
            onClick={() => focusRoom(selectedRoomId)}
            data-testid="btn-focus-room"
            title="Focus selected room"
          >
            Focus
          </button>
        )}
      </div>
      </div>

      <div className="canvas-legend" aria-label="Room status legend">
        <span><i className="dot" style={{ background: STATUS_META.IDLE.accentCss }} /> ● Idle</span>
        <span><i className="dot" style={{ background: STATUS_META.WORKING.accentCss }} /> ⚙ Working</span>
        <span><i className="dot" style={{ background: STATUS_META.WAITING_INPUT.accentCss }} /> ▲ Waiting</span>
        <span><i className="dot" style={{ background: STATUS_META.DONE.accentCss }} /> ✓ Done</span>
        <span><i className="dot" style={{ background: STATUS_META.ERROR.accentCss }} /> ✕ Error</span>
      </div>

      {connectionStatus !== 'connected' && (
        <div className="canvas-stale-overlay" role="status" data-testid="stale-overlay">
          Engine {connectionStatus} — displaying last known snapshot
        </div>
      )}
    </section>
  );
});
