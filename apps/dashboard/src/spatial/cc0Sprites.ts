import { Assets, Sprite, type Texture } from 'pixi.js';

export const CC0_SPRITE_FILES = {
  desk: 'desk_SE.png',
  chairDeskNW: 'chairDesk_NW.png',
  chairDeskSE: 'chairDesk_SE.png',
  chairDeskSW: 'chairDesk_SW.png',
  laptop: 'laptop_SE.png',
  keyboard: 'computerKeyboard_SE.png',
  lampTable: 'lampRoundTable_SE.png',
  lampFloor: 'lampRoundFloor_SE.png',
  pottedPlant: 'pottedPlant_SE.png',
  plantSmall: 'plantSmall1_SE.png',
  books: 'books_SE.png',
  trashcan: 'trashcan_SE.png',
  bookcaseLow: 'bookcaseOpenLow_SW.png',
  bookcaseTall: 'bookcaseOpen_SW.png',
  sideTable: 'sideTableDrawers_SW.png',
  loungeSofa: 'loungeSofa_SW.png',
  tableCoffee: 'tableCoffee_SW.png',
  tableRound: 'tableRound_SE.png',
  tableGlass: 'tableGlass_SE.png',
  kitchenBar: 'kitchenBar_SW.png',
  coffeeMachine: 'kitchenCoffeeMachine_SW.png',
  stoolBar: 'stoolBar_SE.png',
  benchCushion: 'benchCushion_SW.png',
  rugRounded: 'rugRounded_SE.png',
  rugRectangle: 'rugRectangle_SW.png',
} as const;

export type CC0SpriteKey = keyof typeof CC0_SPRITE_FILES;
export type CC0SpriteAtlas = Partial<Record<CC0SpriteKey, Texture>>;

let cachedAtlasPromise: Promise<CC0SpriteAtlas> | null = null;

/**
 * Preload all bundled Kenney CC0 3D isometric furniture PNG sprites via PixiJS Assets.
 * Resilient to partial/offline failures — missing textures are skipped without throwing.
 */
export function loadCC0Sprites(): Promise<CC0SpriteAtlas> {
  if (cachedAtlasPromise) {
    return cachedAtlasPromise;
  }

  const base = '/assets/cc0/';
  const entries = Object.entries(CC0_SPRITE_FILES) as Array<[CC0SpriteKey, string]>;

  cachedAtlasPromise = Promise.allSettled(
    entries.map(async ([key, filename]) => {
      const texture = await Assets.load<Texture>(`${base}${filename}`);
      return [key, texture] as const;
    }),
  ).then((results) => {
    const atlas: CC0SpriteAtlas = {};
    for (const res of results) {
      if (res.status === 'fulfilled' && res.value[1]) {
        atlas[res.value[0]] = res.value[1];
      }
    }
    // Never permanently cache an empty atlas on transient network/restart failure
    if (Object.keys(atlas).length === 0) {
      cachedAtlasPromise = null;
    }
    return atlas;
  });

  return cachedAtlasPromise;
}

export interface SpritePlaceOptions {
  anchorX?: number;
  anchorY?: number;
  alpha?: number;
  tint?: number;
}

/** Create a positioned, bottom-center-anchored PixiJS Sprite from the CC0 atlas. */
export function createCC0Sprite(
  atlas: CC0SpriteAtlas,
  key: CC0SpriteKey,
  x: number,
  y: number,
  scale: number,
  opts: SpritePlaceOptions = {},
): Sprite | null {
  const texture = atlas[key];
  if (!texture) return null;
  const sprite = new Sprite(texture);
  sprite.anchor.set(opts.anchorX ?? 0.5, opts.anchorY ?? 0.85);
  sprite.position.set(x, y);
  sprite.scale.set(scale);
  if (opts.alpha !== undefined) sprite.alpha = opts.alpha;
  if (opts.tint !== undefined) sprite.tint = opts.tint;
  sprite.eventMode = 'none';
  return sprite;
}
