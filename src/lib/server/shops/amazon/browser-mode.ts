// Which way a product page is fetched (decision browser_after_wall): after a plain
// fetch meets a bot wall, checks go straight to the browser for the next 24 hours,
// then try the plain fetch again. Kept in memory only, so a restart starts with the
// plain fetch. The caller marks only a plain-fetch wall; a wall the browser meets
// during the window must not restart it.

/** How long checks go browser-first after a plain-fetch wall. */
export const BROWSER_FIRST_MS = 24 * 60 * 60 * 1000;

export type WallMemoryDeps = {
	/** A monotonic clock in ms, so a system clock change can't end the window early. */
	now?: () => number;
};

export type WallMemory = {
	/** A plain fetch met a wall: browser-first from now for BROWSER_FIRST_MS. */
	markWalled(): void;
	/** Whether the product page should go straight to the browser. */
	browserFirst(): boolean;
};

// Read through globalThis at each call: performance.now needs its receiver.
const defaultNow = () => performance.now();

export function createWallMemory({ now = defaultNow }: WallMemoryDeps = {}): WallMemory {
	// Undefined until the first wall: a fresh memory never starts browser-first.
	let walledAt: number | undefined;
	return {
		markWalled() {
			walledAt = now();
		},
		browserFirst() {
			return walledAt !== undefined && now() - walledAt < BROWSER_FIRST_MS;
		}
	};
}
