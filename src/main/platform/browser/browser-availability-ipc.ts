import type { BrowserAvailability } from "../../../shared/browser-availability";
const unavailable: BrowserAvailability = Object.freeze({ available: false, reason: "network_unavailable" });
/** No guest/navigation API exists while the production network gate is closed. */
export function getOfflineBrowserAvailability(): BrowserAvailability { return unavailable; }
